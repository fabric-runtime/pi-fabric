//! Cross-platform Binary v2 (`PFU2`) interactive TTY proxy client for pi-fabric.
//!
//! Connects to (or lazily starts) a sharded shared Pi-Fabric Interactive Host
//! Daemon over an AF_UNIX socket (POSIX) or Named Pipe (Windows), puts the
//! local terminal into raw mode, bridges stdin/stdout/resize/signals/Ctrl+G
//! external editor, and falls back to Node.js for subcommands, non-TTY
//! invocations, or unreachable hosts.

use crate::sha256::sha256_hex_prefix;
use crate::window_env::append_window_identity;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

#[cfg(unix)]
use crate::tty_unix as platform;
#[cfg(windows)]
use crate::tty_win as platform;

pub const PFU2_MAGIC: &[u8; 4] = b"PFU2";
pub const PFU2_PROTO_VERSION: u16 = 2;
pub const PFU2_MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
pub const PFU2_DEFAULT_MAX_SHARDS: i32 = 8;
pub const PFU2_MAX_SHARDS_CAP: i32 = 64;
pub const PFU2_DEFAULT_MAX_WINDOWS: i32 = 256;
pub const PFU2_STARTUP_TIMEOUT_MS: u64 = 20_000;
pub const PFU2_LOCK_STALE_SEC: u64 = 15;

pub const IO_CHUNK_CAP: usize = 16_384;
pub const ATTACH_BUF_CAP: usize = 131_072;

pub const TAG_C_AUTH: u8 = 0x01;
pub const TAG_C_ATTACH: u8 = 0x02;
pub const TAG_C_INPUT: u8 = 0x03;
pub const TAG_C_RESIZE: u8 = 0x04;
pub const TAG_C_SIGNAL: u8 = 0x05;
pub const TAG_C_RESUMED: u8 = 0x06;
pub const TAG_C_EDITOR_RESULT: u8 = 0x07;

pub const TAG_H_AUTH_OK: u8 = 0x81;
pub const TAG_H_READY: u8 = 0x82;
pub const TAG_H_OUTPUT: u8 = 0x83;
pub const TAG_H_RAW_MODE: u8 = 0x84;
pub const TAG_H_SUSPEND: u8 = 0x85;
pub const TAG_H_OPEN_EDITOR: u8 = 0x86;
pub const TAG_H_DETACHED: u8 = 0x87;
pub const TAG_H_EXIT: u8 = 0x88;
pub const TAG_H_ERROR: u8 = 0x89;
pub const TAG_H_REDIRECT: u8 = 0x8a;

pub const TAG_H_REEXEC: u8 = 0x8b;

fn decode_reexec(mut frame: &[u8]) -> Option<(String, Vec<String>)> {
    fn string(frame: &mut &[u8]) -> Option<String> {
        let n = u32::from_be_bytes(*frame.split_off(..4)?.first_chunk::<4>()?) as usize;
        let bytes = frame.split_off(..n)?;
        if bytes.contains(&0) {
            return None;
        }
        String::from_utf8(bytes.to_vec()).ok()
    }
    let cwd = string(&mut frame)?;
    let count = u16::from_be_bytes(*frame.split_off(..2)?.first_chunk::<2>()?);
    let args = (0..count).map(|_| string(&mut frame)).collect::<Option<Vec<_>>>()?;
    frame.is_empty().then_some((cwd, args))
}

