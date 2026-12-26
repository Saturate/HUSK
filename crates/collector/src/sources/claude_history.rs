use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::{Discovered, FileSource, LineHint};

/// `~/.claude/history.jsonl`: every prompt typed in any project, including
/// sessions whose transcripts Claude Code has since cleaned up. Archived raw
/// on the server; its prompts carry no id shared with the transcript, so it
/// has no span parser.
pub struct ClaudeHistory {
    root: PathBuf,
}

impl ClaudeHistory {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }
}

#[derive(Deserialize)]
struct Hint {
    project: Option<String>,
}

impl FileSource for ClaudeHistory {
    fn name(&self) -> &'static str {
        "claude-code-history"
    }

    fn root(&self) -> &Path {
        &self.root
    }

    fn carries_cwd(&self) -> bool {
        false
    }

    fn discover(&self) -> Discovered {
        let path = self.root.join("history.jsonl");
        Discovered {
            files: if path.is_file() { vec![path] } else { vec![] },
            ..Discovered::default()
        }
    }

    /// Each line names its own project directory.
    fn hint(&self, line: &str) -> LineHint {
        LineHint {
            cwd: serde_json::from_str::<Hint>(line)
                .ok()
                .and_then(|h| h.project),
            ..LineHint::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_history_and_reads_the_project_per_line() {
        let dir = tempfile::tempdir().unwrap();
        let src = ClaudeHistory::new(dir.path().to_path_buf());
        assert!(src.discover().files.is_empty());
        std::fs::write(dir.path().join("history.jsonl"), "").unwrap();
        assert_eq!(src.discover().files, [dir.path().join("history.jsonl")]);
        assert_eq!(
            src.hint(r#"{"display":"hi","project":"/w/app"}"#)
                .cwd
                .as_deref(),
            Some("/w/app")
        );
    }
}
