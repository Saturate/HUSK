use std::collections::{BTreeMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use sha2::{Digest, Sha256};

use crate::config::{Config, DEFAULT_TARGET, Target};
use crate::cursor::{BlobState, State, StreamState, read_lines};
use crate::project::ProjectResolver;
use crate::ship::{BlobItem, Event, Shipper};
use crate::sources::blobs::BlobFile;
use crate::sources::opencode::OpenCode;
use crate::sources::{FileSource, is_never_collect};

/// JSON escaping can double a transcript line (every `"` becomes `\"`), and
/// the server caps a request at 16 MB, so one line must stay under ~6 MB to
/// always fit. Larger lines are counted and skipped.
pub const MAX_LINE_BYTES: usize = 6 * 1024 * 1024;

#[derive(Debug, Default, Clone, PartialEq)]
pub struct Summary {
    pub files_seen: u64,
    pub files_with_new_data: u64,
    pub lines_sent: u64,
    pub lines_accepted: u64,
    pub lines_skipped: u64,
    /// Lines this target's repository filters left out (not sent, cursor moved on).
    pub lines_filtered: u64,
    pub batches: u64,
    /// Lines too large for an event batch, stored as blobs instead.
    pub lines_stored_as_blobs: u64,
    pub blobs_seen: u64,
    pub blobs_uploaded: u64,
    /// Blobs over `MAX_BLOB_BYTES` (counted, never sent).
    pub blobs_skipped: u64,
}

/// Matches the server's per-blob cap.
pub const MAX_BLOB_BYTES: u64 = 32 * 1024 * 1024;
const BLOB_CHECK_CHUNK: usize = 500;

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub struct PassOptions {
    /// Skip files not modified since this time.
    pub since: Option<SystemTime>,
    /// Read and count, but send nothing and keep cursors unchanged.
    pub dry_run: bool,
}

/// JSON envelope per event besides the line itself (source, offset, project).
const EVENT_OVERHEAD: usize = 256;

/// Largest single event that still fits the server's 16 MiB body cap with
/// room for the batch envelope. Control bytes or invalid UTF-8 can make a
/// line several times larger once JSON-encoded, past the raw-size check.
const MAX_EVENT_BYTES: usize = 16 * 1024 * 1024 - 64 * 1024;

/// The server refuses batches over 5000 events; keep clear of it.
pub const MAX_EVENTS_PER_BATCH: usize = 4000;

struct BatchBuilder {
    events: Vec<Event>,
    bytes: usize,
    /// Cursor positions to commit once this batch is accepted.
    pending: BTreeMap<String, StreamState>,
}

impl BatchBuilder {
    fn new() -> Self {
        Self {
            events: Vec::new(),
            bytes: 0,
            pending: BTreeMap::new(),
        }
    }
}

pub struct Collector<'a> {
    cfg: &'a Config,
    target: &'a Target,
    shipper: &'a Shipper,
    projects: ProjectResolver,
}

impl<'a> Collector<'a> {
    pub fn new(cfg: &'a Config, target: &'a Target, shipper: &'a Shipper) -> Self {
        Self {
            cfg,
            target,
            shipper,
            projects: ProjectResolver::default(),
        }
    }