pub fn reexec<R: Read>(reader: &mut R, len: usize) -> i32 {
    let mut payload = vec![0; len.min(ATTACH_BUF_CAP)];
    let Some((cwd, args)) = (len == payload.len() && reader.read_exact(&mut payload).is_ok())
        .then(|| decode_reexec(&payload)).flatten()
    else {
        eprintln!("pi-fabric: malformed reexec frame from interactive host");
        return 1;
    };
    let bin = std::env::var_os("PI_FABRIC_REEXEC_BIN")
        .filter(|s| !s.is_empty()).unwrap_or_else(|| "pi-fabric".into());
    let mut cmd = Command::new(&bin);
    #[cfg(windows)]
    if bin == "pi-fabric" {
        // npm installs a .cmd shim. Launch the JS entry directly without cmd.exe.
        for dir in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
            if !dir.is_absolute() { continue; }
            let exe = dir.join("pi-fabric.exe");
            if exe.is_file() {
                cmd = Command::new(exe);
                break;
            }
            let entry = dir.join("node_modules/pi-fabric/dist/cli/index.js");
            if dir.join("pi-fabric.cmd").is_file() && entry.is_file() {
                cmd = Command::new(resolve_node_bin());
                cmd.arg(entry);
                break;
            }
        }
    }
    cmd.args(&args).env_remove("PI_FABRIC_DIST_DIR");
    if Path::new(&cwd).is_dir() {
        cmd.current_dir(cwd);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let _ = cmd.exec();
    }
    #[cfg(windows)]
    if let Ok(status) = cmd.status() {
        return status.code().unwrap_or(1);
    }
    let quoted = args.iter().map(|a| format!("'{}'", a.replace("'", "'\\''")))
        .collect::<Vec<_>>().join(" ");
    eprintln!("pi-fabric: could not reopen the session on the new build. Resume with:\npi-fabric {quoted}");
    1
}

pub struct HostOwnerInfo {
    pub version: i32,
    pub pid: u32,
    pub shard: i32,
    pub windows: i32,
    pub max_windows: i32,
    pub token: String,
    pub socket_path: String,
}

/* ============================================================================
 * Framing helpers
 * ========================================================================== */

pub fn send_frame_hdr<W: Write>(w: &mut W, tag: u8, payload_len: u32) -> io::Result<()> {
    let mut hdr = [0u8; 5];
    hdr[0] = tag;
    hdr[1..5].copy_from_slice(&payload_len.to_be_bytes());
    w.write_all(&hdr)
}

pub fn send_frame<W: Write>(w: &mut W, tag: u8, payload: &[u8]) -> io::Result<()> {
    send_frame_hdr(w, tag, payload.len() as u32)?;
    if !payload.is_empty() {
        w.write_all(payload)?;
    }
    w.flush()
}

pub fn discard_exact<R: Read>(r: &mut R, mut rem: usize) -> io::Result<()> {
    let mut buf = [0u8; IO_CHUNK_CAP];
    while rem > 0 {
        let take = rem.min(buf.len());
        r.read_exact(&mut buf[..take])?;
        rem -= take;
    }
    Ok(())
}

pub fn stream_exact_track_last<R: Read, W: Write>(
    r: &mut R,
    w: &mut W,
    mut rem: usize,
) -> io::Result<Option<u8>> {
    let mut buf = [0u8; IO_CHUNK_CAP];
    let mut last = None;
    while rem > 0 {
        let take = rem.min(buf.len());
        r.read_exact(&mut buf[..take])?;
        last = Some(buf[take - 1]);
        w.write_all(&buf[..take])?;
        rem -= take;
    }
    w.flush()?;
    Ok(last)
}

pub fn read_u16_str_bounded<R: Read>(r: &mut R, max_keep: usize, rem: &mut usize) -> io::Result<String> {
    if *rem < 2 {
        return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated u16"));
    }
    let mut lb = [0u8; 2];
    r.read_exact(&mut lb)?;
    let len = u16::from_be_bytes(lb) as usize;
    *rem -= 2;
    if len > *rem {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "string exceeds frame"));
    }
    let keep = len.min(max_keep);
    let mut buf = vec![0u8; keep];
    if keep > 0 {
        r.read_exact(&mut buf)?;
    }
    if len > keep {
        discard_exact(r, len - keep)?;
    }
    *rem -= len;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn append_u16_str(buf: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    let len = bytes.len().min(u16::MAX as usize);
    buf.extend_from_slice(&(len as u16).to_be_bytes());
    buf.extend_from_slice(&bytes[..len]);
}

fn append_u32_str(buf: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    buf.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    buf.extend_from_slice(bytes);
}

/* ============================================================================
 * Path resolution (matches Node.js path.resolve + os.homedir + os.tmpdir)
 * ========================================================================== */

fn user_home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(p) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return PathBuf::from(p);
        }
        if let Some(p) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            return PathBuf::from(p);
        }
        PathBuf::from("C:\\")
    }
    #[cfg(not(windows))]
    {
        if let Some(p) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            return PathBuf::from(p);
        }
        PathBuf::from("/")
    }
}

