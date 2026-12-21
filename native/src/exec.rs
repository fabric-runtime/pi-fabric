//! Multiplexed cross-platform exec forwarder (`PFX2`).
//!
//! Runs as a single long-lived worker parked on stdin, multiplexing concurrent
//! direct-exec and fast shell-subset jobs (quotes, `VAR=val`, `cd &&`, `&&`/`||`/`;`,
//! pipelines `|`, `2>&1`, `>/dev/null`, `2>/dev/null`) with:
//!   - POSIX process-group isolation (`kill(-pgid, SIGKILL)`)
//!   - Windows Job Object process-tree cleanup (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`)
//!   - Effective `PATH` / Windows `PATHEXT` resolution per job
//!   - Per-job timeouts, explicit `MSG_CANCEL(job_id)`, and optional in-worker output bounding.

use crate::process_tree::{
    decode_exit_status, resolve_program, spawn_managed, EnvMap, ManagedChild, ResolvedProgram,
    TreeKiller,
};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const PFX2_MAGIC: &[u8; 4] = b"PFX2";
const PFX2_MAX_PAYLOAD_BYTES: usize = 65_536;
const PFX2_MAX_ARGC: usize = 256;
const PFX2_MAX_ENV_DELTA: usize = 64;
const PFX2_STREAM_CHUNK_BYTES: usize = 32_768;

const MSG_EXEC: u8 = 0x01;
const MSG_CANCEL: u8 = 0x02;

const FLAG_SHELL_SUBSET: u8 = 0x01;

const TAG_PID: u8 = 0x01;
const TAG_DATA: u8 = 0x02;
const TAG_EXIT: u8 = 0x03;

const OUTCOME_NORMAL: u8 = 0;
const OUTCOME_TIMED_OUT: u8 = 1;
const OUTCOME_CANCELLED: u8 = 2;
const OUTCOME_SPAWN_FALLBACK: u8 = 3;

struct FrameWriter {
    out: Mutex<io::Stdout>,
}

impl FrameWriter {
    fn new() -> Self {
        Self {
            out: Mutex::new(io::stdout()),
        }
    }

    fn write_magic(&self) -> io::Result<()> {
        let mut g = self.out.lock().unwrap_or_else(|e| e.into_inner());
        g.write_all(PFX2_MAGIC)?;
        g.flush()
    }

    fn send_pid(&self, job_id: u32, pid: u32) -> io::Result<()> {
        let mut frame = [0u8; 9];
        frame[0] = TAG_PID;
        frame[1..5].copy_from_slice(&job_id.to_le_bytes());
        frame[5..9].copy_from_slice(&pid.to_le_bytes());
        let mut g = self.out.lock().unwrap_or_else(|e| e.into_inner());
        g.write_all(&frame)?;
        g.flush()
    }

    fn send_data(&self, job_id: u32, data: &[u8]) -> io::Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        let mut hdr = [0u8; 9];
        hdr[0] = TAG_DATA;
        hdr[1..5].copy_from_slice(&job_id.to_le_bytes());
        hdr[5..9].copy_from_slice(&(data.len() as u32).to_le_bytes());
        let mut g = self.out.lock().unwrap_or_else(|e| e.into_inner());
        g.write_all(&hdr)?;
        g.write_all(data)?;
        g.flush()
    }

    fn send_exit(
        &self,
        job_id: u32,
        exit_code: i32,
        outcome: u8,
        dropped_bytes: u32,
    ) -> io::Result<()> {
        let mut frame = [0u8; 14];
        frame[0] = TAG_EXIT;
        frame[1..5].copy_from_slice(&job_id.to_le_bytes());
        frame[5..9].copy_from_slice(&exit_code.to_le_bytes());
        frame[9] = outcome;
        frame[10..14].copy_from_slice(&dropped_bytes.to_le_bytes());
        let mut g = self.out.lock().unwrap_or_else(|e| e.into_inner());
        g.write_all(&frame)?;
        g.flush()
    }
}

struct JobControl {
    cancelled: AtomicBool,
    timed_out: AtomicBool,
    killers: Mutex<Vec<TreeKiller>>,
    done_pair: (Mutex<bool>, Condvar),
}

