//! Unix (macOS & Linux) platform backend for the `PFU2` interactive TTY proxy.
//!
//! Single-threaded `poll()` event loop with async-signal-safe self-pipe and
//! libuv-compatible `termios` raw mode, preserving tiny per-window RSS at 2,000+
//! simultaneous windows.

use crate::tty::{
    authenticate_binary_v2, build_attach_payload, discard_exact, ensure_connected_shard,
    handle_open_editor, read_live_owner_env, read_u16_str_bounded, send_frame,
    stream_exact_track_last, PFU2_MAX_FRAME_BYTES, TAG_C_ATTACH, TAG_C_INPUT, TAG_C_RESIZE,
    TAG_C_RESUMED, TAG_C_SIGNAL, TAG_H_DETACHED, TAG_H_ERROR, TAG_H_EXIT, TAG_H_OPEN_EDITOR,
    TAG_H_OUTPUT, TAG_H_RAW_MODE, TAG_H_READY, TAG_H_REDIRECT, TAG_H_SUSPEND,
};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::Duration;

pub type HostStream = UnixStream;

static SIG_PIPE_WRITE: AtomicI32 = AtomicI32::new(-1);

struct RawModeGuard {
    stdin_is_tty: bool,
    orig: Option<libc::termios>,
    enabled: bool,
    stdin_active: bool,
}

impl RawModeGuard {
    fn new() -> Self {
        let stdin_is_tty = unsafe { libc::isatty(libc::STDIN_FILENO) == 1 };
        Self {
            stdin_is_tty,
            orig: None,
            enabled: false,
            stdin_active: false,
        }
    }

    fn set(&mut self, enable: bool) {
        if enable == self.enabled {
            return;
        }
        self.enabled = enable;
        self.stdin_active = enable;
        if !self.stdin_is_tty {
            return;
        }
        if enable {
            if self.orig.is_none() {
                let mut t: libc::termios = unsafe { std::mem::zeroed() };
                if unsafe { libc::tcgetattr(libc::STDIN_FILENO, &mut t) } == 0 {
                    self.orig = Some(t);
                }
            }
            if let Some(orig) = self.orig {
                let mut raw = orig;
                raw.c_iflag &= !(libc::BRKINT | libc::ICRNL | libc::INPCK | libc::ISTRIP | libc::IXON);
                raw.c_oflag |= libc::ONLCR;
                raw.c_cflag |= libc::CS8;
                raw.c_lflag &= !(libc::ECHO | libc::ICANON | libc::IEXTEN | libc::ISIG);
                raw.c_cc[libc::VMIN] = 1;
                raw.c_cc[libc::VTIME] = 0;
                unsafe {
                    libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw);
                }
            }
        } else if let Some(orig) = self.orig {
            unsafe {
                libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &orig);
            }
        }
    }
}

impl Drop for RawModeGuard {
    fn drop(&mut self) {
        if self.enabled {
            self.set(false);
        }
    }
}

extern "C" fn on_signal(sig: libc::c_int) {
    let ch: u8 = match sig {
        libc::SIGWINCH => b'W',
        libc::SIGTERM => b'T',
        libc::SIGHUP => b'H',
        libc::SIGCONT => b'C',
        _ => return,
    };
    let fd = SIG_PIPE_WRITE.load(Ordering::Relaxed);
    if fd >= 0 {
        unsafe {
            let _ = libc::write(fd, (&ch as *const u8).cast(), 1);
        }
    }
}

/// Self-pipe that `on_signal` writes to. Dropping it unregisters the write end
/// before closing it, so a later signal cannot write to a reused descriptor.
struct SignalPipe {
    read: i32,
    write: i32,
}

impl Drop for SignalPipe {
    fn drop(&mut self) {
        SIG_PIPE_WRITE.store(-1, Ordering::Relaxed);
        unsafe {
            libc::close(self.read);
            libc::close(self.write);
        }
    }
}

fn setup_signals() -> Option<SignalPipe> {
    let mut fds = [0i32; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return None;
    }
    for &fd in &fds {
        unsafe {
            let fl = libc::fcntl(fd, libc::F_GETFL, 0);
            if fl >= 0 {
                libc::fcntl(fd, libc::F_SETFL, fl | libc::O_NONBLOCK);
            }
            let fdfl = libc::fcntl(fd, libc::F_GETFD, 0);
            if fdfl >= 0 {
                libc::fcntl(fd, libc::F_SETFD, fdfl | libc::FD_CLOEXEC);
            }
        }
    }
    SIG_PIPE_WRITE.store(fds[1], Ordering::Relaxed);

    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = on_signal as *const () as usize;
        libc::sigemptyset(&mut sa.sa_mask);
        sa.sa_flags = libc::SA_RESTART;
        libc::sigaction(libc::SIGWINCH, &sa, std::ptr::null_mut());
        libc::sigaction(libc::SIGTERM, &sa, std::ptr::null_mut());
        libc::sigaction(libc::SIGHUP, &sa, std::ptr::null_mut());
        libc::sigaction(libc::SIGCONT, &sa, std::ptr::null_mut());
    }
    Some(SignalPipe { read: fds[0], write: fds[1] })
}

