//! Per-window terminal/multiplexer environment allowlist for Binary v2 ATTACH frames.
//!
//! Must stay identical to `WINDOW_ENV_NAMES` and `collectWindowIdentity()` in
//! `src/cli/host/window-scope.ts`.

pub const WINDOW_IDENTITY_VERSION: u8 = 1;
const WINDOW_ENV_NAME_MAX: usize = 128;
const WINDOW_ENV_MIN_PATTERN: usize = 2;
const WINDOW_ENV_MAX_NAMES: usize = 128;
const WINDOW_ENV_MAX_VALUES: usize = 256;
const WINDOW_ENV_MAX_VALUE_UNITS: usize = 4096;
const WINDOW_ENV_SPEC_CAP: usize = WINDOW_ENV_MAX_NAMES * (WINDOW_ENV_NAME_MAX + 2);

pub const WINDOW_ENV_NAMES: &[&str] = &[
    "TERM",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "COLORTERM",
    "TERM_SESSION_ID",
    "ITERM_SESSION_ID",
    "WINDOWID",
    "WT_SESSION",
    "TMUX",
    "TMUX_PANE",
    "STY",
    "WINDOW",
    "ZELLIJ",
    "ZELLIJ_SESSION_NAME",
    "ZELLIJ_PANE_ID",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    "KITTY_WINDOW_ID",
    "KITTY_LISTEN_ON",
    "SSH_CONNECTION",
    "SSH_CLIENT",
    "SSH_TTY",
];

const WINDOW_ENV_RESERVED: &[&str] = &["PI_FABRIC_", "PI_CODING_AGENT"];

fn name_valid(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > WINDOW_ENV_NAME_MAX {
        return false;
    }
    for (i, &c) in bytes.iter().enumerate() {
        let ok = c.is_ascii_alphabetic() || c == b'_' || (i > 0 && c.is_ascii_digit());
        if !ok {
            return false;
        }
    }
    true
}