impl JobControl {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            timed_out: AtomicBool::new(false),
            killers: Mutex::new(Vec::new()),
            done_pair: (Mutex::new(false), Condvar::new()),
        }
    }

    fn add_killer(&self, killer: TreeKiller) -> bool {
        let mut guard = self.killers.lock().unwrap_or_else(|e| e.into_inner());
        if self.cancelled.load(Ordering::SeqCst) || self.timed_out.load(Ordering::SeqCst) {
            drop(guard);
            killer.kill_tree();
            return false;
        }
        guard.push(killer);
        true
    }

    fn clear_killers(&self) {
        let mut guard = self.killers.lock().unwrap_or_else(|e| e.into_inner());
        guard.clear();
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.kill_all();
        self.mark_done();
    }

    fn timeout(&self) {
        self.timed_out.store(true, Ordering::SeqCst);
        self.kill_all();
    }

    fn kill_all(&self) {
        let list = {
            let guard = self.killers.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone()
        };
        for killer in list {
            killer.kill_tree();
        }
    }

    fn mark_done(&self) {
        let (lock, cv) = &self.done_pair;
        let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
        *done = true;
        cv.notify_all();
    }

    fn is_stopped(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst) || self.timed_out.load(Ordering::SeqCst)
    }
}

struct ExecRequest {
    job_id: u32,
    flags: u8,
    timeout_ms: u32,
    max_output_bytes: u32,
    cwd: String,
    argv: Vec<String>,
    env_set: Vec<(String, String)>,
    env_unset: Vec<String>,
}

fn read_u16_le(buf: &[u8], off: &mut usize) -> Option<u16> {
    if *off + 2 > buf.len() {
        return None;
    }
    let v = u16::from_le_bytes([buf[*off], buf[*off + 1]]);
    *off += 2;
    Some(v)
}

fn read_u32_le(buf: &[u8], off: &mut usize) -> Option<u32> {
    if *off + 4 > buf.len() {
        return None;
    }
    let v = u32::from_le_bytes([buf[*off], buf[*off + 1], buf[*off + 2], buf[*off + 3]]);
    *off += 4;
    Some(v)
}

fn read_len_str(buf: &[u8], off: &mut usize) -> Option<String> {
    let len = read_u16_le(buf, off)? as usize;
    if *off + len > buf.len() {
        return None;
    }
    let slice = &buf[*off..*off + len];
    if slice.contains(&0) {
        return None;
    }
    let s = std::str::from_utf8(slice).ok()?.to_string();
    *off += len;
    Some(s)
}

fn parse_exec_request(payload: &[u8]) -> Option<ExecRequest> {
    let mut off = 0usize;
    let job_id = read_u32_le(payload, &mut off)?;
    if off >= payload.len() {
        return None;
    }
    let flags = payload[off];
    off += 1;
    let timeout_ms = read_u32_le(payload, &mut off)?;
    let max_output_bytes = read_u32_le(payload, &mut off)?;
    let cwd = read_len_str(payload, &mut off)?;
    if cwd.is_empty() {
        return None;
    }
    let argc = read_u16_le(payload, &mut off)? as usize;
    if argc == 0 || argc > PFX2_MAX_ARGC {
        return None;
    }
    let mut argv = Vec::with_capacity(argc);
    for i in 0..argc {
        let arg = read_len_str(payload, &mut off)?;
        if i == 0 && arg.is_empty() {
            return None;
        }
        argv.push(arg);
    }

    let set_count = read_u16_le(payload, &mut off)? as usize;
    if set_count > PFX2_MAX_ENV_DELTA {
        return None;
    }
    let mut env_set = Vec::with_capacity(set_count);
    for _ in 0..set_count {
        let entry = read_len_str(payload, &mut off)?;
        let eq = entry.find('=')?;
        if eq == 0 {
            return None;
        }
        env_set.push((entry[..eq].to_string(), entry[eq + 1..].to_string()));
    }

    let unset_count = read_u16_le(payload, &mut off)? as usize;
    if unset_count > PFX2_MAX_ENV_DELTA {
        return None;
    }
    let mut env_unset = Vec::with_capacity(unset_count);
    for _ in 0..unset_count {
        let key = read_len_str(payload, &mut off)?;
        if key.is_empty() {
            return None;
        }
        env_unset.push(key);
    }

    if off != payload.len() {
        return None;
    }

    Some(ExecRequest {
        job_id,
        flags,
        timeout_ms,
        max_output_bytes,
        cwd,
        argv,
        env_set,
        env_unset,
    })
}

/* ============================================================================
 * Fast shell-subset parser & AST (fail-closed to real shell on anything fancy)
 * ========================================================================== */

#[derive(Debug, Clone, PartialEq, Eq)]
enum ChainOp {
    And,
    Or,
    Semi,
}

#[derive(Debug, Clone)]
struct SimpleCommand {
    env_assigns: Vec<(String, String)>,
    argv: Vec<String>,
    stdout_null: bool,
    stderr_null: bool,
}

#[derive(Debug, Clone)]
struct Pipeline {
    stages: Vec<SimpleCommand>,
}

