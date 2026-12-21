//! Windows platform backend for the `PFU2` interactive TTY proxy.
//!
//! Connects to the shared host daemon over a full-duplex overlapped Windows
//! Named Pipe (`\\.\pipe\pi-fabric-ui-*`), manages Windows Console VT raw mode,
//! forwards stdin + resize events, and falls back to Node.js cleanly.

use crate::sha256::sha256_hex_prefix;
use crate::tty::{
    authenticate_binary_v2, build_attach_payload, discard_exact, ensure_connected_shard,
    handle_open_editor, read_live_owner_env, read_u16_str_bounded, send_frame,
    stream_exact_track_last, PFU2_MAX_FRAME_BYTES, TAG_C_ATTACH, TAG_C_INPUT, TAG_C_RESIZE,
    TAG_C_RESUMED, TAG_H_DETACHED, TAG_H_ERROR, TAG_H_EXIT, TAG_H_OPEN_EDITOR, TAG_H_OUTPUT,
    TAG_H_RAW_MODE, TAG_H_READY, TAG_H_REDIRECT, TAG_H_SUSPEND,
};
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_IO_PENDING, ERROR_PIPE_BUSY, HANDLE, INVALID_HANDLE_VALUE,
    STATUS_PENDING, STILL_ACTIVE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_FLAG_OVERLAPPED, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
    OPEN_EXISTING,
};
use windows_sys::Win32::System::Console::{
    GetConsoleMode, GetConsoleScreenBufferInfo, GetStdHandle, SetConsoleMode,
    CONSOLE_SCREEN_BUFFER_INFO, ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT, ENABLE_PROCESSED_INPUT,
    ENABLE_PROCESSED_OUTPUT, ENABLE_VIRTUAL_TERMINAL_INPUT, ENABLE_VIRTUAL_TERMINAL_PROCESSING,
    STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::Pipes::{PeekNamedPipe, WaitNamedPipeW};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetExitCodeProcess, OpenProcess, WaitForSingleObject, CREATE_NEW_PROCESS_GROUP,
    CREATE_NO_WINDOW, DETACHED_PROCESS, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION,
};

fn to_wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

struct PipeInner {
    handle: isize,
}

impl Drop for PipeInner {
    fn drop(&mut self) {
        if self.handle != 0 && self.handle != INVALID_HANDLE_VALUE as isize {
            unsafe {
                CloseHandle(self.handle as HANDLE);
            }
        }
    }
}

/// Full-duplex overlapped Windows Named Pipe stream.
#[derive(Clone)]
pub struct HostStream {
    inner: Arc<PipeInner>,
    io_timeout: Option<Duration>,
}

