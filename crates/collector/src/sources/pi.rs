use std::path::Path;

use serde::Deserialize;

use super::{Discovered, FileSource, LineHint};
use crate::locations::PiStore;

/// pi coding agent sessions: `~/.pi/agent/sessions/--<cwd>--/<ts>_<uuid>.jsonl`
/// by default, or flat in a custom session dir (see `locations::pi_store`).
pub struct Pi {
    store: PiStore,
}

impl Pi {
    pub fn new(store: PiStore) -> Self {
        Self { store }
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
        self.store.root()
    }

    fn discover(&self) -> Discovered {
        let mut found = Discovered::default();
        match &self.store {
            PiStore::Flat(dir) => found.add_files(dir, "jsonl"),
            PiStore::PerProject(root) => {
                for dir in found.subdirs(root) {
                    found.add_files(&dir, "jsonl");
                }
            }
        }
        found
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
    use std::path::PathBuf;

    #[test]
    fn discovers_session_files_per_project_dir() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("sessions/--Users-me-code-app--");
        fs::create_dir_all(&p).unwrap();
        fs::write(p.join("2026-07-06T09-23-55-929Z_abc.jsonl"), "").unwrap();
        fs::write(dir.path().join("sessions/stray.jsonl"), "").unwrap();
        let root = dir.path().join("sessions");
        let src = Pi::new(PiStore::PerProject(root.clone()));
        let rel: Vec<_> = src
            .discover()
            .files
            .iter()
            .map(|f| {
                f.strip_prefix(&root)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(
            rel,
            ["--Users-me-code-app--/2026-07-06T09-23-55-929Z_abc.jsonl"]
        );
    }

    #[test]
    fn a_flat_store_has_sessions_directly_inside() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("2026-07-06T09-23-55-929Z_abc.jsonl"), "").unwrap();
        fs::create_dir_all(dir.path().join("sub")).unwrap();
        fs::write(dir.path().join("sub/nested.jsonl"), "").unwrap();
        let src = Pi::new(PiStore::Flat(dir.path().to_path_buf()));
        let found = src.discover().files;
        assert_eq!(
            found,
            [dir.path().join("2026-07-06T09-23-55-929Z_abc.jsonl")]
        );
    }

    #[test]
    fn cwd_comes_from_the_session_line_only() {
        let src = Pi::new(PiStore::Flat(PathBuf::new()));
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