#[derive(Debug, Clone)]
struct ShellPlan {
    first: Pipeline,
    rest: Vec<(ChainOp, Pipeline)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    Word { text: String, quoted: bool },
    Pipe,
    And,
    Or,
    Semi,
    RedirStderrToStdout,
    RedirStdoutNull,
    RedirStderrNull,
    RedirAllNull,
}

fn is_shell_builtin_fallback(word: &str) -> bool {
    matches!(
        word,
        "." | ":"
            | "["
            | "[["
            | "alias"
            | "bg"
            | "bind"
            | "break"
            | "builtin"
            | "caller"
            | "case"
            | "command"
            | "compgen"
            | "complete"
            | "continue"
            | "declare"
            | "dirs"
            | "disown"
            | "echo"
            | "enable"
            | "eval"
            | "exec"
            | "exit"
            | "export"
            | "fc"
            | "fg"
            | "for"
            | "function"
            | "getopts"
            | "hash"
            | "help"
            | "history"
            | "if"
            | "jobs"
            | "kill"
            | "let"
            | "local"
            | "logout"
            | "mapfile"
            | "popd"
            | "printf"
            | "pushd"
            | "read"
            | "readarray"
            | "readonly"
            | "return"
            | "select"
            | "set"
            | "shift"
            | "shopt"
            | "source"
            | "suspend"
            | "test"
            | "time"
            | "times"
            | "trap"
            | "type"
            | "typeset"
            | "ulimit"
            | "umask"
            | "unalias"
            | "unset"
            | "until"
            | "wait"
            | "while"
    )
}

fn is_valid_env_name(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Tokenize a shell command string for our strict fast subset.
/// Returns `None` on any unsupported shell syntax so callers fail closed to the real shell.
fn tokenize_shell_subset(input: &str) -> Option<Vec<Token>> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut tokens = Vec::new();

    while i < len {
        // Skip horizontal whitespace.
        while i < len && matches!(bytes[i], b' ' | b'\t') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let b = bytes[i];
        // Newlines, comments, subshells, globs, expansions, input redirects -> bail out.
        if matches!(b, b'\n' | b'\r' | b'#' | b'(' | b')' | b'{' | b'}' | b'`' | b'<' | b'!') {
            return None;
        }
        if b == b';' {
            tokens.push(Token::Semi);
            i += 1;
            continue;
        }
        if b == b'&' {
            if i + 1 < len && bytes[i + 1] == b'&' {
                tokens.push(Token::And);
                i += 2;
                continue;
            }
            if input[i..].starts_with("&>/dev/null") {
                let end = i + "&>/dev/null".len();
                if end == len || matches!(bytes[end], b' ' | b'\t' | b';' | b'|' | b'&') {
                    tokens.push(Token::RedirAllNull);
                    i = end;
                    continue;
                }
            }
            return None; // background `&` or unsupported `&>`
        }
        if b == b'|' {
            if i + 1 < len && bytes[i + 1] == b'|' {
                tokens.push(Token::Or);
                i += 2;
            } else {
                tokens.push(Token::Pipe);
                i += 1;
            }
            continue;
        }
        if input[i..].starts_with("2>&1") {
            let end = i + 4;
            if end == len || matches!(bytes[end], b' ' | b'\t' | b';' | b'|' | b'&') {
                tokens.push(Token::RedirStderrToStdout);
                i = end;
                continue;
            }
            return None;
        }
        if input[i..].starts_with("2>/dev/null") {
            let end = i + "2>/dev/null".len();
            if end == len || matches!(bytes[end], b' ' | b'\t' | b';' | b'|' | b'&') {
                tokens.push(Token::RedirStderrNull);
                i = end;
                continue;
            }
            return None;
        }
        if input[i..].starts_with("1>/dev/null") {
            let end = i + "1>/dev/null".len();
            if end == len || matches!(bytes[end], b' ' | b'\t' | b';' | b'|' | b'&') {
                tokens.push(Token::RedirStdoutNull);
                i = end;
                continue;
            }
            return None;
        }
        if input[i..].starts_with(">/dev/null") {
            let end = i + ">/dev/null".len();
            if end == len || matches!(bytes[end], b' ' | b'\t' | b';' | b'|' | b'&') {
                tokens.push(Token::RedirStdoutNull);
                i = end;
                continue;
            }
            return None;
        }
        if b == b'>' {
            return None;
        }

        // Parse a word (supporting single quotes, double quotes without `$`/`\`` expansion, and `\` escapes).
        let mut word = String::new();
        let mut quoted = false;
        while i < len {
            let ch = bytes[i];
            if matches!(ch, b' ' | b'\t' | b';' | b'|' | b'&') {
                break;
            }
            if ch == b'\'' {
                quoted = true;
                i += 1;
                let start = i;
                while i < len && bytes[i] != b'\'' {
                    if matches!(bytes[i], b'\n' | b'\r') {
                        return None;
                    }
                    i += 1;
                }
                if i >= len {
                    return None; // unterminated single quote
                }
                word.push_str(&input[start..i]);
                i += 1;
                continue;
            }
            if ch == b'"' {
                quoted = true;
                i += 1;
                while i < len && bytes[i] != b'"' {
                    let c = bytes[i];
                    // Reject variable/command expansion inside double quotes so real shell handles it.
                    if matches!(c, b'$' | b'`' | b'\n' | b'\r') {
                        return None;
                    }
                    if c == b'\\' {
                        if i + 1 >= len {
                            return None;
                        }
                        let next = bytes[i + 1];
                        if matches!(next, b'"' | b'\\' | b'$' | b'`') {
                            word.push(next as char);
                            i += 2;
                            continue;
                        }
                    }
                    let rest = &input[i..];
                    let ch_unicode = rest.chars().next()?;
                    word.push(ch_unicode);
                    i += ch_unicode.len_utf8();
                }
                if i >= len {
                    return None; // unterminated double quote
                }
                i += 1;
                continue;
            }
            if ch == b'\\' {
                if i + 1 >= len || matches!(bytes[i + 1], b'\n' | b'\r') {
                    return None;
                }
                quoted = true;
                i += 1;
                let rest = &input[i..];
                let ch_unicode = rest.chars().next()?;
                word.push(ch_unicode);
                i += ch_unicode.len_utf8();
                continue;
            }
            // Reject unquoted globs, tilde expansion, variable expansion, redirects, subshells.
            if matches!(
                ch,
                b'$' | b'`' | b'*' | b'?' | b'[' | b']' | b'~' | b'>' | b'<' | b'(' | b')' | b'{' | b'}' | b'\n' | b'\r'
            ) {
                return None;
            }
            let rest = &input[i..];
            let ch_unicode = rest.chars().next()?;
            word.push(ch_unicode);
            i += ch_unicode.len_utf8();
        }

        // Verify with shlex sanity if needed; push token.
        tokens.push(Token::Word { text: word, quoted });
    }

    if tokens.is_empty() {
        return None;
    }
    Some(tokens)
}

