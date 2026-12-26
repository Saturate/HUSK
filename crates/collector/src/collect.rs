use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use anyhow::Result;
use sha2::{Digest, Sha256};

use crate::config::{Config, DEFAULT_TARGET, Target};
use crate::cursor::{BlobState, Line, State, StreamState, mtime_ns, read_lines, tail_hash};
use crate::paths::{PathFilter, real_path};
use crate::project::{Project, ProjectResolver};
use crate::ship::{BlobItem, Event, Shipper};
use crate::sources::blobs::BlobFile;
use crate::sources::opencode::OpenCode;
use crate::sources::{FileSource, LineHint, is_never_collect};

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
    /// Lines the path or repository filters left out (not sent, cursor moved on).
    pub lines_filtered: u64,
    pub batches: u64,
    /// Lines too large for an event batch, stored as blobs instead.
    pub lines_stored_as_blobs: u64,
    pub blobs_seen: u64,
    pub blobs_uploaded: u64,
    /// Blobs over `MAX_BLOB_BYTES` (counted, never sent).
    pub blobs_skipped: u64,
    /// Files or whole sources that could not be read; the rest carried on.
    pub unreadable: u64,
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

enum Content {
    Text(String),
    Oversized(Vec<u8>),
}

fn in_file_order(lines: Vec<Line>, oversized: Vec<(u64, Vec<u8>)>) -> Vec<(u64, Content)> {
    let mut all: Vec<(u64, Content)> = lines
        .into_iter()
        .map(|l| (l.offset, Content::Text(l.text)))
        .chain(
            oversized
                .into_iter()
                .map(|(offset, bytes)| (offset, Content::Oversized(bytes))),
        )
        .collect();
    all.sort_by_key(|(offset, _)| *offset);
    all
}

fn follow(stream: &mut StreamState, hint: LineHint, carries_cwd: bool) {
    let same_folder = hint.cwd.is_some() && hint.cwd == stream.cwd;
    if carries_cwd && same_folder {
        stream.git_branch = hint.git_branch.or(stream.git_branch.take());
        stream.git_remote = hint.git_remote.or(stream.git_remote.take());
    } else if hint.cwd.is_some() || !carries_cwd {
        stream.cwd = hint.cwd;
        stream.git_branch = hint.git_branch;
        stream.git_remote = hint.git_remote;
    } else if hint.git_branch.is_some() {
        stream.git_branch = hint.git_branch;
    }
}

fn first_cwd(source: &dyn FileSource, path: &Path) -> Result<Option<LineHint>> {
    let mut reader = BufReader::new(File::open(path)?);
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line)? > 0 {
        let hint = source.hint(&String::from_utf8_lossy(&line));
        if hint.cwd.is_some() {
            return Ok(Some(hint));
        }
        line.clear();
    }
    Ok(None)
}

pub struct Collector<'a> {
    cfg: &'a Config,
    target: &'a Target,
    shipper: &'a Shipper,
    projects: ProjectResolver,
    path_filter: PathFilter,
    cwds_allowed_this_pass: HashMap<String, bool>,
    real_log_dirs: HashMap<PathBuf, PathBuf>,
    size_when_no_cwd_found: HashMap<PathBuf, u64>,
    reported: HashSet<String>,
}

impl<'a> Collector<'a> {
    pub fn new(cfg: &'a Config, target: &'a Target, shipper: &'a Shipper) -> Self {
        Self {
            cfg,
            target,
            shipper,
            projects: ProjectResolver::default(),
            path_filter: PathFilter::default(),
            cwds_allowed_this_pass: HashMap::new(),
            real_log_dirs: HashMap::new(),
            size_when_no_cwd_found: HashMap::new(),
            reported: HashSet::new(),
        }
    }

    fn filters_paths(&self) -> bool {
        !self.cfg.exclude_paths.is_empty() || !self.target.exclude_paths.is_empty()
    }

    fn has_filters(&self) -> bool {
        self.filters_paths() || self.target.filters_remotes()
    }

