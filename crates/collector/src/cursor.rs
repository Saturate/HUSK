use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::UNIX_EPOCH;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Per-stream read position. Only advanced after the server accepted the
/// lines before it.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct StreamState {
    /// Byte offset of the next unread line.
    pub offset: u64,
    /// Bumped when the file shrinks (rewritten), so the server sees a new
    /// stream instead of rejecting the new lines as resends.
    #[serde(default)]
    pub generation: u32,
    /// Lines too large to ship (counted, never retried).
    #[serde(default)]
    pub skipped_lines: u64,
    /// Last project seen in this file. Some logs (Codex) only name the
    /// working directory on a few lines; later lines, also in later passes,
    /// belong to the same project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_remote: Option<String>,
    /// A filter kept lines of this file back, so its side files stay back too.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub withheld: bool,
    /// `tail_hash` at `offset`; cursors from before it was recorded have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mtime_ns: Option<u64>,
}

impl StreamState {
    pub fn is_rewritten(&self, path: &Path, len: u64, mtime_ns: Option<u64>) -> Result<bool> {
        if len < self.offset {
            return Ok(true);
        }
        let Some(tail) = &self.tail else {
            return Ok(false);
        };
        if len == self.offset && mtime_ns == self.mtime_ns {
            return Ok(false);
        }
        Ok(tail_hash(path, self.offset)? != *tail)
    }

    pub fn restarted(&self) -> StreamState {
        StreamState {
            generation: self.generation + 1,
            skipped_lines: self.skipped_lines,
            withheld: self.withheld,
            ..StreamState::default()
        }
    }

    pub fn move_to(&mut self, offset: u64, tail: Option<String>, mtime_ns: Option<u64>) {
        self.offset = offset;
        self.tail = tail;
        self.mtime_ns = mtime_ns;
    }
}

const TAIL_BYTES: u64 = 256;

/// Fingerprint of the bytes just before `offset`.
pub fn tail_hash(path: &Path, offset: u64) -> Result<String> {
    let start = offset.saturating_sub(TAIL_BYTES);
    let mut file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(offset - start).read_to_end(&mut bytes)?;
    Ok(Sha256::digest(&bytes)
        .iter()
        .take(12)
        .map(|b| format!("{b:02x}"))
        .collect())
}

pub fn mtime_ns(meta: &fs::Metadata) -> Option<u64> {
    let since_epoch = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    u64::try_from(since_epoch.as_nanos()).ok()
}

/// Last uploaded version of a blob file. Size and mtime let a pass skip
/// re-hashing files that haven't changed.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct BlobState {
    pub size: u64,
    pub mtime_ns: u64,
    pub sha256: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct State {
    pub streams: BTreeMap<String, StreamState>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub blobs: BTreeMap<String, BlobState>,
}

impl State {
    pub fn load(path: &Path) -> Result<State> {
        match fs::read_to_string(path) {
            Ok(text) => {
                serde_json::from_str(&text).with_context(|| format!("parsing {}", path.display()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(State::default()),
            Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
        }
    }

    /// Write to a temp file and rename, so a crash never leaves a torn file.
    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        {
            let mut f = File::create(&tmp)?;
            f.write_all(&serde_json::to_vec_pretty(self)?)?;
            f.sync_all()?;
        }
        fs::rename(&tmp, path)?;
        Ok(())
    }
}

pub struct Line {
    pub offset: u64,
    pub text: String,
}

pub struct ReadResult {
    pub lines: Vec<Line>,
    /// Offset after the last complete line read (including skipped ones).
    pub next_offset: u64,
    pub skipped: u64,
    /// Lines over `max_line`, with their offsets, for storing another way.
    pub oversized: Vec<(u64, Vec<u8>)>,
    /// Encoded cost of the returned lines (see `encoded_cost`).
    pub cost: usize,
}

/// What a line costs once JSON-encoded into a batch: every `"` and `\\`
/// gains an escape byte, plus a fixed per-event envelope.
pub fn encoded_cost(content: &[u8], per_line_overhead: usize) -> usize {
    content.len() + content.iter().filter(|b| matches!(b, b'"' | b'\\')).count() + per_line_overhead
}

/// Read complete (newline-terminated) lines from `start` until their encoded
/// cost reaches `budget` or `max_lines` lines are read (always at least one line, so a batch overshoots by
/// at most one line). A trailing line without a newline is still being
/// written and is left for the next read. Lines longer than `max_line` are
/// returned in `oversized` instead of `lines` and still advance the offset.
pub fn read_lines(
    path: &Path,
    start: u64,
    budget: usize,
    max_lines: usize,
    max_line: usize,
    per_line_overhead: usize,
) -> Result<ReadResult> {
    let mut file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
    file.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);

    let mut lines = Vec::new();
    let mut offset = start;
    let mut used = 0usize;
    let mut skipped = 0u64;
    let mut oversized = Vec::new();
    let mut buf = Vec::new();

    while used < budget && lines.len() < max_lines {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf)?;
        if n == 0 || buf.last() != Some(&b'\n') {
            break;
        }
        let line_start = offset;
        offset += n as u64;
        let content = &buf[..n - 1];
        let content = content.strip_suffix(b"\r").unwrap_or(content);
        if content.is_empty() {
            continue;
        }
        if content.len() > max_line {
            skipped += 1;
            used += encoded_cost(content, per_line_overhead);
            oversized.push((line_start, content.to_vec()));
            continue;
        }
        used += encoded_cost(content, per_line_overhead);
        lines.push(Line {
            offset: line_start,
            text: String::from_utf8_lossy(content).into_owned(),
        });
    }