fn expand_home(input: &str) -> PathBuf {
    if input == "~" {
        return user_home_dir();
    }
    if let Some(rest) = input.strip_prefix("~/") {
        return user_home_dir().join(rest);
    }
    #[cfg(windows)]
    if let Some(rest) = input.strip_prefix("~\\") {
        return user_home_dir().join(rest);
    }
    PathBuf::from(input)
}

fn lexical_normalize(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if let Some(last) = stack.last() {
                    if matches!(last, Component::Normal(_)) {
                        stack.pop();
                    }
                }
            }
            other => stack.push(other),
        }
    }
    let mut out = PathBuf::new();
    for comp in stack {
        out.push(comp.as_os_str());
    }
    if out.as_os_str().is_empty() {
        #[cfg(unix)]
        return PathBuf::from("/");
        #[cfg(windows)]
        return PathBuf::from("\\");
    }
    out
}

pub fn path_resolve(input: &str) -> io::Result<PathBuf> {
    let expanded = expand_home(input);
    let combined = if expanded.is_absolute() {
        expanded
    } else {
        std::env::current_dir()?.join(expanded)
    };
    Ok(lexical_normalize(&combined))
}

fn get_tmpdir_clean() -> PathBuf {
    #[cfg(unix)]
    let raw = std::env::var_os("TMPDIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    #[cfg(windows)]
    let raw = std::env::temp_dir();

    let s = raw.to_string_lossy();
    #[cfg(unix)]
    {
        let trimmed = s.trim_end_matches('/');
        PathBuf::from(if trimmed.is_empty() { "/" } else { trimmed })
    }
    #[cfg(windows)]
    {
        let trimmed = s.trim_end_matches(['\\', '/']);
        if trimmed.len() == 2 && trimmed.as_bytes()[1] == b':' {
            PathBuf::from(format!("{trimmed}\\"))
        } else if trimmed.is_empty() {
            raw
        } else {
            PathBuf::from(trimmed)
        }
    }
}

/* ============================================================================
 * CLI routing and Node fallback
 * ========================================================================== */

fn is_passthrough_first_arg(arg: &str) -> bool {
    matches!(
        arg,
        "-v" | "--version"
            | "-h"
            | "--help"
            | "help"
            | "mesh"
            | "decisions"
            | "daemon"
            | "attach"
            | "auth"
            | "config"
            | "install"
            | "remove"
            | "update"
            | "list"
            | "mcp"
    )
}

fn has_flag_prefix(arg: &str, flag: &str) -> bool {
    arg == flag || (arg.starts_with(flag) && arg.as_bytes().get(flag.len()) == Some(&b'='))
}

fn should_use_node_fallback(args: &[String]) -> bool {
    if let Ok(v) = std::env::var("PI_FABRIC_SHARED_HOST") {
        if v == "0" || v.eq_ignore_ascii_case("false") {
            return true;
        }
    }
    let allow_non_tty = std::env::var("PI_FABRIC_NATIVE_ALLOW_NON_TTY").as_deref() == Ok("1");
    if !allow_non_tty && !platform::is_stdio_tty() {
        return true;
    }
    if let Some(first) = args.get(1) {
        if is_passthrough_first_arg(first) {
            return true;
        }
    }
    for arg in args.iter().skip(1) {
        if arg == "--" {
            break;
        }
        if has_flag_prefix(arg, "--isolated")
            || has_flag_prefix(arg, "--thin-tui")
            || has_flag_prefix(arg, "--compat-pi")
            || has_flag_prefix(arg, "--list-models")
            || has_flag_prefix(arg, "--export")
            || has_flag_prefix(arg, "-p")
            || has_flag_prefix(arg, "--print")
            || has_flag_prefix(arg, "--mode")
        {
            return true;
        }
    }
    false
}

pub fn resolve_node_bin() -> String {
    std::env::var("PI_FABRIC_NODE")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "node".to_string())
}

fn exec_node_fallback(dist_dir: &Path, args: &[String]) -> i32 {
    let cli_index = dist_dir.join("cli").join("index.js");
    let node_bin = resolve_node_bin();
    platform::exec_node_fallback(&node_bin, &cli_index, &args[1..])
}

/* ============================================================================
 * Host owner.env discovery, shard selection, and daemon spawning
 * ========================================================================== */

