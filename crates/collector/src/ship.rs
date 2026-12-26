use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};

use crate::project::Project;
use crate::skills::Skill;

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

/// Space between requests to one server. Its ingest limit is 6000 requests a
/// minute per client (100/s); a first backfill uploads thousands of small
/// side files back to back and would otherwise hit it and wait out a 429.
pub const MIN_REQUEST_GAP: Duration = Duration::from_millis(12);

pub struct Shipper {
    client: reqwest::Client,
    server_url: String,
    endpoint: String,
    health: String,
    api_key: String,
    host: String,
    pub max_attempts: u32,
    pub base_backoff: Duration,
    /// When the next request may start (see MIN_REQUEST_GAP).
    next_slot: Mutex<Option<Instant>>,
}

enum Attempt {
    Done(reqwest::Response),
    Retry(anyhow::Error, Option<Duration>),
}

#[derive(Serialize)]
pub struct BlobItem {
    pub source: String,
    pub path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Serialize)]
struct BlobCheck<'a> {
    host: &'a str,
    items: &'a [BlobItem],
}

#[derive(Serialize)]
struct SkillInventory<'a> {
    host: &'a str,
    skills: &'a [Skill],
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
            next_slot: Mutex::new(None),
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

    /// Replaces what the server knows about this machine's skills.
    pub async fn send_skills(&self, skills: &[Skill]) -> Result<()> {
        let body = serde_json::to_vec(&SkillInventory {
            host: &self.host,
            skills,
        })?;
        let url = format!("{}/telemetry/ingest/skills", self.server_url);
        self.with_retry(|| {
            self.client
                .post(&url)
                .header("Content-Type", "application/json")
                .body(body.clone())
        })
        .await?;
        Ok(())
    }

    pub async fn upload_blob(&self, item: &BlobItem, bytes: Vec<u8>) -> Result<()> {
        let mut url = reqwest::Url::parse(&format!(
            "{}/telemetry/ingest/blobs/{}",
            self.server_url, item.sha256
        ))?;
        url.query_pairs_mut()
            .append_pair("source", &item.source)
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

    /// Wait until MIN_REQUEST_GAP has passed since the previous request.
    async fn pace(&self) {
        let wait = {
            let mut slot = self.next_slot.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            let start = slot.filter(|t| *t > now).unwrap_or(now);
            *slot = Some(start + MIN_REQUEST_GAP);
            start - now
        };
        if !wait.is_zero() {
            tokio::time::sleep(wait).await;
        }
    }

    async fn with_retry(
        &self,
        build: impl Fn() -> reqwest::RequestBuilder,
    ) -> Result<reqwest::Response> {
        let mut last_err = anyhow!("no attempts made");
        for attempt in 0..self.max_attempts {
            self.pace().await;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn requests_are_spaced_to_stay_under_the_server_rate_limit() {
        let shipper = Shipper::new("http://127.0.0.1:9", "husk_x", "h").unwrap();
        let start = Instant::now();
        for _ in 0..6 {
            shipper.pace().await;
        }
        assert!(start.elapsed() >= MIN_REQUEST_GAP * 5);
        let per_minute = Duration::from_secs(60).as_millis() / MIN_REQUEST_GAP.as_millis();
        assert!(per_minute < 6000, "{per_minute} requests a minute");
    }
}