    /// Ship everything new in every file of every source, once.
    pub async fn pass(
        &mut self,
        sources: &[Box<dyn FileSource>],
        state: &mut State,
        opts: &PassOptions,
    ) -> Result<Summary> {
        let mut summary = Summary::default();
        let mut batch = BatchBuilder::new();

        for source in sources {
            for path in source.discover()? {
                if is_never_collect(&path)
                    || self.cfg.is_excluded(&path)
                    || !self.target.accepts_path(&path)
                {
                    continue;
                }
                let meta = match std::fs::metadata(&path) {
                    Ok(m) => m,
                    Err(_) => continue, // removed between discover and stat
                };
                if let (Some(since), Ok(modified)) = (opts.since, meta.modified())
                    && modified < since
                {
                    continue;
                }
                summary.files_seen += 1;

                let rel = path
                    .strip_prefix(source.root())
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                let key = format!("{}:{rel}", source.name());
                let mut stream = batch
                    .pending
                    .get(&key)
                    .or_else(|| state.streams.get(&key))
                    .cloned()
                    .unwrap_or_default();

                let len = meta.len();
                if len < stream.offset {
                    tracing::info!("{rel} shrank; treating it as a new stream");
                    stream.generation += 1;
                    stream.offset = 0;
                }
                if len == stream.offset {
                    continue;
                }
                summary.files_with_new_data += 1;
                let file_id = if stream.generation == 0 {
                    rel.clone()
                } else {
                    format!("{rel}#{}", stream.generation)
                };

                loop {
                    let room = self.cfg.max_batch_bytes.saturating_sub(batch.bytes);
                    let lines_left = MAX_EVENTS_PER_BATCH - batch.events.len();
                    let read = read_lines(
                        &path,
                        stream.offset,
                        room.max(1),
                        lines_left,
                        MAX_LINE_BYTES,
                        EVENT_OVERHEAD + file_id.len(),
                    )?;
                    if read.next_offset == stream.offset {
                        break;
                    }
                    for (offset, bytes) in &read.oversized {
                        if !self
                            .store_line_as_blob(
                                source.name(),
                                &file_id,
                                *offset,
                                bytes,
                                opts,
                                &mut summary,
                            )
                            .await?
                        {
                            stream.skipped_lines += 1;
                        }
                    }

                    for line in read.lines {
                        let hint = source.hint(&line.text);
                        if hint.cwd.is_some() {
                            stream.cwd = hint.cwd;
                            stream.git_branch = hint.git_branch;
                            stream.git_remote = hint.git_remote;
                        } else if hint.git_branch.is_some() {
                            stream.git_branch = hint.git_branch;
                        }
                        let project = self.projects.resolve(
                            stream.cwd.as_deref(),
                            stream.git_branch.clone(),
                            stream.git_remote.as_deref(),
                        );
                        if !self.target.accepts_project(project.as_ref()) {
                            summary.lines_filtered += 1;
                            continue;
                        }
                        let event = Event {
                            source: source.name(),
                            file: file_id.clone(),
                            offset: line.offset,
                            project,
                            line: line.text,
                        };
                        // Exact encoded size: the read budget is only an estimate,
                        // and the server refuses bodies over 16 MB for good.
                        let size = serde_json::to_vec(&event)?.len() + 1;
                        if size > MAX_EVENT_BYTES {
                            if !self
                                .store_line_as_blob(
                                    source.name(),
                                    &file_id,
                                    event.offset,
                                    event.line.as_bytes(),
                                    opts,
                                    &mut summary,
                                )
                                .await?
                            {
                                stream.skipped_lines += 1;
                            }
                            continue;
                        }
                        if batch.bytes + size > self.cfg.max_batch_bytes && !batch.events.is_empty()
                        {
                            let mut upto = stream.clone();
                            upto.offset = line.offset;
                            batch.pending.insert(key.clone(), upto);
                            self.flush(&mut batch, state, opts, &mut summary).await?;
                        }
                        batch.bytes += size;
                        batch.events.push(event);
                    }
                    stream.offset = read.next_offset;
                    batch.pending.insert(key.clone(), stream.clone());

                    if batch.bytes >= self.cfg.max_batch_bytes
                        || batch.events.len() >= MAX_EVENTS_PER_BATCH
                    {
                        self.flush(&mut batch, state, opts, &mut summary).await?;
                    }
                }
            }
        }
        if self.cfg.source_enabled("opencode") {
            self.pass_opencode(&mut batch, state, opts, &mut summary)
                .await?;
        }
        self.flush(&mut batch, state, opts, &mut summary).await?;
        if self.cfg.source_enabled("claude-code") {
            let files = crate::sources::blobs::claude_code(&self.cfg.claude_dir)?;
            self.pass_blobs(files, state, opts, &mut summary).await?;
        }
        Ok(summary)
    }

