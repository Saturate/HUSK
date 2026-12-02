use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::Deserialize;

use super::{FileSource, LineHint, files_with_ext, subdirs};

/// Claude Code transcripts: `~/.claude/projects/<dir>/<session>.jsonl` and
/// subagent transcripts in `<dir>/<session>/subagents/*.jsonl`.
pub struct ClaudeCode {
    root: PathBuf,
}

impl ClaudeCode {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }
}

#[derive(Deserialize)]
struct Hint {
    cwd: Option<String>,
    #[serde(rename = "gitBranch")]
    git_branch: Option<String>,
}

impl FileSource for ClaudeCode {
    fn name(&self) -> &'static str {
        "claude-code"
    }

    fn root(&self) -> &Path {
        &self.root
    }

    fn discover(&self) -> Result<Vec<PathBuf>> {
        let mut files = Vec::new();
        for project in subdirs(&self.root.join("projects"))? {
            files.extend(files_with_ext(&project, "jsonl")?);
            for session in subdirs(&project)? {
                files.extend(files_with_ext(&session.join("subagents"), "jsonl")?);
            }
        }
        Ok(files)
    }

    fn hint(&self, line: &str) -> LineHint {
        match serde_json::from_str::<Hint>(line) {
            Ok(h) => LineHint {
                cwd: h.cwd,
                git_branch: h.git_branch.filter(|b| !b.is_empty() && b != "HEAD"),
                git_remote: None,
            },
            Err(_) => LineHint::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn discovers_sessions_and_subagents_only() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("projects/-Users-me-code-app");
        fs::create_dir_all(p.join("s1/subagents")).unwrap();
        fs::create_dir_all(p.join("s1/tool-results")).unwrap();
        fs::write(p.join("s1.jsonl"), "").unwrap();
        fs::write(p.join("s1/subagents/agent-a.jsonl"), "").unwrap();
        fs::write(p.join("s1/tool-results/x.txt"), "").unwrap();
        fs::write(p.join("notes.md"), "").unwrap();

        let src = ClaudeCode::new(dir.path().to_path_buf());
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
                "projects/-Users-me-code-app/s1.jsonl",
                "projects/-Users-me-code-app/s1/subagents/agent-a.jsonl"
            ]
        );
    }

    #[test]
    fn hint_reads_cwd_and_branch() {
        let src = ClaudeCode::new(PathBuf::new());
        let h = src.hint(r#"{"type":"user","cwd":"/a","gitBranch":"main","message":{}}"#);
        assert_eq!(h.cwd.as_deref(), Some("/a"));
        assert_eq!(h.git_branch.as_deref(), Some("main"));
        assert_eq!(src.hint("not json"), LineHint::default());
        assert_eq!(src.hint(r#"{"gitBranch":"HEAD"}"#).git_branch, None);
    }
}