fn parse_simple_command(slice: &[Token]) -> Option<SimpleCommand> {
    if slice.is_empty() {
        return None;
    }
    let mut env_assigns = Vec::new();
    let mut argv = Vec::new();
    let mut stdout_null = false;
    let mut stderr_null = false;

    for tok in slice {
        match tok {
            Token::RedirStderrToStdout => {}
            Token::RedirStdoutNull => stdout_null = true,
            Token::RedirStderrNull => stderr_null = true,
            Token::RedirAllNull => {
                stdout_null = true;
                stderr_null = true;
            }
            Token::Word { text, quoted } => {
                if argv.is_empty() && !quoted {
                    if let Some(eq) = text.find('=') {
                        let key = &text[..eq];
                        if is_valid_env_name(key) {
                            env_assigns.push((key.to_string(), text[eq + 1..].to_string()));
                            continue;
                        }
                    }
                }
                argv.push(text.clone());
            }
            _ => return None,
        }
    }

    if argv.is_empty() || argv.len() > PFX2_MAX_ARGC {
        return None;
    }
    let bin = &argv[0];
    if bin.is_empty() || is_shell_builtin_fallback(bin) {
        return None;
    }
    // `cd` with env prefix or >2 args falls back to real shell.
    if bin == "cd" && (!env_assigns.is_empty() || argv.len() != 2 || argv[1] == "-") {
        return None;
    }
    Some(SimpleCommand {
        env_assigns,
        argv,
        stdout_null,
        stderr_null,
    })
}

fn parse_pipeline(slice: &[Token]) -> Option<Pipeline> {
    if slice.is_empty() {
        return None;
    }
    let mut stages = Vec::new();
    let mut start = 0usize;
    for (idx, tok) in slice.iter().enumerate() {
        if *tok == Token::Pipe {
            stages.push(parse_simple_command(&slice[start..idx])?);
            start = idx + 1;
        }
    }
    stages.push(parse_simple_command(&slice[start..])?);
    if stages.is_empty() || stages.len() > 16 {
        return None;
    }
    // Disallow `cd` inside a multi-stage pipeline (subshell semantics differ).
    if stages.len() > 1 && stages.iter().any(|s| s.argv[0] == "cd") {
        return None;
    }
    Some(Pipeline { stages })
}