    /// A line too large for an event batch goes up as a blob
    /// (`<source>-line`, path `<file>#<offset>`), so it is kept even though no
    /// parser reads it. Upload errors fail the pass before cursors move, so the
    /// line is retried. Returns false when the line can't be stored at all:
    /// over the blob size cap, or for a target that filters by repository.
    async fn store_line_as_blob(
        &self,
        source: &str,
        file_id: &str,
        offset: u64,
        bytes: &[u8],
        opts: &PassOptions,
        summary: &mut Summary,
    ) -> Result<bool> {
        if bytes.len() as u64 > MAX_BLOB_BYTES || !self.target.accepts_project(None) {
            summary.lines_skipped += 1;
            return Ok(false);
        }
        summary.lines_stored_as_blobs += 1;
        if opts.dry_run {
            return Ok(true);
        }
        let item = BlobItem {
            source: format!("{source}-line"),
            path: format!("{file_id}#{offset}"),
            sha256: sha256_hex(bytes),
            size: bytes.len() as u64,
        };
        if !self
            .shipper
            .missing_blobs(std::slice::from_ref(&item))
            .await?
            .is_empty()
        {
            self.shipper.upload_blob(&item, bytes.to_vec()).await?;
        }
        Ok(true)
    }

    /// Upload whole files whose size or mtime changed since the last pass,
    /// skipping the ones the server already has by hash.
    async fn pass_blobs(
        &self,
        files: Vec<BlobFile>,
        state: &mut State,
        opts: &PassOptions,
        summary: &mut Summary,
    ) -> Result<()> {
        // Blobs belong to no repository, so a target that filters by remote
        // gets none of them.
        if !self.target.accepts_project(None) {
            return Ok(());
        }
        let mut changed: Vec<(BlobFile, String, BlobState)> = Vec::new();
        for file in files {
            if is_never_collect(&file.path)
                || self.cfg.is_excluded(&file.path)
                || !self.target.accepts_path(&file.path)
            {
                continue;
            }
            let Ok(meta) = std::fs::metadata(&file.path) else {
                continue;
            };
            let modified = meta.modified().ok();
            if let (Some(since), Some(m)) = (opts.since, modified)
                && m < since
            {
                continue;
            }
            summary.blobs_seen += 1;
            if meta.len() > MAX_BLOB_BYTES {
                summary.blobs_skipped += 1;
                continue;
            }
            let mtime_ns = modified
                .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
                .and_then(|d| u64::try_from(d.as_nanos()).ok())
                .unwrap_or(0);
            let key = format!("{}:{}", file.source, file.rel);
            if state
                .blobs
                .get(&key)
                .is_some_and(|b| b.size == meta.len() && b.mtime_ns == mtime_ns)
            {
                continue;
            }
            let Ok(bytes) = std::fs::read(&file.path) else {
                continue;
            };
            let blob = BlobState {
                size: bytes.len() as u64,
                mtime_ns,
                sha256: sha256_hex(&bytes),
            };
            changed.push((file, key, blob));
        }
        if opts.dry_run {
            return Ok(());
        }

        for chunk in changed.chunks(BLOB_CHECK_CHUNK) {
            let items: Vec<BlobItem> = chunk
                .iter()
                .map(|(file, _, blob)| BlobItem {
                    source: file.source.to_string(),
                    path: file.rel.clone(),
                    sha256: blob.sha256.clone(),
                    size: blob.size,
                })
                .collect();
            let missing: HashSet<String> = self
                .shipper
                .missing_blobs(&items)
                .await?
                .into_iter()
                .collect();
            for ((file, key, blob), item) in chunk.iter().zip(&items) {
                if missing.contains(&blob.sha256) {
                    let Ok(bytes) = std::fs::read(&file.path) else {
                        continue;
                    };
                    // Rewritten since it was hashed: the next pass sees the new
                    // mtime and picks it up.
                    if sha256_hex(&bytes) != blob.sha256 {
                        continue;
                    }
                    self.shipper.upload_blob(item, bytes).await?;
                    summary.blobs_uploaded += 1;
                }
                state.blobs.insert(key.clone(), blob.clone());
            }
            state.save(&self.target.state_path(&self.cfg.husk_home))?;
        }
        Ok(())
    }