fn name_reserved(name: &str) -> bool {
    if name.eq_ignore_ascii_case("__proto__") {
        return true;
    }
    WINDOW_ENV_RESERVED
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

fn pattern_allowed(prefix: &str) -> bool {
    if prefix.len() < WINDOW_ENV_MIN_PATTERN || !name_valid(prefix) || name_reserved(prefix) {
        return false;
    }
    !WINDOW_ENV_RESERVED
        .iter()
        .any(|reserved| reserved.starts_with(prefix))
}

fn is_sep(b: u8) -> bool {
    matches!(b, b',' | b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
}

fn parse_window_env_spec() -> Vec<String> {
    let raw = match std::env::var("PI_FABRIC_WINDOW_ENV") {
        Ok(v) if !v.is_empty() => v,
        _ => return Vec::new(),
    };
    let raw_bytes = raw.as_bytes();
    let mut slice_len = raw_bytes.len();
    let mut truncated = false;
    if slice_len >= WINDOW_ENV_SPEC_CAP {
        slice_len = WINDOW_ENV_SPEC_CAP - 1;
        truncated = true;
    }
    let mut slice = &raw_bytes[..slice_len];
    if truncated {
        while let Some(&last) = slice.last() {
            if is_sep(last) {
                break;
            }
            slice = &slice[..slice.len() - 1];
        }
    }

    let max_listed = WINDOW_ENV_MAX_NAMES.saturating_sub(WINDOW_ENV_NAMES.len());
    let mut out = Vec::new();
    let mut i = 0;
    while i < slice.len() && out.len() < max_listed {
        while i < slice.len() && is_sep(slice[i]) {
            i += 1;
        }
        let start = i;
        while i < slice.len() && !is_sep(slice[i]) {
            i += 1;
        }
        if i == start {
            break;
        }
        if let Ok(token) = std::str::from_utf8(&slice[start..i]) {
            let accepted = if let Some(prefix) = token.strip_suffix('*') {
                pattern_allowed(prefix)
            } else {
                name_valid(token) && !name_reserved(token)
            };
            if accepted {
                out.push(token.to_string());
            }
        }
    }
    out
}

fn is_builtin(name: &str) -> bool {
    WINDOW_ENV_NAMES.contains(&name)
}

fn is_extra(name: &str, listed: &[String]) -> bool {
    for entry in listed {
        if let Some(prefix) = entry.strip_suffix('*') {
            if name.starts_with(prefix) {
                return true;
            }
        } else if entry == name {
            return true;
        }
    }
    false
}

/// Strip C0 controls, DEL, and UTF-8 C1 controls (0xC2 0x80..=0x9F), rejecting
/// values exceeding 4096 UTF-16 code units.
pub fn sanitize_value(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(bytes.len().min(256));
    let mut units = 0usize;
    let mut expected_cont = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let c = bytes[i];
        if c < 0x20 || c == 0x7f {
            i += 1;
            continue;
        }
        if c == 0xc2 {
            let mut j = i + 1;
            while j < bytes.len() && (bytes[j] < 0x20 || bytes[j] == 0x7f) {
                j += 1;
            }
            if j < bytes.len() && (0x80..=0x9f).contains(&bytes[j]) {
                i = j + 1;
                expected_cont = 0;
                continue;
            }
        }
        if (c & 0xc0) == 0x80 {
            if expected_cont > 0 {
                expected_cont -= 1;
            } else {
                units += 1;
            }
        } else {
            units += 1;
            if c >= 0xf0 {
                units += 1;
                expected_cont = 3;
            } else if c >= 0xe0 {
                expected_cont = 2;
            } else if c >= 0xc0 {
                expected_cont = 1;
            } else {
                expected_cont = 0;
            }
        }
        if units > WINDOW_ENV_MAX_VALUE_UNITS {
            return None;
        }
        out.push(c);
        i += 1;
    }

    Some(out)
}

fn append_u16_str(buf: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    let len = bytes.len().min(u16::MAX as usize);
    buf.extend_from_slice(&(len as u16).to_be_bytes());
    buf.extend_from_slice(&bytes[..len]);
}

/// Append the optional Binary v2 window-identity section to `buf`, keeping the
/// total frame within `max_cap`.
pub fn append_window_identity(buf: &mut Vec<u8>, max_cap: usize) {
    let start = buf.len();
    let listed = parse_window_env_spec();
    buf.push(WINDOW_IDENTITY_VERSION);
    buf.extend_from_slice(&(listed.len().min(u16::MAX as usize) as u16).to_be_bytes());
    for entry in &listed {
        append_u16_str(buf, entry);
    }
    buf.extend_from_slice(&0u16.to_be_bytes()); // argv: built by the host
    let env_count_pos = buf.len();
    buf.extend_from_slice(&0u16.to_be_bytes());
    if buf.len() > max_cap {
        buf.truncate(start);
        return;
    }

    // Collect environment as (name, raw UTF-8 bytes) pairs.
    let mut env_pairs: Vec<(String, Vec<u8>)> = Vec::new();
    for (k, v) in std::env::vars_os() {
        let Some(k_str) = k.to_str() else { continue };
        #[cfg(unix)]
        let v_bytes = {
            use std::os::unix::ffi::OsStrExt;
            v.as_bytes().to_vec()
        };
        #[cfg(not(unix))]
        let v_bytes = v.to_string_lossy().into_owned().into_bytes();
        env_pairs.push((k_str.to_string(), v_bytes));
    }

    let mut env_count: u16 = 0;
    for pass in 0..2 {
        for (name, raw_val) in &env_pairs {
            if env_count as usize >= WINDOW_ENV_MAX_VALUES {
                break;
            }
            if !name_valid(name) || name_reserved(name) {
                continue;
            }
            let builtin = is_builtin(name);
            if pass == 0 && !builtin {
                continue;
            }
            if pass == 1 && (builtin || !is_extra(name, &listed)) {
                continue;
            }
            let Some(clean) = sanitize_value(raw_val) else {
                continue;
            };
            let entry_len = 2 + name.len() + 4 + clean.len();
            if buf.len() + entry_len > max_cap {
                continue;
            }
            buf.extend_from_slice(&(name.len() as u16).to_be_bytes());
            buf.extend_from_slice(name.as_bytes());
            buf.extend_from_slice(&(clean.len() as u32).to_be_bytes());
            buf.extend_from_slice(&clean);
            env_count += 1;
        }
    }

    buf[env_count_pos..env_count_pos + 2].copy_from_slice(&env_count.to_be_bytes());
}
