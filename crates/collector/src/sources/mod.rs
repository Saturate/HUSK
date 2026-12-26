use std::path::{Path, PathBuf};

use anyhow::Result;

pub mod blobs;
pub mod claude_code;
pub mod claude_history;
pub mod claude_usage;
pub mod codex;
pub mod opencode;
pub mod pi;

/// What a source can tell about a line without the server's parser.
#[derive(Debug, Default, PartialEq)]
pub struct LineHint {
    pub cwd: Option<String>,
    pub git_branch: Option<String>,
    /// Remote URL when the log records it, so git needn't be asked.
    pub git_remote: Option<String>,
}

/// What a scan found. A folder that can't be read is left out and listed.
#[derive(Debug, Default)]
pub struct Discovered {
    pub files: Vec<PathBuf>,
    pub unreadable: Vec<(PathBuf, anyhow::Error)>,
}

impl Discovered {
    pub(crate) fn add_files(&mut self, dir: &Path, ext: &str) {
        match files_with_ext(dir, ext) {
            Ok(files) => self.files.extend(files),
            Err(e) => self.unreadable.push((dir.to_path_buf(), e)),
        }
    }

    pub(crate) fn subdirs(&mut self, dir: &Path) -> Vec<PathBuf> {
        subdirs(dir).unwrap_or_else(|e| {
            self.unreadable.push((dir.to_path_buf(), e));
            vec![]
        })
    }
}

/// A tool whose session logs are append-only files under one root.
pub trait FileSource: Send + Sync {
    /// Must match the server's parser registry key.
    fn name(&self) -> &'static str;
    fn root(&self) -> &Path;
    /// Every log file currently on disk, in a stable order.
    fn discover(&self) -> Discovered;
    fn hint(&self, line: &str) -> LineHint;
    /// Whether lines without a working directory belong to the last one named.
    fn carries_cwd(&self) -> bool {
        true
    }
}

/// Credentials and lock files are never shipped, whatever the source or
/// config says.
pub fn is_never_collect(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return true;
    };
    let lower = name.to_ascii_lowercase();
    lower == "auth.json"
        || lower == "mcp-auth.json"
        || lower.starts_with("credentials")
        || lower.ends_with(".lock")
        || lower.starts_with("models")
}

pub fn enabled_sources(cfg: &crate::config::Config) -> Vec<Box<dyn FileSource>> {
    let mut out: Vec<Box<dyn FileSource>> = Vec::new();
    if cfg.source_enabled("claude-code") {
        out.push(Box::new(claude_code::ClaudeCode::new(
            cfg.claude_dir.clone(),
        )));
        out.push(Box::new(claude_history::ClaudeHistory::new(
            cfg.claude_dir.clone(),
        )));
        out.push(Box::new(claude_usage::ClaudeUsage::new(
            cfg.husk_home.clone(),
        )));
    }
    if cfg.source_enabled("codex") {
        out.push(Box::new(codex::Codex::new(cfg.codex_dir.clone())));
    }
    if cfg.source_enabled("pi") {
        out.push(Box::new(pi::Pi::new(cfg.pi_store.clone())));
    }
    out
}

/// List `dir/*` entries that are directories, sorted. Missing dir → empty.
pub(crate) fn subdirs(dir: &Path) -> Result<Vec<PathBuf>> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e.into()),
    };
    for entry in entries {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            out.push(entry.path());
        }
    }
    out.sort();
    Ok(out)
}

/// List `dir/*.<ext>` regular files, sorted. Missing dir → empty.
pub(crate) fn files_with_ext(dir: &Path, ext: &str) -> Result<Vec<PathBuf>> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e.into()),
    };
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_file() && path.extension().is_some_and(|e| e == ext) {
            out.push(path);
        }
    }
    out.sort();
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_collects_credentials_and_locks() {
        for name in [
            "auth.json",
            "Credentials.json",
            "credentials",
            "mcp-auth.json",
            "auth.json.lock",
            "models_cache.json",
        ] {
            assert!(is_never_collect(Path::new(name)), "{name}");
        }
        assert!(!is_never_collect(Path::new("session.jsonl")));
    }
}
