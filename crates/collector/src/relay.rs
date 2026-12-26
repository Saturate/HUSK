//! Local OTLP/HTTP relay. Agent tools export OTel to 127.0.0.1:4318; the
//! relay writes each request to a disk spool, answers at once, and a
//! background drain forwards it to the server with the HUSK API key.
//!
//! Spool-first means the exporter never waits on the network: a server that
//! hangs instead of refusing would otherwise make exporters time out (and
//! cancel the request) before anything was saved.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as AxPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use tokio::sync::{Mutex, Notify};

/// Matches the server's OTLP body cap.
pub const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const SIGNALS: [&str; 3] = ["logs", "metrics", "traces"];

/// One server the relay forwards to. A thick install can relay to several.
#[derive(Clone)]
pub struct RelayTarget {
    pub name: String,
    pub upstream: String,
    pub api_key: String,
    pub spool_dir: PathBuf,
}

pub struct RelayConfig {
    pub targets: Vec<RelayTarget>,
    /// Per target.
    pub spool_max_bytes: u64,
}

pub struct Relay {
    cfg: RelayConfig,
    client: reqwest::Client,
    /// Only one drain at a time, so each signal is forwarded in order.
    drain_lock: Mutex<()>,
    /// Wakes the background drain when a request is spooled.
    wake: Notify,
    seq: AtomicU64,
    pub dropped: AtomicU64,
    key_refused: std::sync::Mutex<HashSet<String>>,
}

enum Forward {
    Accepted,
    /// The server refused the payload itself; retrying would not help.
    Rejected(StatusCode),
    KeyRefused(StatusCode),
    Unavailable,
}

/// One spooled request: everything needed to replay it.
struct Spooled {
    path: PathBuf,
    signal: String,
    content_type: &'static str,
    gzip: bool,
}

fn is_protobuf(content_type: &str) -> bool {
    content_type
        .to_ascii_lowercase()
        .starts_with("application/x-protobuf")
}

fn is_json(content_type: &str) -> bool {
    content_type
        .to_ascii_lowercase()
        .starts_with("application/json")
}

/// The OTLP spec only allows retrying these; anything else is final.
fn is_retryable(status: StatusCode) -> bool {
    matches!(status.as_u16(), 429 | 502 | 503 | 504)
}

fn is_loopback_host(host: &str) -> bool {
    let name = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host.rsplit_once(':').map_or(host, |(h, _)| h)
    };
    matches!(name, "127.0.0.1" | "localhost" | "::1")
}

fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Spooled payloads carry prompts and tool parameters.
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(data)?;
    f.sync_all()
}

impl Relay {
    pub fn new(cfg: RelayConfig) -> Result<Arc<Self>> {
        for target in &cfg.targets {
            let dir = &target.spool_dir;
            std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
            }
            // A crash between write and rename leaves a .tmp that is never replayed.
            for entry in std::fs::read_dir(dir)?.flatten() {
                if entry.path().extension().is_some_and(|e| e == "tmp") {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        let client = reqwest::Client::builder()
            .user_agent(concat!("husk-collector/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Arc::new(Self {
            cfg,
            client,
            drain_lock: Mutex::new(()),
            wake: Notify::new(),
            seq: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            key_refused: std::sync::Mutex::default(),
        }))
    }

    fn refused_targets(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        self.key_refused.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn router(self: &Arc<Self>) -> Router {
        Router::new()
            .route("/v1/{signal}", post(handle))
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
            .with_state(self.clone())
    }

    async fn forward(
        &self,
        target: &RelayTarget,
        signal: &str,
        content_type: &str,
        gzip: bool,
        body: Bytes,
    ) -> Forward {
        let mut req = self
            .client
            .post(format!("{}/v1/{signal}", target.upstream))
            .bearer_auth(&target.api_key)
            .header("Content-Type", content_type)
            .body(body);
        if gzip {
            req = req.header("Content-Encoding", "gzip");
        }
        match req.send().await {
            Ok(r) if r.status().is_success() => Forward::Accepted,
            Ok(r) if is_retryable(r.status()) => Forward::Unavailable,
            Ok(r) if matches!(r.status().as_u16(), 401 | 403) => Forward::KeyRefused(r.status()),
            Ok(r) => Forward::Rejected(r.status()),
            Err(_) => Forward::Unavailable,
        }
    }

    fn spool_paths(&self, target: &RelayTarget) -> Result<Vec<PathBuf>> {
        let mut paths: Vec<PathBuf> = std::fs::read_dir(&target.spool_dir)?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_none_or(|e| e != "tmp"))
            .collect();
        // Names start with a zero-padded timestamp and sequence, so lexical
        // order is arrival order.
        paths.sort();
        Ok(paths)
    }

    /// Spooled requests waiting to be forwarded, oldest first.
    fn spool_entries(&self, target: &RelayTarget) -> Result<Vec<Spooled>> {
        Ok(self
            .spool_paths(target)?
            .into_iter()
            .filter_map(parse_spool_name)
            .collect())
    }

    /// Requests the servers refused, kept aside for inspection (all targets).
    pub fn rejected(&self) -> usize {
        self.cfg
            .targets
            .iter()
            .map(|t| {
                self.spool_paths(t)
                    .map(|p| {
                        p.iter()
                            .filter(|p| p.extension().is_some_and(|e| e == "rejected"))
                            .count()
                    })
                    .unwrap_or(0)
            })
            .sum()
    }

    /// Requests waiting to be forwarded (all targets).
    pub fn spooled(&self) -> usize {
        self.cfg
            .targets
            .iter()
            .map(|t| self.spool_entries(t).map(|f| f.len()).unwrap_or(0))
            .sum()
    }

    fn spool(
        &self,
        target: &RelayTarget,
        signal: &str,
        content_type: &str,
        gzip: bool,
        body: &[u8],
    ) -> Result<()> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        let ext = if is_protobuf(content_type) {
            "pb"
        } else {
            "json"
        };
        let gz = if gzip { ".gz" } else { "" };
        let name = format!("{nanos:024}-{seq:08}-{signal}.{ext}{gz}");
        let tmp = target.spool_dir.join(format!("{name}.tmp"));
        write_private(&tmp, body)?;
        std::fs::rename(&tmp, target.spool_dir.join(name))?;
        self.enforce_cap(target)
    }