pub fn is_stdio_tty() -> bool {
    unsafe { libc::isatty(libc::STDIN_FILENO) == 1 && libc::isatty(libc::STDOUT_FILENO) == 1 }
}

pub fn current_uid_tag() -> String {
    unsafe { libc::getuid() }.to_string()
}

pub fn create_private_dir(path: &Path) -> io::Result<()> {
    let mut b = fs::DirBuilder::new();
    b.recursive(true).mode(0o700);
    b.create(path)
}

pub fn is_host_alive(pid: u32, socket_path: &str) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    let alive = unsafe {
        if libc::kill(pid as i32, 0) == 0 {
            true
        } else {
            io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
        }
    };
    alive && Path::new(socket_path).exists()
}

pub fn try_connect_existing_shard(shard_dir: &Path) -> Option<HostStream> {
    let owner = read_live_owner_env(shard_dir)?;
    let mut stream = UnixStream::connect(&owner.socket_path).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    if authenticate_binary_v2(&mut stream, &owner.token).is_err() {
        return None;
    }
    let _ = stream.set_read_timeout(None);
    Some(stream)
}

pub fn spawn_detached_host(
    node_bin: &str,
    bootstrap_path: &Path,
    agent_dir: &Path,
    base_runtime_dir: &Path,
    build_hash: &str,
    shard_index: i32,
    max_shards: i32,
    max_windows: i32,
    log_path: &Path,
) -> io::Result<Child> {
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)?;
    let log_err = log_file.try_clone()?;

    let mut cmd = Command::new(node_bin);
    cmd.arg(bootstrap_path)
        .arg("--agent-dir")
        .arg(agent_dir)
        .arg("--runtime-dir")
        .arg(base_runtime_dir)
        .arg("--build-hash")
        .arg(build_hash)
        .arg("--shard-index")
        .arg(shard_index.to_string())
        .arg("--max-shards")
        .arg(max_shards.to_string())
        .arg("--max-windows")
        .arg(max_windows.to_string())
        .env("FORCE_COLOR", "3")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_err));

    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    cmd.spawn()
}

pub fn exec_node_fallback(node_bin: &str, cli_index: &Path, pass_args: &[String]) -> i32 {
    let mut cmd = Command::new(node_bin);
    cmd.arg(cli_index).args(pass_args);
    let _err = cmd.exec();
    let _ = io::stderr().write_all(b"pi-fabric: failed to execute node fallback\n");
    127
}

pub fn set_proxy_process_name() {
    #[cfg(target_os = "linux")]
    unsafe {
        libc::prctl(libc::PR_SET_NAME, b"pi\0".as_ptr(), 0, 0, 0);
    }
    #[cfg(target_os = "macos")]
    unsafe {
        libc::pthread_setname_np(b"pi\0".as_ptr().cast());
    }
}

fn get_terminal_size() -> (u16, u16) {
    unsafe {
        let mut ws: libc::winsize = std::mem::zeroed();
        if libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut ws) == 0
            && ws.ws_col > 0
            && ws.ws_row > 0
        {
            return (ws.ws_col, ws.ws_row);
        }
        if libc::ioctl(libc::STDIN_FILENO, libc::TIOCGWINSZ, &mut ws) == 0
            && ws.ws_col > 0
            && ws.ws_row > 0
        {
            return (ws.ws_col, ws.ws_row);
        }
    }
    let cols = std::env::var("COLUMNS")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(80);
    let rows = std::env::var("LINES")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(24);
    (cols, rows)
}

fn send_dims_frame(stream: &mut UnixStream, tag: u8) -> io::Result<()> {
    let (cols, rows) = get_terminal_size();
    let mut payload = [0u8; 4];
    payload[0..2].copy_from_slice(&cols.to_be_bytes());
    payload[2..4].copy_from_slice(&rows.to_be_bytes());
    send_frame(stream, tag, &payload)
}