fn parse_shell_plan(cmd: &str) -> Option<ShellPlan> {
    if cmd.trim().is_empty() || cmd.len() > 16_384 {
        return None;
    }
    // Ensure shlex recognizes balanced quoting for pure single-command sanity when no operators exist.
    let _ = shlex::split;
    let tokens = tokenize_shell_subset(cmd)?;
    let mut parts: Vec<(Option<ChainOp>, &[Token])> = Vec::new();
    let mut start = 0usize;
    let mut pending_op: Option<ChainOp> = None;

    for (idx, tok) in tokens.iter().enumerate() {
        let op = match tok {
            Token::And => Some(ChainOp::And),
            Token::Or => Some(ChainOp::Or),
            Token::Semi => Some(ChainOp::Semi),
            _ => None,
        };
        if let Some(op) = op {
            if idx == start {
                return None;
            }
            parts.push((pending_op, &tokens[start..idx]));
            pending_op = Some(op);
            start = idx + 1;
        }
    }
    if start < tokens.len() {
        parts.push((pending_op, &tokens[start..]));
    } else if !matches!(pending_op, Some(ChainOp::Semi)) {
        // Trailing `&&` or `||` is invalid / incomplete.
        return None;
    }

    if parts.is_empty() || parts.len() > 32 {
        return None;
    }
    let first = parse_pipeline(parts[0].1)?;
    let mut rest = Vec::with_capacity(parts.len() - 1);
    for (op, slice) in parts.into_iter().skip(1) {
        rest.push((op?, parse_pipeline(slice)?));
    }
    Some(ShellPlan { first, rest })
}

/* ============================================================================
 * Job execution engine (single command, pipelines, and &&/||/; chains)
 * ========================================================================== */

struct OutputBudget {
    max_bytes: usize,
    sent_bytes: usize,
    dropped_bytes: u32,
}

impl OutputBudget {
    fn new(max_bytes: u32) -> Self {
        Self {
            max_bytes: max_bytes as usize,
            sent_bytes: 0,
            dropped_bytes: 0,
        }
    }

    fn emit(&mut self, writer: &FrameWriter, job_id: u32, chunk: &[u8]) -> io::Result<()> {
        if chunk.is_empty() {
            return Ok(());
        }
        if self.max_bytes == 0 {
            return writer.send_data(job_id, chunk);
        }
        let rem = self.max_bytes.saturating_sub(self.sent_bytes);
        if rem == 0 {
            self.dropped_bytes = self.dropped_bytes.saturating_add(chunk.len() as u32);
            return Ok(());
        }
        let take = rem.min(chunk.len());
        writer.send_data(job_id, &chunk[..take])?;
        self.sent_bytes += take;
        if take < chunk.len() {
            self.dropped_bytes = self
                .dropped_bytes
                .saturating_add((chunk.len() - take) as u32);
        }
        Ok(())
    }
}

enum PipelineOutcome {
    Exit(i32),
    Fallback,
    IoBroken,
}

