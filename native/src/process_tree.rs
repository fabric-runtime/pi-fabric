//! Cross-platform process-tree spawning, PATH/PATHEXT resolution, and reliable
//! tree termination (POSIX process groups + Windows Job Objects).

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::process::{CommandExt, ExitStatusExt};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// A spawned child process coupled with OS-native process-tree ownership.
pub struct ManagedChild {
    pub child: Child,
    #[cfg(windows)]
    job: Option<WinJobHandle>,
}

/// Thread-safe handle capable of terminating an entire spawned process tree.
#[derive(Clone)]
pub struct TreeKiller {
    #[cfg(unix)]
    pid: u32,
    #[cfg(windows)]
    inner: std::sync::Arc<WinKillerInner>,
}

#[cfg(windows)]
struct WinKillerInner {
    pid: u32,
    job: std::sync::Mutex<Option<isize>>,
}

#[cfg(windows)]
struct WinJobHandle {
    handle: isize,
}

#[cfg(windows)]
impl Drop for WinJobHandle {
    fn drop(&mut self) {
        if self.handle != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle as _);
            }
        }
    }
}

#[cfg(windows)]
unsafe impl Send for WinJobHandle {}
#[cfg(windows)]
unsafe impl Sync for WinJobHandle {}

impl TreeKiller {
    pub fn kill_tree(&self) {
        #[cfg(unix)]
        {
            if self.pid > 0 && self.pid <= i32::MAX as u32 {
                let pgid = self.pid as i32;
                unsafe {
                    libc::kill(-pgid, libc::SIGKILL);
                    libc::kill(pgid, libc::SIGKILL);
                }
            }
        }
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::CloseHandle;
            use windows_sys::Win32::System::JobObjects::TerminateJobObject;
            use windows_sys::Win32::System::Threading::{
                OpenProcess, TerminateProcess, PROCESS_TERMINATE,
            };
            let guard = self.inner.job.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(h) = *guard {
                if h != 0 {
                    unsafe {
                        TerminateJobObject(h as _, 1);
                    }
                    return;
                }
            }
            drop(guard);
            if self.inner.pid > 0 {
                unsafe {
                    let proc_h = OpenProcess(PROCESS_TERMINATE, 0, self.inner.pid);
                    if !proc_h.is_null() {
                        TerminateProcess(proc_h, 1);
                        CloseHandle(proc_h);
                    }
                }
            }
        }
    }
}

impl ManagedChild {
    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        self.child.wait()
    }

    /// Release the job handle reference from the killer after the child exits so
    /// closing the JobObject cleans up any straggler descendants immediately.
    #[cfg(windows)]
    pub fn clear_killer_job(&self, killer: &TreeKiller) {
        let mut guard = killer.inner.job.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }

    #[cfg(unix)]
    pub fn clear_killer_job(&self, _killer: &TreeKiller) {}
}

/// Decode a process ExitStatus into the conventional shell exit code.
pub fn decode_exit_status(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    if let Some(sig) = status.signal() {
        return 128 + sig;
    }
    1
}

/// Environment map that preserves exact casing while matching keys case-insensitively on Windows.
#[derive(Clone)]
pub struct EnvMap {
    /// Lowercased key on Windows, exact key on Unix -> (original_key, value).
    entries: HashMap<String, (OsString, OsString)>,
}

impl EnvMap {
    pub fn from_current_process() -> Self {
        let mut entries = HashMap::new();
        for (k, v) in std::env::vars_os() {
            if let Some(ks) = k.to_str() {
                entries.insert(Self::norm_key(ks), (k, v));
            }
        }
        Self { entries }
    }

    fn norm_key(k: &str) -> String {
        #[cfg(windows)]
        {
            k.to_ascii_lowercase()
        }
        #[cfg(not(windows))]
        {
            k.to_string()
        }
    }

    pub fn set(&mut self, key: &str, val: &str) {
        self.entries.insert(
            Self::norm_key(key),
            (OsString::from(key), OsString::from(val)),
        );
    }

    pub fn unset(&mut self, key: &str) {
        self.entries.remove(&Self::norm_key(key));
    }

    pub fn get(&self, key: &str) -> Option<&OsStr> {
        self.entries
            .get(&Self::norm_key(key))
            .map(|(_, v)| v.as_os_str())
    }

    pub fn iter(&self) -> impl Iterator<Item = (&OsStr, &OsStr)> {
        self.entries
            .values()
            .map(|(k, v)| (k.as_os_str(), v.as_os_str()))
    }
}

/// Resolved executable target on the current OS.
pub enum ResolvedProgram {
    Direct(PathBuf),
    #[cfg(windows)]
    CmdScript(PathBuf),
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(windows)]
fn is_cmd_script(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
        .unwrap_or(false)
}

#[cfg(windows)]
fn pathext_list(env: &EnvMap) -> Vec<String> {
    let raw = env
        .get("PATHEXT")
        .and_then(|v| v.to_str())
        .unwrap_or(".COM;.EXE;.BAT;.CMD");
    let mut exts: Vec<String> = raw
        .split(';')
        .filter(|s| !s.is_empty())
        .map(|s| {
            if s.starts_with('.') {
                s.to_string()
            } else {
                format!(".{s}")
            }
        })
        .collect();
    if exts.is_empty() {
        exts.extend([
            ".COM".to_string(),
            ".EXE".to_string(),
            ".BAT".to_string(),
            ".CMD".to_string(),
        ]);
    }
    exts
}