    /// Drop the oldest files (pending or rejected) beyond the size cap; a
    /// long outage must not fill the disk.
    fn enforce_cap(&self, target: &RelayTarget) -> Result<()> {
        let sizes: Vec<(PathBuf, u64)> = self
            .spool_paths(target)?
            .into_iter()
            .map(|p| {
                let len = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                (p, len)
            })
            .collect();
        let mut total: u64 = sizes.iter().map(|(_, l)| l).sum();
        for (path, len) in &sizes {
            if total <= self.cfg.spool_max_bytes {
                break;
            }
            if std::fs::remove_file(path).is_ok() {
                total -= len;
                self.dropped.fetch_add(1, Ordering::Relaxed);
                tracing::warn!("OTLP spool over cap; dropped {}", path.display());
            }
        }
        Ok(())
    }

    /// Forward spooled requests oldest first, per signal. A signal stops at
    /// its first failure; the other signals carry on.
    pub async fn drain(&self) -> Result<usize> {
        let _guard = self.drain_lock.lock().await;
        let mut sent = 0;
        for target in &self.cfg.targets {
            // One target being down doesn't hold back the others.
            match self.drain_target(target).await {
                Ok(n) => sent += n,
                Err(e) => tracing::warn!("OTLP drain for {} failed: {e:#}", target.name),
            }
        }
        Ok(sent)
    }

    async fn drain_target(&self, target: &RelayTarget) -> Result<usize> {
        let mut sent = 0;
        let mut blocked: Vec<String> = Vec::new();
        for entry in self.spool_entries(target)? {
            if blocked.contains(&entry.signal) {
                continue;
            }
            let body = match std::fs::read(&entry.path) {
                Ok(b) => Bytes::from(b),
                // Removed by the size cap meanwhile, or unreadable: skip it
                // rather than stall every signal's drain.
                Err(e) => {
                    tracing::warn!("skipping spooled {}: {e}", entry.path.display());
                    continue;
                }
            };
            match self
                .forward(target, &entry.signal, entry.content_type, entry.gzip, body)
                .await
            {
                Forward::Accepted => {
                    if let Err(e) = std::fs::remove_file(&entry.path)
                        && e.kind() != std::io::ErrorKind::NotFound
                    {
                        return Err(e.into());
                    }
                    self.refused_targets().remove(&target.name);
                    sent += 1;
                }
                Forward::Rejected(status) => {
                    // Will never succeed; keep a copy aside for inspection.
                    tracing::error!("server rejected spooled {}: {status}", entry.path.display());
                    let mut rejected = entry.path.clone().into_os_string();
                    rejected.push(".rejected");
                    // The size cap may have removed it meanwhile; that's fine.
                    if let Err(e) = std::fs::rename(&entry.path, rejected)
                        && e.kind() != std::io::ErrorKind::NotFound
                    {
                        return Err(e.into());
                    }
                }
                Forward::KeyRefused(status) => {
                    if self.refused_targets().insert(target.name.clone()) {
                        tracing::error!(
                            "{} refused the API key ({status}); keeping OTLP requests until it works",
                            target.name
                        );
                    }
                    blocked.push(entry.signal);
                }
                Forward::Unavailable => blocked.push(entry.signal),
            }
        }
        Ok(sent)
    }

