use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};

use crate::project::Project;

#[derive(Debug, Clone, Serialize)]
pub struct Event {
    pub source: &'static str,
    pub file: String,
    pub offset: u64,
    pub project: Option<Project>,
    pub line: String,
}

#[derive(Serialize)]
struct Batch<'a> {
    host: &'a str,
    collector_version: &'static str,
    events: &'a [Event],
}

#[derive(Debug, Default, Deserialize)]
pub struct BatchResult {
    pub accepted: u64,
    pub duplicates: u64,
}

pub struct Shipper {
    client: reqwest::Client,
    server_url: String,
    endpoint: String,
    health: String,
    api_key: String,
    host: String,
    pub max_attempts: u32,
    pub base_backoff: Duration,
}

enum Attempt {
    Done(reqwest::Response),
    Retry(anyhow::Error, Option<Duration>),
}

#[derive(Serialize)]
pub struct BlobItem {
    pub source: &'static str,
    pub path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Serialize)]
struct BlobCheck<'a> {
    host: &'a str,
    items: &'a [BlobItem],
}

#[derive(Deserialize)]
struct BlobCheckResult {
    missing: Vec<String>,
}

impl Shipper {
    pub fn new(server_url: &str, api_key: &str, host: &str) -> Result<Self> {
        let client = reqwest::Client::builder()
            .user_agent(concat!("husk-collector/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(60))
            .build()?;
        Ok(Self {
            client,
            server_url: server_url.to_string(),
            endpoint: format!("{server_url}/telemetry/ingest/events"),
            health: format!("{server_url}/health"),
            api_key: api_key.to_string(),
            host: host.to_string(),
            max_attempts: 6,
            base_backoff: Duration::from_secs(1),
        })
    }

    pub async fn healthy(&self) -> bool {
        matches!(
            self.client.get(&self.health).timeout(Duration::from_secs(3)).send().await,
            Ok(r) if r.status().is_success()
        )
    }

    /// Send one batch, retrying network errors, 429 and 5xx with exponential
    /// backoff. Other 4xx mean the batch itself is wrong and fail at once.
    pub async fn send(&self, events: &[Event]) -> Result<BatchResult> {
        let body = serde_json::to_vec(&Batch {
            host: &self.host,
            collector_version: env!("CARGO_PKG_VERSION"),
            events,
        })?;
        let res = self
            .with_retry(|| {
                self.client
                    .post(&self.endpoint)
                    .header("Content-Type", "application/json")
                    .body(body.clone())
            })
            .await?;
        res.json::<BatchResult>()
            .await
            .context("reading server response")
    }

    /// Of these files, the hashes the server doesn't have yet. The ones it
    /// has are recorded under their paths by the server right away.
    pub async fn missing_blobs(&self, items: &[BlobItem]) -> Result<Vec<String>> {
        let body = serde_json::to_vec(&BlobCheck {
            host: &self.host,
            items,
        })?;
        let url = format!("{}/telemetry/ingest/blobs/check", self.server_url);
        let res = self
            .with_retry(|| {
                self.client
                    .post(&url)
                    .header("Content-Type", "application/json")
                    .body(body.clone())
            })
            .await?;
        Ok(res
            .json::<BlobCheckResult>()
            .await
            .context("reading blob check response")?
            .missing)
    }

    pub async fn upload_blob(&self, item: &BlobItem, bytes: Vec<u8>) -> Result<()> {
        let mut url = reqwest::Url::parse(&format!(
            "{}/telemetry/ingest/blobs/{}",
            self.server_url, item.sha256
        ))?;
        url.query_pairs_mut()
            .append_pair("source", item.source)
            .append_pair("host", &self.host)
            .append_pair("path", &item.path);
        self.with_retry(|| {
            self.client
                .put(url.clone())
                .header("Content-Type", "application/octet-stream")
                .body(bytes.clone())
        })
        .await?;
        Ok(())
    }

    async fn with_retry(
        &self,
        build: impl Fn() -> reqwest::RequestBuilder,
    ) -> Result<reqwest::Response> {
        let mut last_err = anyhow!("no attempts made");
        for attempt in 0..self.max_attempts {
            match self.attempt(build()).await? {
                Attempt::Done(r) => return Ok(r),
                Attempt::Retry(err, wait) => {
                    let backoff = self.base_backoff * 2u32.saturating_pow(attempt);
                    let wait = wait.unwrap_or(backoff).min(Duration::from_secs(60));
                    tracing::warn!("send failed ({err:#}), retrying in {wait:?}");
                    last_err = err;
                    tokio::time::sleep(wait).await;
                }
            }
        }
        Err(last_err.context(format!("giving up after {} attempts", self.max_attempts)))
    }

    async fn attempt(&self, request: reqwest::RequestBuilder) -> Result<Attempt> {
        let res = match request.bearer_auth(&self.api_key).send().await {
            Ok(r) => r,
            Err(e) => return Ok(Attempt::Retry(e.into(), None)),
        };

        let status = res.status();
        if status.is_success() {
            return Ok(Attempt::Done(res));
        }

        let retry_after = res
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .map(Duration::from_secs);
        let text = res.text().await.unwrap_or_default();
        let err = anyhow!(
            "server answered {status}: {}",
            text.chars().take(300).collect::<String>()
        );

        if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
            return Ok(Attempt::Retry(err, retry_after));
        }
        if status == StatusCode::UNAUTHORIZED {
            bail!("API key rejected (401); check HUSK_API_KEY or ~/.husk/credentials.json");
        }
        Err(err)
    }
}
