//! Whole files uploaded as blobs instead of streamed line by line: they are
//! binary, rewritten in place, or only meaningful as a whole.

use std::path::{Path, PathBuf};

use anyhow::Result;

use super::subdirs;

pub struct BlobFile {
    pub source: &'static str,
    pub path: PathBuf,
    /// Path relative to the tool's home, as recorded on the server.
    pub rel: String,
}

/// Claude Code side files next to the transcripts.
pub fn claude_code(root: &Path) -> Result<Vec<BlobFile>> {
    let mut out = Vec::new();
    for project in subdirs(&root.join("projects"))? {
        for session in subdirs(&project)? {
            walk(
                root,
                &session.join("tool-results"),
                "claude-code-tool-results",
                &mut out,
            )?;
        }
    }
    walk(
        root,
        &root.join("file-history"),
        "claude-code-file-history",
        &mut out,
    )?;
    walk(
        root,
        &root.join("sessions"),
        "claude-code-sessions",
        &mut out,
    )?;
    walk(root, &root.join("todos"), "claude-code-todos", &mut out)?;
    walk(root, &root.join("plans"), "claude-code-plans", &mut out)?;
    walk(root, &root.join("tasks"), "claude-code-tasks", &mut out)?;
    Ok(out)
}

/// Every regular file under `dir`, recursively, in a stable order. Symlinks
/// are not followed, so a link can't pull in files from elsewhere.
fn walk(root: &Path, dir: &Path, source: &'static str, out: &mut Vec<BlobFile>) -> Result<()> {
    let mut entries: Vec<_> = match std::fs::read_dir(dir) {
        Ok(e) => e.collect::<std::io::Result<_>>()?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let kind = entry.file_type()?;
        let path = entry.path();
        if kind.is_dir() {
            walk(root, &path, source, out)?;
        } else if kind.is_file() {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            out.push(BlobFile { source, path, rel });
        }
    }
    Ok(())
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
            .unwrap()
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
