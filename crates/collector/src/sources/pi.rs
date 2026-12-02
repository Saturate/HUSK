use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::Deserialize;

use super::{FileSource, LineHint, files_with_ext, subdirs};

/// pi coding agent sessions: `~/.pi/agent/sessions/--<cwd>--/<ts>_<uuid>.jsonl`.
pub struct Pi {
    root: PathBuf,
}

impl Pi {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }
}

#[derive(Deserialize)]
struct Line {
    #[serde(rename = "type")]
    kind: Option<String>,
    cwd: Option<String>,
}

impl FileSource for Pi {
    fn name(&self) -> &'static str {
        "pi"
    }

    fn root(&self) -> &Path {
        &self.root
    }

    fn discover(&self) -> Result<Vec<PathBuf>> {
        let mut files = Vec::new();
        for dir in subdirs(&self.root.join("sessions"))? {
            files.extend(files_with_ext(&dir, "jsonl")?);
        }
        Ok(files)
    }

    /// Only the opening `session` line names the working directory; the
    /// collector carries it over to the rest of the file.
    fn hint(&self, line: &str) -> LineHint {
        match serde_json::from_str::<Line>(line) {
            Ok(l) if l.kind.as_deref() == Some("session") => LineHint {
                cwd: l.cwd,
                ..LineHint::default()
            },
            _ => LineHint::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn discovers_session_files_per_project_dir() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("sessions/--Users-me-code-app--");
        fs::create_dir_all(&p).unwrap();
        fs::write(p.join("2026-07-06T09-23-55-929Z_abc.jsonl"), "").unwrap();
        fs::write(dir.path().join("settings.json"), "{}").unwrap();
        let src = Pi::new(dir.path().to_path_buf());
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
            ["sessions/--Users-me-code-app--/2026-07-06T09-23-55-929Z_abc.jsonl"]
        );
    }

    #[test]
    fn cwd_comes_from_the_session_line_only() {
        let src = Pi::new(PathBuf::new());
        assert_eq!(
            src.hint(r#"{"type":"session","id":"x","cwd":"/w"}"#)
                .cwd
                .as_deref(),
            Some("/w")
        );
        assert_eq!(
            src.hint(r#"{"type":"message","cwd":"/nope"}"#),
            LineHint::default()
        );
    }
}
