use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::Deserialize;

use super::{FileSource, LineHint};

/// Usage samples written by `husk-collector record-usage`.
pub struct ClaudeUsage {
    husk_home: PathBuf,
}

impl ClaudeUsage {
    pub fn new(husk_home: PathBuf) -> Self {
        Self { husk_home }
    }
}

#[derive(Deserialize)]
struct Line {
    usage: Usage,
}

#[derive(Deserialize)]
struct Usage {
    workspace: Option<Workspace>,
}

#[derive(Deserialize)]
struct Workspace {
    current_dir: Option<String>,
}

impl FileSource for ClaudeUsage {
    fn name(&self) -> &'static str {
        "claude-code-usage"
    }

    fn root(&self) -> &Path {
        &self.husk_home
    }

    fn discover(&self) -> Result<Vec<PathBuf>> {
        let path = self.husk_home.join(crate::usage::FILE);
        Ok(if path.is_file() { vec![path] } else { vec![] })
    }

    fn hint(&self, line: &str) -> LineHint {
        LineHint {
            cwd: serde_json::from_str::<Line>(line)
                .ok()
                .and_then(|l| l.usage.workspace)
                .and_then(|w| w.current_dir),
            ..LineHint::default()
        }
    }
}
