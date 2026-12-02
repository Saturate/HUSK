use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::Deserialize;

use super::{FileSource, LineHint, files_with_ext, subdirs};

/// Codex CLI rollouts: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, and
/// `~/.codex/archived_sessions/*.jsonl` once archived.
pub struct Codex {
    root: PathBuf,
}

impl Codex {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }
}

#[derive(Deserialize)]
struct Line {
    #[serde(rename = "type")]
    kind: Option<String>,
    payload: Option<Payload>,
}

#[derive(Deserialize)]
struct Payload {
    cwd: Option<String>,
    git: Option<Git>,
}

#[derive(Deserialize)]
struct Git {
    branch: Option<String>,
    repository_url: Option<String>,
}

fn is_rollout(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with("rollout-"))
}

impl FileSource for Codex {
    fn name(&self) -> &'static str {
        "codex"
    }

    fn root(&self) -> &Path {
        &self.root
    }

    fn discover(&self) -> Result<Vec<PathBuf>> {
        let mut files = Vec::new();
        for year in subdirs(&self.root.join("sessions"))? {
            for month in subdirs(&year)? {
                for day in subdirs(&month)? {
                    files.extend(
                        files_with_ext(&day, "jsonl")?
                            .into_iter()
                            .filter(|p| is_rollout(p)),
                    );
                }
            }
        }
        files.extend(
            files_with_ext(&self.root.join("archived_sessions"), "jsonl")?
                .into_iter()
                .filter(|p| is_rollout(p)),
        );
        Ok(files)
    }

    /// Only session_meta and turn_context lines say where the session runs;
    /// the collector carries that over to the lines after them.
    fn hint(&self, line: &str) -> LineHint {
        let Ok(parsed) = serde_json::from_str::<Line>(line) else {
            return LineHint::default();
        };
        if !matches!(
            parsed.kind.as_deref(),
            Some("session_meta" | "turn_context")
        ) {
            return LineHint::default();
        }
        let Some(payload) = parsed.payload else {
            return LineHint::default();
        };
        let git = payload.git;
        LineHint {
            cwd: payload.cwd,
            git_branch: git.as_ref().and_then(|g| g.branch.clone()),
            git_remote: git.and_then(|g| g.repository_url),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn discovers_dated_and_archived_rollouts() {
        let dir = tempfile::tempdir().unwrap();
        let day = dir.path().join("sessions/2026/12/01");
        fs::create_dir_all(&day).unwrap();
        fs::create_dir_all(dir.path().join("archived_sessions")).unwrap();
        fs::write(day.join("rollout-2026-12-01T19-33-12-abc.jsonl"), "").unwrap();
        fs::write(day.join("history.jsonl"), "").unwrap();
        fs::write(dir.path().join("archived_sessions/rollout-old.jsonl"), "").unwrap();
        fs::write(dir.path().join("history.jsonl"), "").unwrap();

        let src = Codex::new(dir.path().to_path_buf());
        let rel: Vec<_> = src
            .discover()
            .unwrap()
            .iter()
            .map(|f| {
                f.strip_prefix(dir.path())
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(
            rel,
            [
                "sessions/2026/12/01/rollout-2026-12-01T19-33-12-abc.jsonl",
                "archived_sessions/rollout-old.jsonl"
            ]
        );
    }

    #[test]
    fn hints_come_from_session_meta_and_turn_context() {
        let src = Codex::new(PathBuf::new());
        let meta = src.hint(
            r#"{"type":"session_meta","payload":{"cwd":"/w","git":{"branch":"main","repository_url":"https://github.com/me/app.git"}}}"#,
        );
        assert_eq!(meta.cwd.as_deref(), Some("/w"));
        assert_eq!(meta.git_branch.as_deref(), Some("main"));
        assert_eq!(
            meta.git_remote.as_deref(),
            Some("https://github.com/me/app.git")
        );
        let ctx = src.hint(r#"{"type":"turn_context","payload":{"cwd":"/w2","model":"m"}}"#);
        assert_eq!(ctx.cwd.as_deref(), Some("/w2"));
        assert_eq!(
            src.hint(r#"{"type":"response_item","payload":{"cwd":"/nope"}}"#),
            LineHint::default()
        );
    }
}
