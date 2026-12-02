//! Where agent tools keep their session data, following each tool's own
//! overrides. The pi and opencode rules mirror clync's (crates/clync-sessions
//! in github.com/Saturate/clync); keep them in step until that crate is
//! shared.

use std::path::{Path, PathBuf};

/// Where pi keeps sessions. The default store has a folder per project; a
/// custom session dir is flat, with every session file directly inside it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PiStore {
    PerProject(PathBuf),
    Flat(PathBuf),
}

impl PiStore {
    pub fn root(&self) -> &Path {
        match self {
            Self::PerProject(p) | Self::Flat(p) => p,
        }
    }
}

/// pi 1.3's lookup: `PI_CODING_AGENT_SESSION_DIR`, then `sessionDir` in the
/// agent dir's settings.json, else `<agent dir>/sessions`. The agent dir is
/// `PI_CODING_AGENT_DIR` or `~/.pi/agent`. pi's `--session-dir` flag and
/// project-level `.pi/settings.json` only apply per invocation, so they're
/// not followed.
pub fn pi_store(home: &Path, agent_env: Option<&str>, session_env: Option<&str>) -> PiStore {
    let agent_dir = agent_env.map_or_else(|| home.join(".pi").join("agent"), |p| pi_path(home, p));
    if let Some(dir) = session_env {
        return PiStore::Flat(pi_path(home, dir));
    }
    let configured = std::fs::read_to_string(agent_dir.join("settings.json"))
        .ok()
        .and_then(|text| {
            serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}')).ok()
        })
        .and_then(|v| v.get("sessionDir")?.as_str().map(str::to_string))
        .filter(|dir| !dir.is_empty());
    match configured {
        Some(dir) => PiStore::Flat(pi_path(home, &dir)),
        None => PiStore::PerProject(agent_dir.join("sessions")),
    }
}

/// pi's `normalizePath`: `~` expands to home and `file://` URLs become paths.
fn pi_path(home: &Path, p: &str) -> PathBuf {
    if let Some(rest) = p.strip_prefix("file://") {
        let rest = rest.strip_prefix("localhost").unwrap_or(rest);
        return PathBuf::from(percent_decode(rest));
    }
    if p == "~" {
        return home.to_path_buf();
    }
    match p.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => PathBuf::from(p),
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(hex) = s.get(i + 1..i + 3)
            && let Ok(b) = u8::from_str_radix(hex, 16)
        {
            out.push(b);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

/// opencode's database: `$XDG_DATA_HOME/opencode/opencode.db`, with
/// `~/.local/share` as the XDG default (also on macOS).
pub fn opencode_db(home: &Path, xdg_data_home: Option<&str>) -> PathBuf {
    let data = match xdg_data_home {
        Some(x) if !x.is_empty() => PathBuf::from(x),
        _ => home.join(".local").join("share"),
    };
    data.join("opencode").join("opencode.db")
}

/// Codex CLI's home: `CODEX_HOME`, else `~/.codex`.
pub fn codex_home(home: &Path, codex_home_env: Option<&str>) -> PathBuf {
    match codex_home_env {
        Some(p) if !p.is_empty() => PathBuf::from(p),
        _ => home.join(".codex"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pi_defaults_to_per_project_folders() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(
            pi_store(home.path(), None, None),
            PiStore::PerProject(home.path().join(".pi/agent/sessions"))
        );
    }

    #[test]
    fn pi_session_env_wins_and_is_flat() {
        let home = Path::new("/Users/me");
        assert_eq!(
            pi_store(home, Some("/elsewhere"), Some("~/pi-sessions")),
            PiStore::Flat(PathBuf::from("/Users/me/pi-sessions"))
        );
    }

    #[test]
    fn pi_settings_session_dir_is_followed() {
        let home = tempfile::tempdir().unwrap();
        let agent = home.path().join("agent");
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::write(
            agent.join("settings.json"),
            "\u{feff}{\"sessionDir\":\"file:///tmp/pi%20sessions\"}",
        )
        .unwrap();
        assert_eq!(
            pi_store(home.path(), Some(agent.to_str().unwrap()), None),
            PiStore::Flat(PathBuf::from("/tmp/pi sessions"))
        );
    }

    #[test]
    fn opencode_follows_xdg_data_home() {
        let home = Path::new("/Users/me");
        assert_eq!(
            opencode_db(home, None),
            PathBuf::from("/Users/me/.local/share/opencode/opencode.db")
        );
        assert_eq!(
            opencode_db(home, Some("/data")),
            PathBuf::from("/data/opencode/opencode.db")
        );
        assert_eq!(
            opencode_db(home, Some("")),
            PathBuf::from("/Users/me/.local/share/opencode/opencode.db")
        );
    }

    #[test]
    fn codex_home_override() {
        let home = Path::new("/Users/me");
        assert_eq!(codex_home(home, None), PathBuf::from("/Users/me/.codex"));
        assert_eq!(codex_home(home, Some("/c")), PathBuf::from("/c"));
    }
}