    /// opencode keeps sessions in SQLite; each session is a stream whose
    /// offsets are message `seq` numbers (see `sources::opencode`).
    async fn pass_opencode(
        &mut self,
        batch: &mut BatchBuilder,
        state: &mut State,
        opts: &PassOptions,
        summary: &mut Summary,
    ) -> Result<()> {
        let oc = OpenCode::new(self.cfg.opencode_db.clone());
        if self.cfg.is_excluded(oc.db_path()) || !self.target.accepts_path(oc.db_path()) {
            return Ok(());
        }
        let Some(conn) = oc.open()? else {
            return Ok(());
        };
        for session in oc.streams(&conn)? {
            if let Some(dir) = session.directory.as_deref() {
                let dir = std::path::Path::new(dir);
                if self.cfg.is_excluded(dir) || !self.target.accepts_path(dir) {
                    continue;
                }
            }
            let project = self
                .projects
                .resolve(session.directory.as_deref(), None, None);
            if !self.target.accepts_project(project.as_ref()) {
                continue;
            }
            let key = format!("{}:{}", oc.name(), session.session_id);
            let file_id = format!("opencode.db#{}", session.session_id);
            let mut stream = batch
                .pending
                .get(&key)
                .or_else(|| state.streams.get(&key))
                .cloned()
                .unwrap_or_default();
            let mut counted = false;
            loop {
                let lines_left = MAX_EVENTS_PER_BATCH - batch.events.len();
                let rows = oc.read(&conn, &session.session_id, stream.offset, lines_left.max(1))?;
                if rows.is_empty() {
                    break;
                }
                if !counted {
                    summary.files_seen += 1;
                    summary.files_with_new_data += 1;
                    counted = true;
                }
                for row in rows {
                    let event = Event {
                        source: oc.name(),
                        file: file_id.clone(),
                        offset: row.offset,
                        project: project.clone(),
                        line: row.line,
                    };
                    let size = serde_json::to_vec(&event)?.len() + 1;
                    if size > MAX_EVENT_BYTES {
                        if !self
                            .store_line_as_blob(
                                oc.name(),
                                &file_id,
                                event.offset,
                                event.line.as_bytes(),
                                opts,
                                summary,
                            )
                            .await?
                        {
                            stream.skipped_lines += 1;
                        }
                        stream.offset = row.offset + 1;
                        continue;
                    }
                    if batch.bytes + size > self.cfg.max_batch_bytes && !batch.events.is_empty() {
                        let mut upto = stream.clone();
                        upto.offset = row.offset;
                        batch.pending.insert(key.clone(), upto);
                        self.flush(batch, state, opts, summary).await?;
                    }
                    batch.bytes += size;
                    batch.events.push(event);
                    stream.offset = row.offset + 1;
                }
                batch.pending.insert(key.clone(), stream.clone());
                if batch.bytes >= self.cfg.max_batch_bytes
                    || batch.events.len() >= MAX_EVENTS_PER_BATCH
                {
                    self.flush(batch, state, opts, summary).await?;
                }
            }
        }
        Ok(())
    }

    async fn flush(
        &self,
        batch: &mut BatchBuilder,
        state: &mut State,
        opts: &PassOptions,
        summary: &mut Summary,
    ) -> Result<()> {
        if batch.pending.is_empty() {
            return Ok(());
        }
        let events = std::mem::take(&mut batch.events);
        let pending = std::mem::take(&mut batch.pending);
        batch.bytes = 0;

        summary.lines_sent += events.len() as u64;
        if opts.dry_run {
            return Ok(());
        }
        if !events.is_empty() {
            let result = self.shipper.send(&events).await?;
            summary.lines_accepted += result.accepted;
            summary.batches += 1;
        }
        // Only now is it safe to move the cursors past these lines.
        state.streams.extend(pending);
        state.save(&self.target.state_path(&self.cfg.husk_home))?;
        Ok(())
    }
}

/// Cursors for one target. The single-target layout kept them in
/// `collector-state.json`; the default target takes that file over once.
pub fn load_target_state(cfg: &Config, target: &Target) -> Result<State> {
    let path = target.state_path(&cfg.husk_home);
    let legacy = cfg.husk_home.join("collector-state.json");
    if target.name == DEFAULT_TARGET && !path.exists() && legacy.exists() {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::rename(&legacy, &path)?;
        tracing::info!(
            "moved cursors from {} to {}",
            legacy.display(),
            path.display()
        );
    }
    State::load(&path)
}
