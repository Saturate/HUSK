//! Whole files uploaded as blobs instead of streamed line by line: they are
//! binary, rewritten in place, or only meaningful as a whole.

use std::path::{Path, PathBuf};

use super::Discovered;

pub struct BlobFile {
    pub source: &'static str,
    pub path: PathBuf,
    /// Path relative to the tool's home, as recorded on the server.
    pub rel: String,
}

const UUID_LEN: usize = 36;

impl BlobFile {
    /// The session this file belongs to, when its path names one.
    pub fn session(&self) -> Option<&str> {
        let mut parts = self.rel.split('/');
        match self.source {
            "claude-code-tool-results" => parts.nth(2),
            "claude-code-file-history" | "claude-code-tasks" => parts.nth(1),
            "claude-code-todos" => parts.nth(1)?.get(..UUID_LEN),
            _ => None,
        }
    }
}

/// Claude Code side files next to the transcripts, and the folders that
/// couldn't be read.
pub fn claude_code(root: &Path) -> (Vec<BlobFile>, Vec<(PathBuf, anyhow::Error)>) {
    let mut out = Vec::new();
    let mut found = Discovered::default();
    for project in found.subdirs(&root.join("projects")) {
        for session in found.subdirs(&project) {
            walk(
                root,
                &session.join("tool-results"),
                "claude-code-tool-results",
                &mut out,
                &mut found.unreadable,
            );
        }
    }
    for (folder, source) in [
        ("file-history", "claude-code-file-history"),
        ("sessions", "claude-code-sessions"),
        ("todos", "claude-code-todos"),
        ("plans", "claude-code-plans"),
        ("tasks", "claude-code-tasks"),
    ] {
        walk(
            root,
            &root.join(folder),
            source,
            &mut out,
            &mut found.unreadable,
        );
    }
    (out, found.unreadable)
}

/// Every regular file under `dir`, recursively, in a stable order. Symlinks
/// are not followed, so a link can't pull in files from elsewhere.
fn walk(
    root: &Path,
    dir: &Path,
    source: &'static str,
    out: &mut Vec<BlobFile>,
    unreadable: &mut Vec<(PathBuf, anyhow::Error)>,
) {
    let listed = std::fs::read_dir(dir).and_then(Iterator::collect::<std::io::Result<Vec<_>>>);
    let mut entries = match listed {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
        Err(e) => {
            unreadable.push((dir.to_path_buf(), e.into()));
            return;
        }
    };
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            walk(root, &path, source, out, unreadable);
        } else if kind.is_file() {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            out.push(BlobFile { source, path, rel });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn finds_claude_code_side_files_by_kind() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let tool = root.join("projects/-w-app/sess-1/tool-results");
        fs::create_dir_all(&tool).unwrap();
        fs::write(tool.join("out.txt"), "x").unwrap();
        fs::write(root.join("projects/-w-app/sess-1.jsonl"), "{}").unwrap();
        fs::create_dir_all(root.join("file-history/sess-1")).unwrap();
        fs::write(root.join("file-history/sess-1/abc@v1"), "old").unwrap();
        fs::create_dir_all(root.join("sessions")).unwrap();
        fs::write(root.join("sessions/123.json"), "{}").unwrap();

        let found: Vec<_> = claude_code(root)
            .0
            .into_iter()
            .map(|b| (b.source, b.rel))
            .collect();
        assert_eq!(
            found,
            [
                (
                    "claude-code-tool-results",
                    "projects/-w-app/sess-1/tool-results/out.txt".to_string()
                ),
                (
                    "claude-code-file-history",
                    "file-history/sess-1/abc@v1".to_string()
                ),
                ("claude-code-sessions", "sessions/123.json".to_string()),
            ]
        );
    }
}