    fn accepts_cwd(&mut self, cwd: Option<&str>) -> bool {
        if !self.filters_paths() {
            return true;
        }
        let Some(cwd) = cwd else { return false };
        if let Some(allowed) = self.cwds_allowed_this_pass.get(cwd) {
            return *allowed;
        }
        let allowed = self.path_filter.allows(Path::new(cwd));
        self.cwds_allowed_this_pass.insert(cwd.to_string(), allowed);
        allowed
    }

    fn accepts_file(&mut self, path: &Path) -> bool {
        if !self.filters_paths() {
            return true;
        }
        let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
            return false;
        };
        if !self.real_log_dirs.contains_key(dir) {
            let Some(real) = real_path(dir) else {
                return false;
            };
            self.real_log_dirs.insert(dir.to_path_buf(), real);
        }
        self.path_filter
            .allows_at(path, &self.real_log_dirs[dir].join(name))
    }

    fn look_up_exclusions(&mut self) {
        self.path_filter = PathFilter::new(
            self.cfg
                .exclude_paths
                .iter()
                .chain(&self.target.exclude_paths),
        );
        self.cwds_allowed_this_pass.clear();
    }

    fn accepts(&mut self, cwd: Option<&str>, project: Option<&Project>) -> bool {
        self.accepts_cwd(cwd) && self.target.accepts_project(project)
    }

    fn report_unreadable(&mut self, what: &str, error: &anyhow::Error, summary: &mut Summary) {
        summary.unreadable += 1;
        if self.reported.insert(what.to_string()) {
            tracing::warn!("{}: skipping {what}: {error:#}", self.target.name);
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
        self.look_up_exclusions();

        for source in sources {
            let found = source.discover();
            for (dir, e) in &found.unreadable {
                self.report_unreadable(&dir.to_string_lossy(), e, &mut summary);
            }
            for path in found.files {
                if is_never_collect(&path) || !self.accepts_file(&path) {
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
                let mtime = mtime_ns(&meta);
                match stream.is_rewritten(&path, len, mtime) {
                    Ok(false) => {}
                    Ok(true) => {
                        tracing::info!("{rel} was rewritten; treating it as a new stream");
                        stream = stream.restarted();
                    }
                    Err(e) => {
                        self.report_unreadable(&rel, &e, &mut summary);
                        continue;
                    }
                }
                if len == stream.offset {
                    continue;
                }
                if self.has_filters() && source.carries_cwd() && stream.cwd.is_none() {
                    if self.size_when_no_cwd_found.get(&path) == Some(&len) {
                        continue;
                    }
                    match first_cwd(source.as_ref(), &path) {
                        Ok(Some(hint)) => follow(&mut stream, hint, true),
                        Ok(None) => {
                            self.size_when_no_cwd_found.insert(path, len);
                            continue;
                        }
                        Err(e) => {
                            self.report_unreadable(&rel, &e, &mut summary);
                            continue;
                        }
                    }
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
                    let read = match read_lines(
                        &path,
                        stream.offset,
                        room.max(1),
                        lines_left,
                        MAX_LINE_BYTES,
                        EVENT_OVERHEAD + file_id.len(),
                    ) {
                        Ok(read) => read,
                        Err(e) => {
                            self.report_unreadable(&rel, &e, &mut summary);
                            break;
                        }
                    };
                    if read.next_offset == stream.offset {
                        break;
                    }

                    for (offset, content) in in_file_order(read.lines, read.oversized) {
                        let hint = match &content {
                            Content::Text(text) => source.hint(text),
                            Content::Oversized(bytes) => {
                                source.hint(&String::from_utf8_lossy(bytes))
                            }
                        };
                        follow(&mut stream, hint, source.carries_cwd());
                        let project = self.projects.resolve(
                            stream.cwd.as_deref(),
                            stream.git_branch.clone(),
                            stream.git_remote.as_deref(),
                        );
                        if !self.accepts(stream.cwd.as_deref(), project.as_ref()) {
                            summary.lines_filtered += 1;
                            stream.withheld = true;
                            continue;
                        }
                        let line = match content {
                            Content::Text(line) => line,
                            Content::Oversized(bytes) => {
                                if !self
                                    .store_line_as_blob(
                                        source.name(),
                                        &file_id,
                                        offset,
                                        &bytes,
                                        opts,
                                        &mut summary,
                                    )
                                    .await?
                                {
                                    stream.skipped_lines += 1;
                                }
                                continue;
                            }
                        };
                        let event = Event {
                            source: source.name(),
                            file: file_id.clone(),
                            offset,
                            project,
                            line,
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
                            upto.move_to(offset, tail_hash(&path, offset).ok(), mtime);
                            batch.pending.insert(key.clone(), upto);
                            self.flush(&mut batch, state, opts, &mut summary).await?;
                        }
                        batch.bytes += size;
                        batch.events.push(event);
                    }
                    let tail = tail_hash(&path, read.next_offset).ok();
                    stream.move_to(read.next_offset, tail, mtime);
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
            let (files, unreadable) = crate::sources::blobs::claude_code(&self.cfg.claude_dir);
            for (dir, e) in &unreadable {
                self.report_unreadable(&dir.to_string_lossy(), e, &mut summary);
            }
            self.pass_blobs(files, state, opts, &mut summary).await?;
        }
        Ok(summary)
    }

    /// A line too large for an event batch goes up as a blob
    /// (`<source>-line`, path `<file>#<offset>`), so it is kept even though no
    /// parser reads it. Upload errors fail the pass before cursors move, so the
    /// line is retried. Returns false when the line is over the blob size cap.
    async fn store_line_as_blob(
        &self,
        source: &str,
        file_id: &str,
        offset: u64,
        bytes: &[u8],
        opts: &PassOptions,
        summary: &mut Summary,
    ) -> Result<bool> {
        if bytes.len() as u64 > MAX_BLOB_BYTES {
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

    fn sessions_allowed(&mut self, state: &State) -> HashMap<String, bool> {
        let mut allowed = HashMap::new();
        for (key, stream) in &state.streams {
            let Some(session) = key
                .strip_prefix("claude-code:projects/")
                .and_then(|rel| rel.split('/').nth(1))
            else {
                continue;
            };
            let session = session.strip_suffix(".jsonl").unwrap_or(session);
            let ok = !stream.withheld && self.accepts_cwd(stream.cwd.as_deref());
            allowed
                .entry(session.to_string())
                .and_modify(|all| *all &= ok)
                .or_insert(ok);
        }
        allowed
    }

    /// Upload whole files whose size or mtime changed since the last pass,
    /// skipping the ones the server already has by hash.
    async fn pass_blobs(
        &mut self,
        files: Vec<BlobFile>,
        state: &mut State,
        opts: &PassOptions,
        summary: &mut Summary,
    ) -> Result<()> {
        // Blobs belong to no repository, so a target that filters by remote
        // gets none of them.
        if self.target.filters_remotes() {
            return Ok(());
        }
        let sessions = self.filters_paths().then(|| self.sessions_allowed(state));
        let mut changed: Vec<(BlobFile, String, BlobState)> = Vec::new();
        for file in files {
            if is_never_collect(&file.path) || !self.accepts_file(&file.path) {
                continue;
            }
            if let Some(allowed) = &sessions
                && !file
                    .session()
                    .is_some_and(|s| allowed.get(s).copied().unwrap_or(false))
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
            let mtime_ns = mtime_ns(&meta).unwrap_or(0);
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
        if !self.path_filter.allows(oc.db_path()) {
            return Ok(());
        }
        let opened = oc.open().and_then(|conn| {
            conn.map(|c| oc.streams(&c, opts.since).map(|sessions| (c, sessions)))
                .transpose()
        });
        let (conn, sessions) = match opened {
            Ok(Some(found)) => found,
            Ok(None) => return Ok(()),
            Err(e) => {
                self.report_unreadable(oc.name(), &e, summary);
                return Ok(());
            }
        };
        for session in sessions {
            let project = self
                .projects
                .resolve(session.directory.as_deref(), None, None);
            if !self.accepts(session.directory.as_deref(), project.as_ref()) {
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
                let rows =
                    match oc.read(&conn, &session.session_id, stream.offset, lines_left.max(1)) {
                        Ok(rows) => rows,
                        Err(e) => {
                            self.report_unreadable(&file_id, &e, summary);
                            break;
                        }
                    };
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
    if target.name == DEFAULT_TARGET
        && target.owns_base_dir(&cfg.husk_home)
        && !path.exists()
        && legacy.exists()
    {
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