impl HostStream {
    fn connect(pipe_name: &str) -> io::Result<Self> {
        let wide = to_wide(pipe_name);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let h = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    FILE_GENERIC_READ | FILE_GENERIC_WRITE,
                    0,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED,
                    std::ptr::null_mut(),
                )
            };
            if h != INVALID_HANDLE_VALUE {
                return Ok(Self {
                    inner: Arc::new(PipeInner { handle: h as isize }),
                    io_timeout: None,
                });
            }
            let err = unsafe { GetLastError() };
            if err == ERROR_PIPE_BUSY && Instant::now() < deadline {
                unsafe {
                    WaitNamedPipeW(wide.as_ptr(), 500);
                }
                continue;
            }
            return Err(io::Error::from_raw_os_error(err as i32));
        }
    }

    fn set_io_timeout(&mut self, timeout: Option<Duration>) {
        self.io_timeout = timeout;
    }

    /// Cancel a pending operation and wait until the kernel is done with `ov` and
    /// its buffer. Polls the status, since the event may be what failed.
    fn cancel_overlapped(&self, ov: &OVERLAPPED) {
        unsafe {
            CancelIoEx(self.inner.handle as HANDLE, ov);
            while std::ptr::read_volatile(&ov.Internal) == STATUS_PENDING as usize {
                thread::sleep(Duration::from_millis(1));
            }
        }
    }

    fn wait_overlapped(&self, ov: &mut OVERLAPPED) -> io::Result<usize> {
        let wait_ms = self
            .io_timeout
            .map(|d| d.as_millis().min(u32::MAX as u128 - 1) as u32)
            .unwrap_or(INFINITE);
        let wait_rc = unsafe { WaitForSingleObject(ov.hEvent, wait_ms) };
        if wait_rc == WAIT_TIMEOUT {
            self.cancel_overlapped(ov);
            return Err(io::Error::new(io::ErrorKind::TimedOut, "named pipe I/O timed out"));
        }
        if wait_rc != WAIT_OBJECT_0 {
            let err = io::Error::last_os_error();
            self.cancel_overlapped(ov);
            return Err(err);
        }
        let mut transferred = 0u32;
        let got = unsafe {
            GetOverlappedResult(self.inner.handle as HANDLE, ov, &mut transferred, 1)
        };
        if got != 0 {
            Ok(transferred as usize)
        } else {
            Err(io::Error::last_os_error())
        }
    }

    fn overlapped_read(&self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let evt = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if evt.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = evt;
        let mut read_bytes = 0u32;
        let ok = unsafe {
            ReadFile(
                self.inner.handle as HANDLE,
                buf.as_mut_ptr(),
                buf.len().min(u32::MAX as usize) as u32,
                &mut read_bytes,
                &mut ov,
            )
        };
        let res = if ok != 0 {
            Ok(read_bytes as usize)
        } else {
            let err = unsafe { GetLastError() };
            if err == ERROR_IO_PENDING {
                self.wait_overlapped(&mut ov)
            } else {
                Err(io::Error::from_raw_os_error(err as i32))
            }
        };
        unsafe { CloseHandle(evt) };
        res
    }

    fn overlapped_write(&self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let evt = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if evt.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = evt;
        let mut written = 0u32;
        let ok = unsafe {
            WriteFile(
                self.inner.handle as HANDLE,
                buf.as_ptr(),
                buf.len().min(u32::MAX as usize) as u32,
                &mut written,
                &mut ov,
            )
        };
        let res = if ok != 0 {
            Ok(written as usize)
        } else {
            let err = unsafe { GetLastError() };
            if err == ERROR_IO_PENDING {
                self.wait_overlapped(&mut ov)
            } else {
                Err(io::Error::from_raw_os_error(err as i32))
            }
        };
        unsafe { CloseHandle(evt) };
        res
    }
}

impl Read for HostStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.overlapped_read(buf)
    }
}

impl Write for HostStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.overlapped_write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct RawModeGuard {
    in_handle: isize,
    out_handle: isize,
    orig_in: Option<u32>,
    orig_out: Option<u32>,
    enabled: bool,
}

