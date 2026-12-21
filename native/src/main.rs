//! pi-fabric-native — Unified cross-platform multi-call native helper for pi-fabric.
//!
//! Two modes in a single binary (paying Rust's `std` footprint once per target):
//!   1. `--exec-worker` (or argv[0] starting with `pi-fabric-exec`):
//!      Multiplexed `PFX2` direct-exec and fast shell-subset forwarder with
//!      POSIX process-group isolation and Windows Job Object process-tree cleanup.
//!   2. Default mode (TTY proxy):
//!      Binary v2 (`PFU2`) interactive TTY proxy over AF_UNIX sockets (POSIX)
//!      or Named Pipes (Windows) with automatic Node.js fallback.

mod exec;
mod process_tree;
mod sha256;
mod tty;
#[cfg(unix)]
mod tty_unix;
#[cfg(windows)]
mod tty_win;
mod window_env;

fn is_exec_worker_invocation() -> bool {
    let mut args = std::env::args_os();
    if let Some(arg0) = args.next() {
        if let Some(file_name) = std::path::Path::new(&arg0).file_name().and_then(|s| s.to_str()) {
            if file_name.starts_with("pi-fabric-exec") {
                return true;
            }
        }
    }
    if let Some(arg1) = args.next() {
        if arg1 == "--exec-worker" {
            return true;
        }
    }
    false
}

fn main() {
    let code = if is_exec_worker_invocation() {
        exec::run()
    } else {
        tty::run()
    };
    std::process::exit(code);
}