pub fn run_session(
    mut stream: HostStream,
    dist_dir: &Path,
    agent_dir: &Path,
    base_runtime_dir: &Path,
    build_hash: &str,
    max_shards: i32,
    max_windows: i32,
    args: &[String],
    window_id: Option<&str>,
    resume_token: Option<&str>,
) -> Option<i32> {
    let signal_pipe = setup_signals()?;
    let mut raw_guard = RawModeGuard::new();

    let (cols, rows) = get_terminal_size();
    let attach = build_attach_payload(args, window_id, resume_token, cols, rows);
    if send_frame(&mut stream, TAG_C_ATTACH, &attach).is_err() {
        return None;
    }

    let mut redirects = 0i32;
    let mut suspended = false;
    let mut in_buf = [0u8; 4096];
    let mut stdout = io::stdout();
    let mut stderr = io::stderr();

    let result: Option<i32> = loop {
        let mut pfds = [
            libc::pollfd {
                fd: stream.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: signal_pipe.read,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: if !suspended && raw_guard.stdin_active {
                    libc::STDIN_FILENO
                } else {
                    -1
                },
                events: libc::POLLIN,
                revents: 0,
            },
        ];

        let pr = unsafe { libc::poll(pfds.as_mut_ptr(), 3, -1) };
        if pr < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break Some(0);
        }

        // 1. Handle signals from self-pipe.
        if (pfds[1].revents & libc::POLLIN) != 0 {
            let mut sbuf = [0u8; 64];
            let sn = unsafe { libc::read(signal_pipe.read, sbuf.as_mut_ptr().cast(), sbuf.len()) };
            if sn > 0 {
                let mut saw_winch = false;
                for &b in &sbuf[..sn as usize] {
                    match b {
                        b'W' => saw_winch = true,
                        b'T' => {
                            let _ = send_frame(&mut stream, TAG_C_SIGNAL, &[1u8]);
                        }
                        b'H' => {
                            let _ = send_frame(&mut stream, TAG_C_SIGNAL, &[2u8]);
                        }
                        b'C' if suspended => {
                            suspended = false;
                            unsafe {
                                libc::signal(libc::SIGINT, libc::SIG_DFL);
                            }
                            let _ = send_dims_frame(&mut stream, TAG_C_RESUMED);
                        }
                        _ => {}
                    }
                }
                if saw_winch && !suspended {
                    let _ = send_dims_frame(&mut stream, TAG_C_RESIZE);
                }
            }
        }

        // 2. Forward raw local stdin bytes to host socket.
        if pfds[2].fd >= 0 && (pfds[2].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0
        {
            let n = unsafe { libc::read(libc::STDIN_FILENO, in_buf.as_mut_ptr().cast(), in_buf.len()) };
            if n > 0 {
                if send_frame(&mut stream, TAG_C_INPUT, &in_buf[..n as usize]).is_err() {
                    break Some(0);
                }
            } else if n == 0 || io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                raw_guard.stdin_active = false;
            }
        }

        // 3. Process incoming Binary v2 frames from host daemon.
        if (pfds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0 {
            let mut hdr = [0u8; 5];
            if stream.read_exact(&mut hdr).is_err() {
                raw_guard.set(false);
                let _ = stdout.write_all(b"\x1b[?2004l\x1b[<u\x1b[>4;0m\x1b[?25h");
                let _ = stdout.flush();
                break Some(0);
            }
            let tag = hdr[0];
            let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
            if len > PFU2_MAX_FRAME_BYTES {
                raw_guard.set(false);
                let _ = stderr.write_all(b"pi-fabric: oversized frame from interactive host\n");
                break Some(1);
            }

            match tag {
                TAG_H_OUTPUT => {
                    if stream_exact_track_last(&mut stream, &mut stdout, len).is_err() {
                        break Some(0);
                    }
                }
                TAG_H_RAW_MODE => {
                    let mut flag = [0u8; 1];
                    if len != 1 || stream.read_exact(&mut flag).is_err() {
                        break Some(0);
                    }
                    raw_guard.set(flag[0] != 0);
                }
                TAG_H_READY => {
                    if discard_exact(&mut stream, len).is_err() {
                        break Some(0);
                    }
                }
                TAG_H_SUSPEND => {
                    if len > 0 && discard_exact(&mut stream, len).is_err() {
                        break Some(0);
                    }
                    raw_guard.set(false);
                    suspended = true;
                    unsafe {
                        libc::signal(libc::SIGINT, libc::SIG_IGN);
                        if libc::kill(0, libc::SIGTSTP) != 0 {
                            suspended = false;
                            libc::signal(libc::SIGINT, libc::SIG_DFL);
                            let _ = send_dims_frame(&mut stream, TAG_C_RESUMED);
                        }
                    }
                }
                TAG_H_OPEN_EDITOR => {
                    raw_guard.set(false);
                    let Ok(mut writer) = stream.try_clone() else {
                        break Some(0);
                    };
                    if handle_open_editor(&mut stream, &mut writer, len).is_err() {
                        break Some(0);
                    }
                }
                TAG_H_REDIRECT => {
                    if len != 2 {
                        let _ = discard_exact(&mut stream, len);
                        break Some(1);
                    }
                    let mut sb = [0u8; 2];
                    if stream.read_exact(&mut sb).is_err() {
                        break Some(0);
                    }
                    let next_shard = u16::from_be_bytes(sb) as i32;
                    if redirects >= max_shards || next_shard < 0 || next_shard >= max_shards {
                        raw_guard.set(false);
                        let _ = stderr.write_all(b"pi-fabric: interactive host redirect limit exceeded\n");
                        break Some(1);
                    }
                    redirects += 1;
                    drop(stream);
                    let Some(next_stream) = ensure_connected_shard(
                        dist_dir,
                        agent_dir,
                        base_runtime_dir,
                        build_hash,
                        next_shard,
                        max_shards,
                        max_windows,
                    ) else {
                        break None;
                    };
                    stream = next_stream;
                    let (c, r) = get_terminal_size();
                    let next_attach = build_attach_payload(args, window_id, resume_token, c, r);
                    if send_frame(&mut stream, TAG_C_ATTACH, &next_attach).is_err() {
                        break None;
                    }
                }
                crate::tty::TAG_H_REEXEC => {
                    let _ = stdout.write_all(b"\x1b[?2004l\x1b[<u\x1b[>4;0m\x1b[?25h");
                    let _ = stdout.flush();
                    raw_guard.set(false);
                    break Some(crate::tty::reexec(&mut stream, len));
                }
                TAG_H_DETACHED => {
                    let mut rem = len;
                    let win_id = read_u16_str_bounded(&mut stream, 127, &mut rem).unwrap_or_default();
                    let sess_id = read_u16_str_bounded(&mut stream, 127, &mut rem).unwrap_or_default();
                    if rem > 0 {
                        let _ = discard_exact(&mut stream, rem);
                    }
                    raw_guard.set(false);
                    let _ = write!(
                        stdout,
                        "\x1b[2mDetached interactive window {win_id} (session {sess_id}). Reattach with:\x1b[0m\npi-fabric --attach-ui {win_id}\n"
                    );
                    let _ = stdout.flush();
                    break Some(0);
                }
                TAG_H_EXIT => {
                    raw_guard.set(false);
                    if len < 12 {
                        let _ = discard_exact(&mut stream, len);
                        break Some(1);
                    }
                    let mut eb = [0u8; 8];
                    if stream.read_exact(&mut eb).is_err() {
                        break Some(1);
                    }
                    let exit_code = i32::from_be_bytes([eb[0], eb[1], eb[2], eb[3]]);
                    let stderr_len = u32::from_be_bytes([eb[4], eb[5], eb[6], eb[7]]) as usize;
                    let mut rem = len - 8;
                    if stderr_len > rem {
                        let _ = discard_exact(&mut stream, rem);
                        break Some(exit_code);
                    }
                    if stderr_len > 0 {
                        if let Ok(last) = stream_exact_track_last(&mut stream, &mut stderr, stderr_len) {
                            if last != Some(b'\n') {
                                let _ = stderr.write_all(b"\n");
                            }
                            let _ = stderr.flush();
                        } else {
                            break Some(exit_code);
                        }
                        rem -= stderr_len;
                    }
                    if rem >= 4 {
                        let mut rlb = [0u8; 4];
                        if stream.read_exact(&mut rlb).is_ok() {
                            let resume_len = u32::from_be_bytes(rlb) as usize;
                            rem -= 4;
                            if resume_len > 0 && resume_len <= rem {
                                let _ = stdout.write_all(b"\x1b[2mTo resume this session:\x1b[0m\n");
                                let _ = stream_exact_track_last(&mut stream, &mut stdout, resume_len);
                                let _ = stdout.write_all(b"\n");
                                let _ = stdout.flush();
                                rem -= resume_len;
                            }
                        }
                    }
                    if rem > 0 {
                        let _ = discard_exact(&mut stream, rem);
                    }
                    break Some(exit_code);
                }
                TAG_H_ERROR => {
                    raw_guard.set(false);
                    let _ = stderr.write_all(b"pi-fabric: ");
                    let _ = stream_exact_track_last(&mut stream, &mut stderr, len);
                    let _ = stderr.write_all(b"\n");
                    let _ = stderr.flush();
                    break Some(1);
                }
                _ => {
                    if discard_exact(&mut stream, len).is_err() {
                        break Some(0);
                    }
                }
            }
        }
    };

    raw_guard.set(false);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_attach_unregisters_the_signal_pipe() {
        let (stream, peer) = UnixStream::pair().unwrap();
        drop(peer);
        let dir = Path::new("/");
        assert_eq!(run_session(stream, dir, dir, dir, "test", 1, 1, &[], None, None), None);
        assert_eq!(SIG_PIPE_WRITE.load(Ordering::Relaxed), -1);
    }
}