pub fn format_shard_dir(base_runtime_dir: &Path, shard_index: i32) -> PathBuf {
    if shard_index <= 0 {
        base_runtime_dir.to_path_buf()
    } else {
        PathBuf::from(format!("{}-s{shard_index}", base_runtime_dir.display()))
    }
}

fn parse_window_shard_index(window_id: Option<&str>) -> i32 {
    let Some(wid) = window_id else {
        return -1;
    };
    let Some(rest) = wid.strip_prefix('s') else {
        return -1;
    };
    let Some((digits, _)) = rest.split_once('-') else {
        return -1;
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return -1;
    }
    match digits.parse::<i32>() {
        Ok(v) if (0..PFU2_MAX_SHARDS_CAP).contains(&v) => v,
        _ => -1,
    }
}

fn parse_env_int(name: &str, fallback: i32, min_v: i32, max_v: i32) -> i32 {
    let Ok(raw) = std::env::var(name) else {
        return fallback;
    };
    let Ok(v) = raw.trim().parse::<i32>() else {
        return fallback;
    };
    if v < min_v {
        return fallback;
    }
    v.min(max_v)
}

pub fn read_live_owner_env(shard_dir: &Path) -> Option<HostOwnerInfo> {
    let content = fs::read_to_string(shard_dir.join("owner.env")).ok()?;
    let mut info = HostOwnerInfo {
        version: 0,
        pid: 0,
        shard: 0,
        windows: 0,
        max_windows: PFU2_DEFAULT_MAX_WINDOWS,
        token: String::new(),
        socket_path: String::new(),
    };
    for line in content.lines() {
        let line = line.trim_end_matches('\r');
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        match k {
            "v" => info.version = v.parse().unwrap_or(0),
            "pid" => info.pid = v.parse().unwrap_or(0),
            "shard" => info.shard = v.parse().unwrap_or(0),
            "windows" => info.windows = v.parse().unwrap_or(0),
            "max_windows" => info.max_windows = v.parse().unwrap_or(PFU2_DEFAULT_MAX_WINDOWS),
            "token" => info.token = v.to_string(),
            "socket" => info.socket_path = v.to_string(),
            _ => {}
        }
    }
    if info.version != 1 || info.pid == 0 || info.token.is_empty() || info.socket_path.is_empty() {
        return None;
    }
    if !platform::is_host_alive(info.pid, &info.socket_path) {
        return None;
    }
    Some(info)
}

fn select_initial_shard(base_runtime_dir: &Path, max_shards: i32, max_windows: i32) -> i32 {
    for i in 0..max_shards {
        let shard_dir = format_shard_dir(base_runtime_dir, i);
        let Some(owner) = read_live_owner_env(&shard_dir) else {
            return i;
        };
        let cap = if owner.max_windows > 0 {
            owner.max_windows
        } else {
            max_windows
        };
        if owner.windows < cap || i == max_shards - 1 {
            return i;
        }
    }
    0
}

pub fn authenticate_binary_v2<S: Read + Write>(stream: &mut S, token: &str) -> io::Result<()> {
    let tok_bytes = token.as_bytes();
    if tok_bytes.len() > 256 {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "token too long"));
    }
    let mut payload = Vec::with_capacity(2 + tok_bytes.len());
    payload.extend_from_slice(&PFU2_PROTO_VERSION.to_be_bytes());
    payload.extend_from_slice(tok_bytes);

    stream.write_all(PFU2_MAGIC)?;
    send_frame(stream, TAG_C_AUTH, &payload)?;

    let mut hdr = [0u8; 5];
    stream.read_exact(&mut hdr)?;
    let tag = hdr[0];
    let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
    if len > PFU2_MAX_FRAME_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "oversized auth frame"));
    }
    if tag != TAG_H_AUTH_OK || len != 4 {
        let _ = discard_exact(stream, len);
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "auth rejected"));
    }
    let mut pid_buf = [0u8; 4];
    stream.read_exact(&mut pid_buf)?;
    Ok(())
}

