//! Local OTLP/HTTP relay. Agent tools export OTel to 127.0.0.1:4318; the
//! relay adds the HUSK API key and forwards to the server unchanged, and
//! spools to disk while the server is unreachable so nothing is dropped.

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
use tokio::sync::Mutex;

/// Matches the server's OTLP body cap.
pub const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const SIGNALS: [&str; 3] = ["logs", "metrics", "traces"];

pub struct RelayConfig {
    pub upstream: String,
    pub api_key: String,
    pub spool_dir: PathBuf,
    pub spool_max_bytes: u64,
}

pub struct Relay {
    cfg: RelayConfig,
    client: reqwest::Client,
    /// Serialises spool writes and drains so order is kept.
    spool_lock: Mutex<()>,
    seq: AtomicU64,
    pub dropped: AtomicU64,
}

enum Forward {
    Accepted,
    /// The server rejected the payload itself; spooling would not help.
    Rejected(StatusCode, String),
    Unavailable,
}

fn is_protobuf(content_type: &str) -> bool {
    content_type.to_ascii_lowercase().contains("protobuf")
}

impl Relay {
    pub fn new(cfg: RelayConfig) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&cfg.spool_dir)
            .with_context(|| format!("creating {}", cfg.spool_dir.display()))?;
        let client = reqwest::Client::builder()
            .user_agent(concat!("husk-collector/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Arc::new(Self {
            cfg,
            client,
            spool_lock: Mutex::new(()),
            seq: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
        }))
    }

    pub fn router(self: &Arc<Self>) -> Router {
        Router::new()
            .route("/v1/{signal}", post(handle))
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
            .with_state(self.clone())
    }

    async fn forward(&self, signal: &str, content_type: &str, body: Bytes) -> Forward {
        let res = self
            .client
            .post(format!("{}/v1/{signal}", self.cfg.upstream))
            .bearer_auth(&self.cfg.api_key)
            .header("Content-Type", content_type)
            .body(body)
            .send()
            .await;
        match res {
            Ok(r) if r.status().is_success() => Forward::Accepted,
            Ok(r)
                if r.status() == StatusCode::TOO_MANY_REQUESTS || r.status().is_server_error() =>
            {
                Forward::Unavailable
            }
            Ok(r) => {
                let status = r.status();
                Forward::Rejected(status, r.text().await.unwrap_or_default())
            }
            Err(_) => Forward::Unavailable,
        }
    }

    fn spool_files(&self) -> Result<Vec<PathBuf>> {
        let mut files: Vec<PathBuf> = std::fs::read_dir(&self.cfg.spool_dir)?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|e| e == "pb" || e == "json"))
            .collect();
        // Names start with a zero-padded timestamp + sequence, so this is arrival order.
        files.sort();
        Ok(files)
    }

    pub fn spooled(&self) -> usize {
        self.spool_files().map(|f| f.len()).unwrap_or(0)
    }

    fn spool(&self, signal: &str, content_type: &str, body: &[u8]) -> Result<()> {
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
        let name = format!("{nanos:024}-{seq:08}-{signal}.{ext}");
        let tmp = self.cfg.spool_dir.join(format!("{name}.tmp"));
        std::fs::write(&tmp, body)?;
        std::fs::rename(&tmp, self.cfg.spool_dir.join(name))?;
        self.enforce_cap()
    }

    /// Drop the oldest spooled requests beyond the size cap; a long outage
    /// must not fill the disk.
    fn enforce_cap(&self) -> Result<()> {
        let files = self.spool_files()?;
        let sizes: Vec<(PathBuf, u64)> = files
            .into_iter()
            .map(|p| {
                let len = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                (p, len)
            })
            .collect();
        let mut total: u64 = sizes.iter().map(|(_, l)| l).sum();
        let mut i = 0;
        while total > self.cfg.spool_max_bytes && i < sizes.len() {
            let (path, len) = &sizes[i];
            if std::fs::remove_file(path).is_ok() {
                total -= len;
                self.dropped.fetch_add(1, Ordering::Relaxed);
                tracing::warn!("OTLP spool over cap; dropped {}", path.display());
            }
            i += 1;
        }
        Ok(())
    }

    /// Forward spooled requests oldest first; stop at the first failure.
    pub async fn drain(&self) -> Result<usize> {
        let _guard = self.spool_lock.lock().await;
        let mut sent = 0;
        for path in self.spool_files()? {
            let Some((signal, ext)) = parse_spool_name(&path) else {
                continue;
            };
            let content_type = if ext == "pb" {
                "application/x-protobuf"
            } else {
                "application/json"
            };
            let body = Bytes::from(std::fs::read(&path)?);
            match self.forward(&signal, content_type, body).await {
                Forward::Accepted => {
                    std::fs::remove_file(&path)?;
                    sent += 1;
                }
                Forward::Rejected(status, text) => {
                    // Will never succeed; keep a copy aside for inspection.
                    tracing::error!(
                        "server rejected spooled {}: {status} {text}",
                        path.display()
                    );
                    std::fs::rename(&path, path.with_extension(format!("{ext}.rejected")))?;
                }
                Forward::Unavailable => break,
            }
        }
        Ok(sent)
    }

    async fn accept(&self, signal: &str, content_type: &str, body: Bytes) -> Response {
        let _guard = self.spool_lock.lock().await;
        // While a backlog exists, new data queues behind it to keep order.
        let backlog = self.spool_files().map(|f| !f.is_empty()).unwrap_or(false);
        if !backlog {
            match self.forward(signal, content_type, body.clone()).await {
                Forward::Accepted => return (StatusCode::OK, "{}").into_response(),
                Forward::Rejected(status, text) => return (status, text).into_response(),
                Forward::Unavailable => {}
            }
        }
        match self.spool(signal, content_type, &body) {
            Ok(()) => (StatusCode::OK, "{}").into_response(),
            Err(e) => {
                tracing::error!("could not spool OTLP request: {e:#}");
                // Let the exporter retry rather than lose the data silently.
                StatusCode::SERVICE_UNAVAILABLE.into_response()
            }
        }
    }
}

fn parse_spool_name(path: &Path) -> Option<(String, String)> {
    let ext = path.extension()?.to_str()?.to_string();
    let stem = path.file_stem()?.to_str()?;
    let signal = stem.rsplit('-').next()?.to_string();
    SIGNALS.contains(&signal.as_str()).then_some((signal, ext))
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
    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/x-protobuf")
        .to_string();
    relay.accept(&signal, &content_type, body).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_spool_names() {
        let p = Path::new("/s/000000000000000000000001-00000002-logs.pb");
        assert_eq!(parse_spool_name(p), Some(("logs".into(), "pb".into())));
        assert_eq!(parse_spool_name(Path::new("/s/x-evil.pb")), None);
    }
}