    Ok(ReadResult {
        lines,
        next_offset: offset,
        skipped,
        oversized,
        cost: used,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn file_with(content: &str) -> tempfile::NamedTempFile {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        f.write_all(content.as_bytes()).unwrap();
        f
    }

    #[test]
    fn reads_complete_lines_with_offsets() {
        let f = file_with("{\"a\":1}\n{\"b\":2}\n");
        let r = read_lines(f.path(), 0, 1 << 20, usize::MAX, 1 << 20, 0).unwrap();
        assert_eq!(r.lines.len(), 2);
        assert_eq!(r.lines[0].offset, 0);
        assert_eq!(r.lines[1].offset, 8);
        assert_eq!(r.lines[1].text, "{\"b\":2}");
        assert_eq!(r.next_offset, 16);
    }

    #[test]
    fn leaves_a_partial_trailing_line_for_later() {
        let f = file_with("one\ntwo-still-writ");
        let r = read_lines(f.path(), 0, 1 << 20, usize::MAX, 1 << 20, 0).unwrap();
        assert_eq!(r.lines.len(), 1);
        assert_eq!(r.next_offset, 4);
    }

    #[test]
    fn resumes_from_an_offset() {
        let f = file_with("one\ntwo\nthree\n");
        let r = read_lines(f.path(), 4, 1 << 20, usize::MAX, 1 << 20, 0).unwrap();
        let texts: Vec<_> = r.lines.iter().map(|l| l.text.as_str()).collect();
        assert_eq!(texts, ["two", "three"]);
    }

    #[test]
    fn stops_near_the_budget_but_always_makes_progress() {
        let f = file_with("aaaa\nbbbb\ncccc\n");
        let r = read_lines(f.path(), 0, 1, usize::MAX, 1 << 20, 0).unwrap();
        assert_eq!(r.lines.len(), 1);
        assert_eq!(r.next_offset, 5);
    }

    #[test]
    fn hands_back_oversized_lines_separately_and_moves_past_them() {
        let f = file_with("small\nthis-line-is-too-long\nok\n");
        let r = read_lines(f.path(), 0, 1 << 20, usize::MAX, 10, 0).unwrap();
        let texts: Vec<_> = r.lines.iter().map(|l| l.text.as_str()).collect();
        assert_eq!(texts, ["small", "ok"]);
        assert_eq!(r.skipped, 1);
        assert_eq!(r.oversized, [(6, b"this-line-is-too-long".to_vec())]);
        assert_eq!(r.next_offset, 31);
    }

    #[test]
    fn oversized_lines_count_toward_the_budget() {
        let f = file_with(&format!("{}\n", "x".repeat(100)).repeat(30));
        let r = read_lines(f.path(), 0, 150, usize::MAX, 10, 0).unwrap();
        assert_eq!(r.oversized.len(), 2);
    }

    #[test]
    fn budget_counts_escaping_and_overhead() {
        // Each line costs 7 bytes + 2 escaped quotes + 100 overhead = 109.
        let f = file_with("{\"a\":1}\n{\"b\":2}\n{\"c\":3}\n");
        let r = read_lines(f.path(), 0, 200, usize::MAX, 1 << 20, 100).unwrap();
        assert_eq!(r.lines.len(), 2);
        assert_eq!(r.cost, 218);
    }

    #[test]
    fn state_round_trips_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let mut s = State::default();
        s.streams.insert(
            "claude-code:projects/x/a.jsonl".into(),
            StreamState {
                offset: 42,
                generation: 1,
                skipped_lines: 0,
                ..Default::default()
            },
        );
        s.save(&path).unwrap();
        let loaded = State::load(&path).unwrap();
        assert_eq!(loaded.streams, s.streams);
        assert!(!path.with_extension("json.tmp").exists());
    }
}