fn execute_pipeline(
    pipeline: &Pipeline,
    cwd: &mut PathBuf,
    base_env: &EnvMap,
    ctrl: &Arc<JobControl>,
    writer: &Arc<FrameWriter>,
    job_id: u32,
    budget: &mut OutputBudget,
    started_any: &mut bool,
) -> PipelineOutcome {
    if ctrl.is_stopped() {
        return PipelineOutcome::Exit(1);
    }

    // Handle single-stage built-ins (`cd`, `true`, `false`, `pwd`).
    if pipeline.stages.len() == 1 {
        let stage = &pipeline.stages[0];
        match stage.argv[0].as_str() {
            "true" => return PipelineOutcome::Exit(0),
            "false" => return PipelineOutcome::Exit(1),
            "pwd" if stage.argv.len() == 1 && !stage.stdout_null => {
                let mut line = cwd.to_string_lossy().into_owned();
                line.push('\n');
                *started_any = true;
                if budget.emit(writer, job_id, line.as_bytes()).is_err() {
                    return PipelineOutcome::IoBroken;
                }
                return PipelineOutcome::Exit(0);
            }
            "cd" => {
                let target = Path::new(&stage.argv[1]);
                let next = if target.is_absolute() {
                    target.to_path_buf()
                } else {
                    cwd.join(target)
                };
                if next.is_dir() {
                    if let Ok(canon) = std::fs::canonicalize(&next) {
                        *cwd = canon;
                    } else {
                        *cwd = next;
                    }
                    return PipelineOutcome::Exit(0);
                } else {
                    // Only request shell fallback if no earlier stage has started side effects.
                    if !*started_any {
                        return PipelineOutcome::Fallback;
                    }
                    let msg = format!("cd: {}: No such file or directory\n", stage.argv[1]);
                    let _ = budget.emit(writer, job_id, msg.as_bytes());
                    return PipelineOutcome::Exit(1);
                }
            }
            _ => {}
        }
    }

    // Pre-resolve every stage executable and build stage env before spawning anything so
    // missing binaries fail closed to fallback cleanly when no prior command has run.
    let mut resolved_stages: Vec<(ResolvedProgram, EnvMap, &SimpleCommand)> =
        Vec::with_capacity(pipeline.stages.len());
    for stage in &pipeline.stages {
        let mut stage_env = base_env.clone();
        for (k, v) in &stage.env_assigns {
            stage_env.set(k, v);
        }
        let Some(prog) = resolve_program(&stage.argv[0], cwd, &stage_env) else {
            if !*started_any {
                return PipelineOutcome::Fallback;
            }
            let msg = format!("{}: command not found\n", stage.argv[0]);
            let _ = budget.emit(writer, job_id, msg.as_bytes());
            return PipelineOutcome::Exit(127);
        };
        resolved_stages.push((prog, stage_env, stage));
    }

    // Create final merged output pipe for the pipeline.
    let (mut out_reader, out_writer) = match os_pipe::pipe() {
        Ok(p) => p,
        Err(_) => {
            return if !*started_any {
                PipelineOutcome::Fallback
            } else {
                PipelineOutcome::Exit(1)
            };
        }
    };

    let stage_count = resolved_stages.len();
    let mut children: Vec<(ManagedChild, TreeKiller)> = Vec::with_capacity(stage_count);
    let mut prev_stdout: Option<os_pipe::PipeReader> = None;

    for (idx, (prog, stage_env, stage)) in resolved_stages.into_iter().enumerate() {
        let is_last = idx + 1 == stage_count;
        let stdin_stdio = match prev_stdout.take() {
            Some(r) => Stdio::from(r),
            None => Stdio::null(),
        };

        let (stdout_stdio, next_reader) = if is_last {
            if stage.stdout_null {
                (Stdio::null(), None)
            } else {
                let Ok(w) = out_writer.try_clone() else {
                    ctrl.kill_all();
                    return if !*started_any {
                        PipelineOutcome::Fallback
                    } else {
                        PipelineOutcome::Exit(1)
                    };
                };
                (Stdio::from(w), None)
            }
        } else {
            let Ok((r, w)) = os_pipe::pipe() else {
                ctrl.kill_all();
                return if !*started_any {
                    PipelineOutcome::Fallback
                } else {
                    PipelineOutcome::Exit(1)
                };
            };
            (Stdio::from(w), Some(r))
        };

        let stderr_stdio = if stage.stderr_null {
            Stdio::null()
        } else {
            let Ok(w) = out_writer.try_clone() else {
                ctrl.kill_all();
                return if !*started_any {
                    PipelineOutcome::Fallback
                } else {
                    PipelineOutcome::Exit(1)
                };
            };
            Stdio::from(w)
        };

        match spawn_managed(
            &prog,
            &stage.argv[1..],
            cwd,
            &stage_env,
            stdin_stdio,
            stdout_stdio,
            stderr_stdio,
        ) {
            Ok((child, killer)) => {
                *started_any = true;
                let pid = child.pid();
                if !ctrl.add_killer(killer.clone()) {
                    // Cancelled/timed out while spawning.
                    let mut c = child;
                    let _ = c.wait();
                    c.clear_killer_job(&killer);
                    for (mut prev, pk) in children {
                        pk.kill_tree();
                        let _ = prev.wait();
                        prev.clear_killer_job(&pk);
                    }
                    return PipelineOutcome::Exit(1);
                }
                if is_last {
                    if writer.send_pid(job_id, pid).is_err() {
                        ctrl.cancel();
                        let mut c = child;
                        let _ = c.wait();
                        c.clear_killer_job(&killer);
                        for (mut prev, pk) in children {
                            pk.kill_tree();
                            let _ = prev.wait();
                            prev.clear_killer_job(&pk);
                        }
                        return PipelineOutcome::IoBroken;
                    }
                }
                children.push((child, killer));
                prev_stdout = next_reader;
            }
            Err(_) => {
                for (mut prev, pk) in children {
                    pk.kill_tree();
                    let _ = prev.wait();
                    prev.clear_killer_job(&pk);
                }
                return if !*started_any && idx == 0 {
                    PipelineOutcome::Fallback
                } else {
                    PipelineOutcome::Exit(127)
                };
            }
        }
    }

    // Drop parent's copy of out_writer so out_reader hits EOF as soon as all children close stdio.
    drop(out_writer);

    // Stream merged output chunks until EOF.
    let mut buf = [0u8; PFX2_STREAM_CHUNK_BYTES];
    loop {
        match out_reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if budget.emit(writer, job_id, &buf[..n]).is_err() {
                    ctrl.cancel();
                    break;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }

    let mut last_exit = 1;
    for (idx, (mut child, killer)) in children.into_iter().enumerate() {
        let code = match child.wait() {
            Ok(status) => decode_exit_status(status),
            Err(_) => 1,
        };
        child.clear_killer_job(&killer);
        if idx + 1 == stage_count {
            last_exit = code;
        }
    }
    ctrl.clear_killers();

    PipelineOutcome::Exit(last_exit)
}

fn run_job(
    req: ExecRequest,
    ctrl: Arc<JobControl>,
    writer: Arc<FrameWriter>,
    active_jobs: Arc<Mutex<HashMap<u32, Arc<JobControl>>>>,
) {
    let job_id = req.job_id;

    // Validate cwd exists before spawning anything.
    let mut cwd = PathBuf::from(&req.cwd);
    if !cwd.is_dir() {
        let _ = writer.send_exit(job_id, -1, OUTCOME_SPAWN_FALLBACK, 0);
        active_jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&job_id);
        return;
    }

    // Build effective environment map for this job.
    let mut env = EnvMap::from_current_process();
    for key in &req.env_unset {
        env.unset(key);
    }
    for (k, v) in &req.env_set {
        env.set(k, v);
    }

    // Build execution plan (either direct single argv or parsed shell-subset chain).
    let plan = if (req.flags & FLAG_SHELL_SUBSET) != 0 {
        match parse_shell_plan(&req.argv[0]) {
            Some(p) => p,
            None => {
                let _ = writer.send_exit(job_id, -1, OUTCOME_SPAWN_FALLBACK, 0);
                active_jobs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&job_id);
                return;
            }
        }
    } else {
        ShellPlan {
            first: Pipeline {
                stages: vec![SimpleCommand {
                    env_assigns: Vec::new(),
                    argv: req.argv,
                    stdout_null: false,
                    stderr_null: false,
                }],
            },
            rest: Vec::new(),
        }
    };

    // Optional deadline watcher thread (wakes immediately on completion via Condvar).
    let timer_handle = if req.timeout_ms > 0 {
        let ctrl_t = Arc::clone(&ctrl);
        let deadline = Instant::now() + Duration::from_millis(req.timeout_ms as u64);
        thread::Builder::new()
            .stack_size(64 * 1024)
            .spawn(move || {
                let (lock, cv) = &ctrl_t.done_pair;
                let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
                while !*done {
                    let now = Instant::now();
                    if now >= deadline {
                        drop(done);
                        ctrl_t.timeout();
                        return;
                    }
                    let (g, wait_res) = cv
                        .wait_timeout(done, deadline - now)
                        .unwrap_or_else(|e| e.into_inner());
                    done = g;
                    if wait_res.timed_out() && !*done {
                        drop(done);
                        ctrl_t.timeout();
                        return;
                    }
                }
            })
            .ok()
    } else {
        None
    };

    let mut budget = OutputBudget::new(req.max_output_bytes);
    let mut started_any = false;
    let mut final_exit = 0i32;
    let mut fallback = false;
    let mut io_broken = false;

    match execute_pipeline(
        &plan.first,
        &mut cwd,
        &env,
        &ctrl,
        &writer,
        job_id,
        &mut budget,
        &mut started_any,
    ) {
        PipelineOutcome::Exit(code) => final_exit = code,
        PipelineOutcome::Fallback => fallback = true,
        PipelineOutcome::IoBroken => io_broken = true,
    }

    if !fallback && !io_broken && !ctrl.is_stopped() {
        for (op, pipeline) in &plan.rest {
            let should_run = match op {
                ChainOp::And => final_exit == 0,
                ChainOp::Or => final_exit != 0,
                ChainOp::Semi => true,
            };
            if !should_run {
                continue;
            }
            match execute_pipeline(
                pipeline,
                &mut cwd,
                &env,
                &ctrl,
                &writer,
                job_id,
                &mut budget,
                &mut started_any,
            ) {
                PipelineOutcome::Exit(code) => final_exit = code,
                PipelineOutcome::Fallback => {
                    fallback = true;
                    break;
                }
                PipelineOutcome::IoBroken => {
                    io_broken = true;
                    break;
                }
            }
            if ctrl.is_stopped() {
                break;
            }
        }
    }

    ctrl.mark_done();
    if let Some(h) = timer_handle {
        let _ = h.join();
    }

    active_jobs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&job_id);

    if !io_broken {
        let (code, outcome) = if fallback {
            (-1, OUTCOME_SPAWN_FALLBACK)
        } else if ctrl.cancelled.load(Ordering::SeqCst) {
            (final_exit, OUTCOME_CANCELLED)
        } else if ctrl.timed_out.load(Ordering::SeqCst) {
            (final_exit, OUTCOME_TIMED_OUT)
        } else {
            (final_exit, OUTCOME_NORMAL)
        };
        let _ = writer.send_exit(job_id, code, outcome, budget.dropped_bytes);
    }
}

