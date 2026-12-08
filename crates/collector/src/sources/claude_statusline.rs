use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::Deserialize;

use super::{FileSource, LineHint};

/// Status line samples written by `husk-collector statusline`.
pub struct ClaudeStatusline {
    husk_home: PathBuf,
}

impl ClaudeStatusline {
    pub fn new(husk_home: PathBuf) -> Self {
        Self { husk_home }
    }
}

#[derive(Deserialize)]
struct Line {
    status: Status,
}

#[derive(Deserialize)]
struct Status {
    workspace: Option<Workspace>,
}

#[derive(Deserialize)]
struct Workspace {
    current_dir: Option<String>,
}

impl FileSource for ClaudeStatusline {
    fn name(&self) -> &'static str {
        "claude-code-statusline"
    }

    fn root(&self) -> &Path {
        &self.husk_home
    }

    fn discover(&self) -> Result<Vec<PathBuf>> {
        let path = self.husk_home.join(crate::statusline::FILE);
        Ok(if path.is_file() { vec![path] } else { vec![] })
    }

    fn hint(&self, line: &str) -> LineHint {
        LineHint {
            cwd: serde_json::from_str::<Line>(line)
                .ok()
                .and_then(|l| l.status.workspace)
                .and_then(|w| w.current_dir),
            ..LineHint::default()
        }
    }
}