    fn accept(&self, signal: &str, content_type: &str, gzip: bool, body: &[u8]) -> Response {
        let mut failed = false;
        for target in &self.cfg.targets {
            if let Err(e) = self.spool(target, signal, content_type, gzip, body) {
                tracing::error!("could not spool OTLP request for {}: {e:#}", target.name);
                failed = true;
            }
        }
        self.wake.notify_one();
        if failed {
            // Let the exporter retry rather than lose the data silently. A
            // target that did spool may then get it twice; OTel log spans are
            // keyed deterministically on the server, so that's harmless.
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        (StatusCode::OK, "{}").into_response()
    }

    /// Forward spooled requests whenever one arrives, and every `interval`
    /// to retry after an outage.
    pub async fn run_drain(self: Arc<Self>, interval: Duration) {
        loop {
            tokio::select! {
                () = self.wake.notified() => {}
                () = tokio::time::sleep(interval) => {}
            }
            match self.drain().await {
                Ok(n) if n > 0 => tracing::debug!("forwarded {n} OTLP requests"),
                Ok(_) => {}
                Err(e) => tracing::warn!("OTLP drain failed: {e:#}"),
            }
        }
    }
}

fn parse_spool_name(path: PathBuf) -> Option<Spooled> {
    let name = path.file_name()?.to_str()?.to_string();
    let (rest, gzip) = match name.strip_suffix(".gz") {
        Some(r) => (r.to_string(), true),
        None => (name, false),
    };
    let (stem, ext) = rest.rsplit_once('.')?;
    let content_type = match ext {
        "pb" => "application/x-protobuf",
        "json" => "application/json",
        _ => return None,
    };
    let signal = stem.rsplit('-').next()?.to_string();
    SIGNALS.contains(&signal.as_str()).then_some(Spooled {
        path,
        signal,
        content_type,
        gzip,
    })
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

async fn handle(
    State(relay): State<Arc<Relay>>,
    AxPath(signal): AxPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !SIGNALS.contains(&signal.as_str()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    // The relay attaches the user's API key, so only local exporters may use
    // it. Browsers always send Origin on cross-origin POSTs (OTel SDK
    // exporters never do), and a DNS-rebinding page arrives with its own Host.
    if headers.contains_key("origin") || !header(&headers, "host").is_some_and(is_loopback_host) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let content_type = header(&headers, "content-type").unwrap_or("");
    if !is_protobuf(content_type) && !is_json(content_type) {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let gzip = match header(&headers, "content-encoding").map(str::to_ascii_lowercase) {
        None => false,
        Some(e) if e == "identity" => false,
        Some(e) if e == "gzip" => true,
        Some(_) => return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response(),
    };
    let content_type = if is_protobuf(content_type) {
        "application/x-protobuf"
    } else {
        "application/json"
    };
    relay.accept(&signal, content_type, gzip, &body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_spool_names() {
        let s = parse_spool_name(PathBuf::from(
            "/s/000000000000000000000001-00000002-logs.pb",
        ))
        .unwrap();
        assert_eq!(
            (s.signal.as_str(), s.content_type, s.gzip),
            ("logs", "application/x-protobuf", false)
        );
        let gz = parse_spool_name(PathBuf::from("/s/1-2-metrics.json.gz")).unwrap();
        assert_eq!(
            (gz.signal.as_str(), gz.content_type, gz.gzip),
            ("metrics", "application/json", true)
        );
        assert!(parse_spool_name(PathBuf::from("/s/x-evil.pb")).is_none());
        assert!(parse_spool_name(PathBuf::from("/s/1-2-logs.pb.tmp")).is_none());
        assert!(parse_spool_name(PathBuf::from("/s/1-2-logs.pb.rejected")).is_none());
    }

    #[test]
    fn only_loopback_hosts_pass() {
        for ok in [
            "127.0.0.1:4318",
            "localhost:4318",
            "[::1]:4318",
            "localhost",
        ] {
            assert!(is_loopback_host(ok), "{ok}");
        }
        for bad in [
            "evil.example:4318",
            "192.168.1.5:4318",
            "127.0.0.1.evil.example",
        ] {
            assert!(!is_loopback_host(bad), "{bad}");
        }
    }

    #[test]
    fn retries_only_what_otlp_allows() {
        for code in [429, 502, 503, 504] {
            assert!(is_retryable(StatusCode::from_u16(code).unwrap()));
        }
        for code in [400, 401, 413, 415, 500, 501] {
            assert!(!is_retryable(StatusCode::from_u16(code).unwrap()));
        }
    }
}