pub fn run() -> i32 {
    #[cfg(unix)]
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        let _ = std::env::set_current_dir("/");
    }

    let writer = Arc::new(FrameWriter::new());
    if writer.write_magic().is_err() {
        return 1;
    }

    let active_jobs: Arc<Mutex<HashMap<u32, Arc<JobControl>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let mut stdin = io::stdin().lock();

    let exit_code = loop {
        let mut tag = [0u8; 1];
        match stdin.read_exact(&mut tag) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break 0,
            Err(_) => break 1,
        }

        match tag[0] {
            MSG_CANCEL => {
                let mut id_buf = [0u8; 4];
                if stdin.read_exact(&mut id_buf).is_err() {
                    break 1;
                }
                let job_id = u32::from_le_bytes(id_buf);
                let ctrl = active_jobs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&job_id)
                    .cloned();
                if let Some(c) = ctrl {
                    c.cancel();
                }
            }
            MSG_EXEC => {
                let mut len_buf = [0u8; 4];
                if stdin.read_exact(&mut len_buf).is_err() {
                    break 1;
                }
                let payload_len = u32::from_le_bytes(len_buf) as usize;
                if payload_len > PFX2_MAX_PAYLOAD_BYTES || payload_len < 16 {
                    break 1;
                }
                let mut payload = vec![0u8; payload_len];
                if stdin.read_exact(&mut payload).is_err() {
                    break 1;
                }
                let Some(req) = parse_exec_request(&payload) else {
                    // Best-effort fallback exit if job_id is readable.
                    if payload.len() >= 4 {
                        let jid = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]);
                        let _ = writer.send_exit(jid, -1, OUTCOME_SPAWN_FALLBACK, 0);
                    }
                    continue;
                };
                let ctrl = Arc::new(JobControl::new());
                active_jobs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(req.job_id, Arc::clone(&ctrl));

                let writer_c = Arc::clone(&writer);
                let jobs_c = Arc::clone(&active_jobs);
                let spawn_res = thread::Builder::new()
                    .stack_size(128 * 1024)
                    .spawn(move || run_job(req, ctrl, writer_c, jobs_c));
                if spawn_res.is_err() {
                    // Thread spawn failed; signal fallback cleanly.
                    if payload.len() >= 4 {
                        let jid = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]);
                        active_jobs
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&jid);
                        let _ = writer.send_exit(jid, -1, OUTCOME_SPAWN_FALLBACK, 0);
                    }
                }
            }
            _ => break 1,
        }
    };

    // Parent closed stdin or protocol error: tear down all active process trees immediately.
    let remaining: Vec<Arc<JobControl>> = {
        let guard = active_jobs.lock().unwrap_or_else(|e| e.into_inner());
        guard.values().cloned().collect()
    };
    for ctrl in remaining {
        ctrl.cancel();
    }

    exit_code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_quotes_pipelines_and_chains() {
        let plan = parse_shell_plan(r#"cd sub && FOO=bar rg "hello world" src | head -n 5 2>&1"#)
            .expect("should parse fast shell subset");
        assert_eq!(plan.first.stages.len(), 1);
        assert_eq!(plan.first.stages[0].argv, vec!["cd", "sub"]);
        assert_eq!(plan.rest.len(), 1);
        assert_eq!(plan.rest[0].0, ChainOp::And);
        assert_eq!(plan.rest[0].1.stages.len(), 2);
        assert_eq!(
            plan.rest[0].1.stages[0].env_assigns,
            vec![("FOO".to_string(), "bar".to_string())]
        );
        assert_eq!(
            plan.rest[0].1.stages[0].argv,
            vec!["rg", "hello world", "src"]
        );
        assert_eq!(plan.rest[0].1.stages[1].argv, vec!["head", "-n", "5"]);
    }

    #[test]
    fn rejects_globs_expansions_and_redirects() {
        for bad in [
            "ls *.ts",
            "git status $(whoami)",
            "echo $HOME",
            "git status > out.txt",
            "cat < in.txt",
            "git log # comment",
            "echo \"hello $USER\"",
            "for x in 1 2; do true; done",
            "cd -",
        ] {
            assert!(parse_shell_plan(bad).is_none(), "should reject: {bad}");
        }
    }
}