pub fn ensure_connected_shard(
    dist_dir: &Path,
    agent_dir: &Path,
    base_runtime_dir: &Path,
    build_hash: &str,
    shard_index: i32,
    max_shards: i32,
    max_windows: i32,
) -> Option<platform::HostStream> {
    let shard_dir = format_shard_dir(base_runtime_dir, shard_index);
    if let Some(s) = platform::try_connect_existing_shard(&shard_dir) {
        return Some(s);
    }

    let _ = platform::create_private_dir(&shard_dir);
    let lock_path = shard_dir.join("start.lock");
    let log_path = shard_dir.join("host.log");
    let bootstrap_path = dist_dir.join("cli").join("host").join("bootstrap.js");

    let deadline = Instant::now() + Duration::from_millis(PFU2_STARTUP_TIMEOUT_MS);
    let mut launched = false;
    let mut child_exited = false;

    while Instant::now() < deadline {
        if let Some(s) = platform::try_connect_existing_shard(&shard_dir) {
            return Some(s);
        }
        if child_exited {
            break;
        }

        if !launched {
            // Reap stale lock older than 15s.
            if let Ok(meta) = fs::metadata(&lock_path) {
                if let Ok(modified) = meta.modified() {
                    if SystemTime::now()
                        .duration_since(modified)
                        .map(|d| d.as_secs() > PFU2_LOCK_STALE_SEC)
                        .unwrap_or(false)
                    {
                        let _ = fs::remove_file(&lock_path);
                    }
                }
            }

            if let Ok(mut lock_file) = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&lock_path)
            {
                let _ = writeln!(lock_file, "pid={}", std::process::id());
                drop(lock_file);

                if let Some(s) = platform::try_connect_existing_shard(&shard_dir) {
                    let _ = fs::remove_file(&lock_path);
                    return Some(s);
                }

                let spawn_res = platform::spawn_detached_host(
                    &resolve_node_bin(),
                    &bootstrap_path,
                    agent_dir,
                    base_runtime_dir,
                    build_hash,
                    shard_index,
                    max_shards,
                    max_windows,
                    &log_path,
                );
                let Ok(mut child) = spawn_res else {
                    let _ = fs::remove_file(&lock_path);
                    return None;
                };
                launched = true;

                while Instant::now() < deadline {
                    if let Some(s) = platform::try_connect_existing_shard(&shard_dir) {
                        let _ = fs::remove_file(&lock_path);
                        return Some(s);
                    }
                    if let Ok(Some(_)) = child.try_wait() {
                        child_exited = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(30));
                }
                let _ = fs::remove_file(&lock_path);
            }
        }
        std::thread::sleep(Duration::from_millis(30));
    }

    platform::try_connect_existing_shard(&shard_dir)
}

/* ============================================================================
 * Attach frame & External editor (Ctrl+G)
 * ========================================================================== */

pub fn build_attach_payload(
    args: &[String],
    window_id: Option<&str>,
    resume_token: Option<&str>,
    cols: u16,
    rows: u16,
) -> Vec<u8> {
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "/".to_string());

    let term = std::env::var("TERM").unwrap_or_default();
    let term_program = std::env::var("TERM_PROGRAM").unwrap_or_default();
    let color_term = std::env::var("COLORTERM").unwrap_or_default();
    let ssh_conn = std::env::var("SSH_CONNECTION").unwrap_or_default();
    let ssh_tty = std::env::var("SSH_TTY").unwrap_or_default();
    let prog_status_opt = std::env::var("PI_PROGRAM_STATUS").ok();
    let esc_timeout_ms: u32 = std::env::var("PI_TUI_ESC_TIMEOUT")
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|&v| v > 0 && v < 60_000)
        .unwrap_or(0);

    let mut env_flags: u8 = 0;
    if !ssh_conn.is_empty() || !ssh_tty.is_empty() {
        env_flags |= 1;
    }
    #[cfg(target_os = "macos")]
    if term_program == "Apple_Terminal" {
        env_flags |= 2;
    }
    if prog_status_opt.is_some() {
        env_flags |= 4;
    }

    let mut buf = Vec::with_capacity(4096);
    buf.extend_from_slice(&cols.to_be_bytes());
    buf.extend_from_slice(&rows.to_be_bytes());
    append_u32_str(&mut buf, &cwd);
    let pass_args = if args.len() > 1 { &args[1..] } else { &[] };
    let pass_argc = pass_args.len().min(u16::MAX as usize);
    buf.extend_from_slice(&(pass_argc as u16).to_be_bytes());
    for arg in &pass_args[..pass_argc] {
        append_u32_str(&mut buf, arg);
    }
    append_u16_str(&mut buf, window_id.unwrap_or(""));
    append_u16_str(&mut buf, resume_token.unwrap_or(""));
    buf.push(env_flags);
    buf.extend_from_slice(&esc_timeout_ms.to_be_bytes());
    append_u16_str(&mut buf, &term);
    append_u16_str(&mut buf, &term_program);
    append_u16_str(&mut buf, &color_term);
    append_u16_str(&mut buf, prog_status_opt.as_deref().unwrap_or(""));

    append_window_identity(&mut buf, ATTACH_BUF_CAP);
    buf
}