#[cfg(windows)]
fn resolve_candidate_win(base: &Path, exts: &[String]) -> Option<ResolvedProgram> {
    if base.extension().is_some() && is_executable_file(base) {
        return Some(if is_cmd_script(base) {
            ResolvedProgram::CmdScript(base.to_path_buf())
        } else {
            ResolvedProgram::Direct(base.to_path_buf())
        });
    }
    for ext in exts {
        let mut os = base.as_os_str().to_os_string();
        os.push(ext);
        let candidate = PathBuf::from(os);
        if is_executable_file(&candidate) {
            return Some(if is_cmd_script(&candidate) {
                ResolvedProgram::CmdScript(candidate)
            } else {
                ResolvedProgram::Direct(candidate)
            });
        }
    }
    if is_executable_file(base) {
        return Some(ResolvedProgram::Direct(base.to_path_buf()));
    }
    None
}

/// Resolve `program` using `cwd` (when it contains a path separator) or `env`'s `PATH`.
pub fn resolve_program(program: &str, cwd: &Path, env: &EnvMap) -> Option<ResolvedProgram> {
    if program.is_empty() {
        return None;
    }
    let has_sep = program.contains('/') || (cfg!(windows) && program.contains('\\'));
    if has_sep {
        let p = Path::new(program);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            cwd.join(p)
        };
        #[cfg(windows)]
        {
            let exts = pathext_list(env);
            return resolve_candidate_win(&full, &exts);
        }
        #[cfg(not(windows))]
        {
            return is_executable_file(&full).then_some(ResolvedProgram::Direct(full));
        }
    }

    let path_val = env.get("PATH")?;
    #[cfg(windows)]
    let exts = pathext_list(env);

    for dir in std::env::split_paths(path_val) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(program);
        #[cfg(windows)]
        {
            if let Some(found) = resolve_candidate_win(&candidate, &exts) {
                return Some(found);
            }
        }
        #[cfg(not(windows))]
        {
            if is_executable_file(&candidate) {
                return Some(ResolvedProgram::Direct(candidate));
            }
        }
    }
    None
}

#[cfg(windows)]
fn quote_cmd_arg(arg: &str) -> String {
    if !arg.is_empty()
        && !arg
            .bytes()
            .any(|b| matches!(b, b' ' | b'\t' | b'"' | b'&' | b'|' | b'<' | b'>' | b'^' | b'(' | b')' | b'%'))
    {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    for ch in arg.chars() {
        if ch == '"' {
            out.push_str("\"\"");
        } else {
            out.push(ch);
        }
    }
    out.push('"');
    out
}

/// Spawn a command inside its own process group (Unix) or Job Object (Windows).
pub fn spawn_managed(
    program: &ResolvedProgram,
    args: &[String],
    cwd: &Path,
    env: &EnvMap,
    stdin: Stdio,
    stdout: Stdio,
    stderr: Stdio,
) -> io::Result<(ManagedChild, TreeKiller)> {
    let mut cmd = match program {
        ResolvedProgram::Direct(path) => {
            let mut c = Command::new(path);
            c.args(args);
            c
        }
        #[cfg(windows)]
        ResolvedProgram::CmdScript(path) => {
            let comspec = env
                .get("COMSPEC")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("cmd.exe"));
            let mut line = quote_cmd_arg(&path.to_string_lossy());
            for arg in args {
                line.push(' ');
                line.push_str(&quote_cmd_arg(arg));
            }
            let mut c = Command::new(comspec);
            c.raw_arg("/d /s /c");
            c.raw_arg(format!("\"{line}\""));
            c
        }
    };

    cmd.current_dir(cwd)
        .stdin(stdin)
        .stdout(stdout)
        .stderr(stderr)
        .env_clear();
    for (k, v) in env.iter() {
        cmd.env(k, v);
    }

    #[cfg(unix)]
    {
        cmd.process_group(0);
        unsafe {
            cmd.pre_exec(|| {
                libc::signal(libc::SIGPIPE, libc::SIG_DFL);
                Ok(())
            });
        }
        let child = cmd.spawn()?;
        let pid = child.id();
        Ok((ManagedChild { child }, TreeKiller { pid }))
    }

    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        use windows_sys::Win32::System::Threading::{CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW};

        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);

        // Create Job Object with KILL_ON_JOB_CLOSE before spawning so we can bind immediately.
        let job_raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        let mut job_handle: Option<WinJobHandle> = if !job_raw.is_null() {
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = unsafe {
                SetInformationJobObject(
                    job_raw,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok != 0 {
                Some(WinJobHandle {
                    handle: job_raw as isize,
                })
            } else {
                unsafe { CloseHandle(job_raw) };
                None
            }
        } else {
            None
        };

        let child = cmd.spawn()?;
        let pid = child.id();

        let mut assigned_raw: Option<isize> = None;
        if let Some(ref jh) = job_handle {
            let assigned =
                unsafe { AssignProcessToJobObject(jh.handle as _, child.as_raw_handle() as _) };
            if assigned != 0 {
                assigned_raw = Some(jh.handle);
            } else {
                // Drop unused job handle if nested job assignment wasn't permitted.
                job_handle = None;
            }
        }

        let killer = TreeKiller {
            inner: std::sync::Arc::new(WinKillerInner {
                pid,
                job: std::sync::Mutex::new(assigned_raw),
            }),
        };
        Ok((
            ManagedChild {
                child,
                job: job_handle,
            },
            killer,
        ))
    }
}