impl RawModeGuard {
    fn new() -> Self {
        let in_h = unsafe { GetStdHandle(STD_INPUT_HANDLE) } as isize;
        let out_h = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) } as isize;
        Self {
            in_handle: in_h,
            out_handle: out_h,
            orig_in: None,
            orig_out: None,
            enabled: false,
        }
    }

    fn set(&mut self, enable: bool) {
        if enable == self.enabled {
            return;
        }
        self.enabled = enable;
        if enable {
            if self.orig_in.is_none() {
                let mut mode = 0u32;
                if unsafe { GetConsoleMode(self.in_handle as HANDLE, &mut mode) } != 0 {
                    self.orig_in = Some(mode);
                }
            }
            if self.orig_out.is_none() {
                let mut mode = 0u32;
                if unsafe { GetConsoleMode(self.out_handle as HANDLE, &mut mode) } != 0 {
                    self.orig_out = Some(mode);
                }
            }
            if let Some(orig) = self.orig_in {
                let raw = (orig & !(ENABLE_ECHO_INPUT | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT))
                    | ENABLE_VIRTUAL_TERMINAL_INPUT;
                unsafe {
                    SetConsoleMode(self.in_handle as HANDLE, raw);
                }
            }
            if let Some(orig) = self.orig_out {
                let raw = orig | ENABLE_PROCESSED_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING;
                unsafe {
                    SetConsoleMode(self.out_handle as HANDLE, raw);
                }
            }
        } else {
            if let Some(orig) = self.orig_in {
                unsafe {
                    SetConsoleMode(self.in_handle as HANDLE, orig);
                }
            }
            if let Some(orig) = self.orig_out {
                unsafe {
                    SetConsoleMode(self.out_handle as HANDLE, orig);
                }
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

pub fn is_stdio_tty() -> bool {
    unsafe {
        let mut mode = 0u32;
        let in_ok = GetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), &mut mode) != 0;
        let out_ok = GetConsoleMode(GetStdHandle(STD_OUTPUT_HANDLE), &mut mode) != 0;
        in_ok && out_ok
    }
}

pub fn current_uid_tag() -> String {
    let user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "user".to_string());
    sha256_hex_prefix(user.as_bytes(), 8)
}

pub fn create_private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)
}

pub fn is_host_alive(pid: u32, _socket_path: &str) -> bool {
    if pid == 0 {
        return false;
    }
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return false;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code) != 0 && code == STILL_ACTIVE as u32;
        CloseHandle(h);
        ok
    }
}

pub fn try_connect_existing_shard(shard_dir: &Path) -> Option<HostStream> {
    let owner = read_live_owner_env(shard_dir)?;
    let mut stream = HostStream::connect(&owner.socket_path).ok()?;
    stream.set_io_timeout(Some(Duration::from_secs(5)));
    if authenticate_binary_v2(&mut stream, &owner.token).is_err() {
        return None;
    }
    stream.set_io_timeout(None);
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
        .stderr(Stdio::from(log_err))
        .creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS | CREATE_NO_WINDOW);
    cmd.spawn()
}