fn send_editor_error_or_cancel<W: Write>(
    w: &mut W,
    req_id: u32,
    status: u8,
    msg: &str,
) -> io::Result<()> {
    let mbytes = msg.as_bytes();
    let mlen = mbytes.len().min(256);
    let mut head = Vec::with_capacity(10 + mlen);
    head.extend_from_slice(&req_id.to_be_bytes());
    head.push(status);
    head.extend_from_slice(&(mlen as u32).to_be_bytes());
    head.extend_from_slice(&mbytes[..mlen]);
    head.push(0u8); // hasContent = 0
    send_frame(w, TAG_C_EDITOR_RESULT, &head)
}

pub fn handle_open_editor<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    frame_len: usize,
) -> io::Result<()> {
    if frame_len < 10 {
        let _ = discard_exact(reader, frame_len);
        return Err(io::Error::new(io::ErrorKind::InvalidData, "short open_editor"));
    }
    let mut pre = [0u8; 6];
    reader.read_exact(&mut pre)?;
    let req_id = u32::from_be_bytes([pre[0], pre[1], pre[2], pre[3]]);
    let cmd_len = u16::from_be_bytes([pre[4], pre[5]]) as usize;
    let mut rem = frame_len - 6;
    if cmd_len > rem {
        let _ = discard_exact(reader, rem);
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bad cmd_len"));
    }
    let cmd_keep = cmd_len.min(1023);
    let mut cmd_buf = vec![0u8; cmd_keep];
    if cmd_keep > 0 {
        reader.read_exact(&mut cmd_buf)?;
    }
    if cmd_len > cmd_keep {
        discard_exact(reader, cmd_len - cmd_keep)?;
    }
    rem -= cmd_len;
    let frame_cmd = String::from_utf8_lossy(&cmd_buf).into_owned();

    if rem < 4 {
        let _ = discard_exact(reader, rem);
        return Err(io::Error::new(io::ErrorKind::InvalidData, "missing cwd_len"));
    }
    let mut cwd_lb = [0u8; 4];
    reader.read_exact(&mut cwd_lb)?;
    let cwd_len = u32::from_be_bytes(cwd_lb) as usize;
    rem -= 4;
    if cwd_len > rem {
        let _ = discard_exact(reader, rem);
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bad cwd_len"));
    }
    let cwd_keep = cwd_len.min(4095);
    let mut cwd_buf = vec![0u8; cwd_keep];
    if cwd_keep > 0 {
        reader.read_exact(&mut cwd_buf)?;
    }
    if cwd_len > cwd_keep {
        discard_exact(reader, cwd_len - cwd_keep)?;
    }
    rem -= cwd_len;
    let editor_cwd = String::from_utf8_lossy(&cwd_buf).into_owned();

    let eff_cmd = if !frame_cmd.is_empty() {
        frame_cmd
    } else if let Some(v) = std::env::var("VISUAL").ok().filter(|s| !s.is_empty()) {
        v
    } else if let Some(v) = std::env::var("EDITOR").ok().filter(|s| !s.is_empty()) {
        v
    } else {
        discard_exact(reader, rem)?;
        return send_editor_error_or_cancel(
            writer,
            req_id,
            2,
            "No external editor configured ($VISUAL, $EDITOR, or settings.externalEditor)",
        );
    };

    let Some(mut ed_argv) = shlex::split(&eff_cmd) else {
        discard_exact(reader, rem)?;
        return send_editor_error_or_cancel(writer, req_id, 2, "Invalid external editor command");
    };
    if ed_argv.is_empty() {
        discard_exact(reader, rem)?;
        return send_editor_error_or_cancel(writer, req_id, 2, "Invalid external editor command");
    }

    // Create private temp directory + prompt.md
    let tmp_base = get_tmpdir_clean();
    let nonce = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let edit_dir = tmp_base.join(format!("pi-fabric-edit-{}-{:x}", std::process::id(), nonce));
    if platform::create_private_dir(&edit_dir).is_err() {
        discard_exact(reader, rem)?;
        return send_editor_error_or_cancel(
            writer,
            req_id,
            2,
            "Failed to create editor temp directory",
        );
    }
    let file_path = edit_dir.join("prompt.md");

    {
        let Ok(mut tf) = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&file_path)
        else {
            let _ = fs::remove_dir(&edit_dir);
            discard_exact(reader, rem)?;
            return send_editor_error_or_cancel(
                writer,
                req_id,
                2,
                "Failed to create editor temp file",
            );
        };
        if stream_exact_track_last(reader, &mut tf, rem).is_err() {
            drop(tf);
            let _ = fs::remove_file(&file_path);
            let _ = fs::remove_dir(&edit_dir);
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "editor stream error"));
        }
    }

    let bin = ed_argv.remove(0);
    ed_argv.push(file_path.to_string_lossy().into_owned());

    let mut cmd = Command::new(&bin);
    cmd.args(&ed_argv)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    if !editor_cwd.is_empty() {
        cmd.current_dir(&editor_cwd);
    }

    let status = match cmd.status() {
        Ok(s) => s,
        Err(_) => {
            let _ = fs::remove_file(&file_path);
            let _ = fs::remove_dir(&edit_dir);
            return send_editor_error_or_cancel(writer, req_id, 2, "Failed to launch external editor");
        }
    };

    if !status.success() {
        let msg = if let Some(code) = status.code() {
            format!("External editor exited with status {code}")
        } else {
            "External editor terminated by signal".to_string()
        };
        let _ = fs::remove_file(&file_path);
        let _ = fs::remove_dir(&edit_dir);
        return send_editor_error_or_cancel(writer, req_id, 1, &msg);
    }

    let res = (|| -> io::Result<()> {
        let mut rf = File::open(&file_path)?;
        let len = rf.metadata()?.len() as usize;
        if len > PFU2_MAX_FRAME_BYTES - 16 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "file too large"));
        }
        let mut res_head = [0u8; 10];
        res_head[0..4].copy_from_slice(&req_id.to_be_bytes());
        res_head[4] = 0; // complete
        res_head[5..9].copy_from_slice(&0u32.to_be_bytes()); // msgLen = 0
        res_head[9] = 1; // hasContent = 1

        send_frame_hdr(writer, TAG_C_EDITOR_RESULT, (res_head.len() + len) as u32)?;
        writer.write_all(&res_head)?;
        stream_exact_track_last(&mut rf, writer, len)?;
        Ok(())
    })();

    let _ = fs::remove_file(&file_path);
    let _ = fs::remove_dir(&edit_dir);

    match res {
        Ok(()) => Ok(()),
        Err(_) => send_editor_error_or_cancel(writer, req_id, 2, "Failed to read edited prompt file"),
    }
}

/* ============================================================================
 * Entrypoint
 * ========================================================================== */

fn resolve_dist_dir() -> Option<PathBuf> {
    if let Ok(env_dist) = std::env::var("PI_FABRIC_DIST_DIR") {
        if !env_dist.is_empty() {
            return path_resolve(&env_dist).ok();
        }
    }
    let exe = std::env::current_exe().ok()?;
    let canon = fs::canonicalize(&exe).unwrap_or(exe);
    // <dist>/bin/pi-fabric-native-... -> <dist>
    canon.parent()?.parent().map(Path::to_path_buf)
}

pub fn run() -> i32 {
    let args: Vec<String> = std::env::args().collect();
    let Some(dist_dir) = resolve_dist_dir() else {
        return 1;
    };

    if should_use_node_fallback(&args) {
        return exec_node_fallback(&dist_dir, &args);
    }

    let build_hash = match fs::read_to_string(dist_dir.join("cli").join("host").join("build-hash.txt")) {
        Ok(s) => {
            let trimmed = s.trim().to_string();
            if trimmed.len() < 8 {
                return exec_node_fallback(&dist_dir, &args);
            }
            trimmed
        }
        Err(_) => return exec_node_fallback(&dist_dir, &args),
    };

    // Extract --agent-dir and --attach-ui flags (before --).
    let mut raw_agent_dir: Option<String> = None;
    let mut attach_window_id: Option<String> = None;
    let mut i = 1usize;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            break;
        }
        if arg == "--agent-dir" && i + 1 < args.len() {
            raw_agent_dir = Some(args[i + 1].clone());
            i += 2;
            continue;
        } else if let Some(v) = arg.strip_prefix("--agent-dir=") {
            raw_agent_dir = Some(v.to_string());
        } else if arg == "--attach-ui" && i + 1 < args.len() {
            attach_window_id = Some(args[i + 1].clone());
            i += 2;
            continue;
        } else if let Some(v) = arg.strip_prefix("--attach-ui=") {
            attach_window_id = Some(v.to_string());
        }
        i += 1;
    }

    if raw_agent_dir.is_none() {
        raw_agent_dir = std::env::var("PI_CODING_AGENT_DIR")
            .ok()
            .filter(|s| !s.is_empty());
    }
    if raw_agent_dir.is_none() {
        raw_agent_dir = std::env::var("PI_FABRIC_AGENT_DIR")
            .ok()
            .filter(|s| !s.is_empty());
    }
    let raw_agent = raw_agent_dir.unwrap_or_else(|| "~/.pi/agent".to_string());
    let Ok(agent_dir) = path_resolve(&raw_agent) else {
        return exec_node_fallback(&dist_dir, &args);
    };

    // Compute base_runtime_dir identically to resolveInteractiveHostPaths().
    let base_runtime_dir = if let Some(env_rt) = std::env::var("PI_FABRIC_UI_HOST_DIR").ok().filter(|s| !s.is_empty()) {
        match path_resolve(&env_rt) {
            Ok(p) => p,
            Err(_) => return exec_node_fallback(&dist_dir, &args),
        }
    } else {
        let agent_dir_str = agent_dir.to_string_lossy();
        let agent_hash = sha256_hex_prefix(agent_dir_str.as_bytes(), 8);
        let uid_str = platform::current_uid_tag();
        let bh_prefix = &build_hash[..build_hash.len().min(8)];
        let leaf = format!("pf-ui-{uid_str}-{agent_hash}-{bh_prefix}");
        let mut tmpdir = get_tmpdir_clean();
        #[cfg(unix)]
        {
            let probe = tmpdir.join(format!("{leaf}-s63")).join("h.sock");
            if probe.to_string_lossy().len() >= 100 {
                tmpdir = PathBuf::from("/tmp");
            }
        }
        tmpdir.join(leaf)
    };

    let max_shards = parse_env_int(
        "PI_FABRIC_UI_HOST_SHARDS",
        PFU2_DEFAULT_MAX_SHARDS,
        1,
        PFU2_MAX_SHARDS_CAP,
    );
    let max_windows = parse_env_int(
        "PI_FABRIC_UI_HOST_MAX_WINDOWS",
        PFU2_DEFAULT_MAX_WINDOWS,
        1,
        100_000,
    );
    let pinned_shard = parse_window_shard_index(attach_window_id.as_deref());
    let target_shard = if pinned_shard >= 0 {
        pinned_shard
    } else {
        select_initial_shard(&base_runtime_dir, max_shards, max_windows)
    };

    let Some(stream) = ensure_connected_shard(
        &dist_dir,
        &agent_dir,
        &base_runtime_dir,
        &build_hash,
        target_shard,
        max_shards,
        max_windows,
    ) else {
        return exec_node_fallback(&dist_dir, &args);
    };

    // Take and clear PI_PROGRAM_RESUME_TOKEN so nested spawns don't re-consume it.
    let resume_token = std::env::var("PI_PROGRAM_RESUME_TOKEN")
        .ok()
        .filter(|s| !s.is_empty());
    if resume_token.is_some() {
        std::env::remove_var("PI_PROGRAM_RESUME_TOKEN");
    }

    platform::set_proxy_process_name();

    match platform::run_session(
        stream,
        &dist_dir,
        &agent_dir,
        &base_runtime_dir,
        &build_hash,
        max_shards,
        max_windows,
        &args,
        attach_window_id.as_deref(),
        resume_token.as_deref(),
    ) {
        Some(code) => code,
        None => exec_node_fallback(&dist_dir, &args),
    }
}