pub fn exec_node_fallback(node_bin: &str, cli_index: &Path, pass_args: &[String]) -> i32 {
    let status = Command::new(node_bin)
        .arg(cli_index)
        .args(pass_args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status();
    match status {
        Ok(s) => s.code().unwrap_or(1),
        Err(_) => {
            let _ = io::stderr().write_all(b"pi-fabric: failed to execute node fallback\n");
            127
        }
    }
}

pub fn set_proxy_process_name() {}

fn get_terminal_size() -> (u16, u16) {
    unsafe {
        let mut info: CONSOLE_SCREEN_BUFFER_INFO = std::mem::zeroed();
        if GetConsoleScreenBufferInfo(GetStdHandle(STD_OUTPUT_HANDLE), &mut info) != 0 {
            let cols = (info.srWindow.Right - info.srWindow.Left + 1).max(1) as u16;
            let rows = (info.srWindow.Bottom - info.srWindow.Top + 1).max(1) as u16;
            return (cols, rows);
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

fn send_dims_frame(writer: &Mutex<HostStream>, tag: u8) -> io::Result<()> {
    let (cols, rows) = get_terminal_size();
    let mut payload = [0u8; 4];
    payload[0..2].copy_from_slice(&cols.to_be_bytes());
    payload[2..4].copy_from_slice(&rows.to_be_bytes());
    let mut g = writer.lock().unwrap_or_else(|e| e.into_inner());
    send_frame(&mut *g, tag, &payload)
}

pub fn run_session(
    mut reader: HostStream,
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
    let writer = Arc::new(Mutex::new(reader.clone()));
    let mut raw_guard = RawModeGuard::new();
    let stdin_active = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));

    let (cols, rows) = get_terminal_size();
    let attach = build_attach_payload(args, window_id, resume_token, cols, rows);
    {
        let mut g = writer.lock().unwrap_or_else(|e| e.into_inner());
        if send_frame(&mut *g, TAG_C_ATTACH, &attach).is_err() {
            return None;
        }
    }

    // Background stdin forwarder thread. Polls readiness before reading so it
    // never blocks inside ReadFile while an external editor owns stdin.
    let stdin_writer = Arc::clone(&writer);
    let stdin_flag = Arc::clone(&stdin_active);
    let stdin_in_read = Arc::new(AtomicBool::new(false));
    let stdin_in_read_t = Arc::clone(&stdin_in_read);
    let stdin_done = Arc::clone(&done);
    let stdin_is_console = is_stdio_tty();
    let stdin_thread = thread::Builder::new()
        .stack_size(64 * 1024)
        .spawn(move || {
            let in_h = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
            let mut stdin = io::stdin().lock();
            let mut buf = [0u8; 4096];
            while !stdin_done.load(Ordering::Relaxed) {
                if !stdin_flag.load(Ordering::Relaxed) {
                    thread::sleep(Duration::from_millis(15));
                    continue;
                }
                let ready = if stdin_is_console {
                    unsafe { WaitForSingleObject(in_h, 25) == WAIT_OBJECT_0 }
                } else {
                    let mut avail = 0u32;
                    let ok = unsafe {
                        PeekNamedPipe(
                            in_h,
                            std::ptr::null_mut(),
                            0,
                            std::ptr::null_mut(),
                            &mut avail,
                            std::ptr::null_mut(),
                        )
                    };
                    if ok == 0 {
                        // Pipe closed or non-pipe handle; fall through to read to detect EOF.
                        true
                    } else if avail > 0 {
                        true
                    } else {
                        thread::sleep(Duration::from_millis(10));
                        false
                    }
                };
                if !ready || !stdin_flag.load(Ordering::Relaxed) || stdin_done.load(Ordering::Relaxed) {
                    continue;
                }
                stdin_in_read_t.store(true, Ordering::SeqCst);
                let res = stdin.read(&mut buf);
                stdin_in_read_t.store(false, Ordering::SeqCst);
                match res {
                    Ok(0) => break,
                    Ok(n) => {
                        if stdin_flag.load(Ordering::Relaxed) {
                            let mut g = stdin_writer.lock().unwrap_or_else(|e| e.into_inner());
                            if send_frame(&mut *g, TAG_C_INPUT, &buf[..n]).is_err() {
                                break;
                            }
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });

    // Lightweight console resize watcher (polls size every 120ms when attached to a real console).
    if is_stdio_tty() {
        let resize_writer = Arc::clone(&writer);
        let resize_done = Arc::clone(&done);
        let _resize_thread = thread::Builder::new()
            .stack_size(64 * 1024)
            .spawn(move || {
                let mut prev = (cols, rows);
                while !resize_done.load(Ordering::Relaxed) {
                    thread::sleep(Duration::from_millis(120));
                    let cur = get_terminal_size();
                    if cur != prev {
                        prev = cur;
                        let _ = send_dims_frame(&resize_writer, TAG_C_RESIZE);
                    }
                }
            });
    }

    let mut redirects = 0i32;
    let mut stdout = io::stdout();
    let mut stderr = io::stderr();

    let result: Option<i32> = loop {
        let mut hdr = [0u8; 5];
        if reader.read_exact(&mut hdr).is_err() {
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
                if stream_exact_track_last(&mut reader, &mut stdout, len).is_err() {
                    break Some(0);
                }
            }
            TAG_H_RAW_MODE => {
                let mut flag = [0u8; 1];
                if len != 1 || reader.read_exact(&mut flag).is_err() {
                    break Some(0);
                }
                let on = flag[0] != 0;
                raw_guard.set(on);
                stdin_active.store(on, Ordering::Relaxed);
            }
            TAG_H_READY => {
                if discard_exact(&mut reader, len).is_err() {
                    break Some(0);
                }
            }
            TAG_H_SUSPEND => {
                if len > 0 && discard_exact(&mut reader, len).is_err() {
                    break Some(0);
                }
                let _ = send_dims_frame(&writer, TAG_C_RESUMED);
            }
            TAG_H_OPEN_EDITOR => {
                raw_guard.set(false);
                stdin_active.store(false, Ordering::SeqCst);
                // Ensure the stdin reader has left any in-flight read before handing stdin to the editor.
                let wait_deadline = Instant::now() + Duration::from_millis(100);
                while stdin_in_read.load(Ordering::SeqCst) && Instant::now() < wait_deadline {
                    thread::sleep(Duration::from_millis(5));
                }
                let mut g = writer.lock().unwrap_or_else(|e| e.into_inner());
                if handle_open_editor(&mut reader, &mut *g, len).is_err() {
                    break Some(0);
                }
            }
            TAG_H_REDIRECT => {
                if len != 2 {
                    let _ = discard_exact(&mut reader, len);
                    break Some(1);
                }
                let mut sb = [0u8; 2];
                if reader.read_exact(&mut sb).is_err() {
                    break Some(0);
                }
                let next_shard = u16::from_be_bytes(sb) as i32;
                if redirects >= max_shards || next_shard < 0 || next_shard >= max_shards {
                    raw_guard.set(false);
                    let _ = stderr.write_all(b"pi-fabric: interactive host redirect limit exceeded\n");
                    break Some(1);
                }
                redirects += 1;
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
                reader = next_stream.clone();
                {
                    let mut g = writer.lock().unwrap_or_else(|e| e.into_inner());
                    *g = next_stream;
                    let (c, r) = get_terminal_size();
                    let next_attach = build_attach_payload(args, window_id, resume_token, c, r);
                    if send_frame(&mut *g, TAG_C_ATTACH, &next_attach).is_err() {
                        break None;
                    }
                }
            }
            crate::tty::TAG_H_REEXEC => {
                done.store(true, Ordering::SeqCst);
                stdin_active.store(false, Ordering::SeqCst);
                // A console read may already be blocked when the host retires this window.
                // Cancel it before another process starts reading from the same console.
                if let Ok(worker) = &stdin_thread {
                    use std::os::windows::io::AsRawHandle;
                    use windows_sys::Win32::System::IO::CancelSynchronousIo;
                    let deadline = Instant::now() + Duration::from_secs(1);
                    while !worker.is_finished() && Instant::now() < deadline {
                        unsafe { CancelSynchronousIo(worker.as_raw_handle() as HANDLE); }
                        thread::sleep(Duration::from_millis(5));
                    }
                    if !worker.is_finished() {
                        raw_guard.set(false);
                        eprintln!("pi-fabric: could not release console input; reopen the session manually");
                        break Some(1);
                    }
                }
                let _ = stdout.write_all(b"\x1b[?2004l\x1b[<u\x1b[>4;0m\x1b[?25h");
                let _ = stdout.flush();
                raw_guard.set(false);
                break Some(crate::tty::reexec(&mut reader, len));
            }
            TAG_H_DETACHED => {
                let mut rem = len;
                let win_id = read_u16_str_bounded(&mut reader, 127, &mut rem).unwrap_or_default();
                let sess_id = read_u16_str_bounded(&mut reader, 127, &mut rem).unwrap_or_default();
                if rem > 0 {
                    let _ = discard_exact(&mut reader, rem);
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
                    let _ = discard_exact(&mut reader, len);
                    break Some(1);
                }
                let mut eb = [0u8; 8];
                if reader.read_exact(&mut eb).is_err() {
                    break Some(1);
                }
                let exit_code = i32::from_be_bytes([eb[0], eb[1], eb[2], eb[3]]);
                let stderr_len = u32::from_be_bytes([eb[4], eb[5], eb[6], eb[7]]) as usize;
                let mut rem = len - 8;
                if stderr_len > rem {
                    let _ = discard_exact(&mut reader, rem);
                    break Some(exit_code);
                }
                if stderr_len > 0 {
                    if let Ok(last) = stream_exact_track_last(&mut reader, &mut stderr, stderr_len) {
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
                    if reader.read_exact(&mut rlb).is_ok() {
                        let resume_len = u32::from_be_bytes(rlb) as usize;
                        rem -= 4;
                        if resume_len > 0 && resume_len <= rem {
                            let _ = stdout.write_all(b"\x1b[2mTo resume this session:\x1b[0m\n");
                            let _ = stream_exact_track_last(&mut reader, &mut stdout, resume_len);
                            let _ = stdout.write_all(b"\n");
                            let _ = stdout.flush();
                            rem -= resume_len;
                        }
                    }
                }
                if rem > 0 {
                    let _ = discard_exact(&mut reader, rem);
                }
                break Some(exit_code);
            }
            TAG_H_ERROR => {
                raw_guard.set(false);
                let _ = stderr.write_all(b"pi-fabric: ");
                let _ = stream_exact_track_last(&mut reader, &mut stderr, len);
                let _ = stderr.write_all(b"\n");
                let _ = stderr.flush();
                break Some(1);
            }
            _ => {
                if discard_exact(&mut reader, len).is_err() {
                    break Some(0);
                }
            }
        }
    };

    done.store(true, Ordering::Relaxed);
    stdin_active.store(false, Ordering::Relaxed);
    raw_guard.set(false);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
    use windows_sys::Win32::System::Pipes::CreateNamedPipeW;

    /// A connected client stream and the server end that keeps it open.
    fn connected(name: &str) -> (HostStream, PipeInner) {
        let path = format!(r"\\.\pipe\pi-fabric-test-{}-{name}", std::process::id());
        let wide = to_wide(&path);
        let server = unsafe {
            CreateNamedPipeW(wide.as_ptr(), PIPE_ACCESS_DUPLEX, 0, 1, 512, 512, 0, std::ptr::null())
        };
        assert_ne!(server, INVALID_HANDLE_VALUE);
        (HostStream::connect(&path).unwrap(), PipeInner { handle: server as isize })
    }

    #[test]
    fn timed_out_read_leaves_the_stream_usable() {
        let (mut client, server) = connected("timeout");
        client.set_io_timeout(Some(Duration::from_millis(50)));
        let mut buf = [0u8; 4];
        assert_eq!(client.read(&mut buf).unwrap_err().kind(), io::ErrorKind::TimedOut);

        let mut written = 0u32;
        let ok = unsafe {
            WriteFile(server.handle as HANDLE, b"ping".as_ptr(), 4, &mut written, std::ptr::null_mut())
        };
        assert!(ok != 0 && written == 4);
        assert_eq!(client.read(&mut buf).unwrap(), 4);
        assert_eq!(&buf, b"ping");
    }

    #[test]
    fn failed_wait_finishes_the_pending_read_before_returning() {
        let (client, _server) = connected("failed-wait");
        let mut buf = [0u8; 4];
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        let evt = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        ov.hEvent = evt;
        let mut got = 0u32;
        let ok = unsafe {
            ReadFile(client.inner.handle as HANDLE, buf.as_mut_ptr(), 4, &mut got, &mut ov)
        };
        assert!(ok == 0 && unsafe { GetLastError() } == ERROR_IO_PENDING);

        // The kernel holds its own reference to the event; only our wait fails.
        ov.hEvent = std::ptr::null_mut();
        let result = client.wait_overlapped(&mut ov);
        let pending = unsafe { std::ptr::read_volatile(&ov.Internal) } == STATUS_PENDING as usize;
        if pending {
            // Do not let the test itself free memory the kernel still owns.
            client.cancel_overlapped(&ov);
        }
        unsafe { CloseHandle(evt) };
        assert!(result.is_err());
        assert!(!pending, "wait_overlapped returned with the read still pending");
    }
}
