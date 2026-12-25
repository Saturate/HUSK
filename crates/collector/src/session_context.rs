use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result};
use serde::Deserialize;

use crate::config::Config;
use crate::project::ProjectResolver;

const TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Deserialize)]
struct Reply {
    context: String,
}

/// What recent sessions in the same project ended with, from the first
/// target that gets this project's sessions. Empty when none does.
pub async fn fetch(cfg: &Config, cwd: &Path, session_id: Option<&str>) -> Result<String> {
    if cfg.is_excluded(cwd) {
        return Ok(String::new());
    }
    let project = ProjectResolver::default().resolve(cwd.to_str(), None, None);
    let Some(target) = cfg
        .targets
        .iter()
        .find(|t| t.accepts_path(cwd) && t.accepts_project(project.as_ref()))
    else {
        return Ok(String::new());
    };
    let folder = cwd.file_name().and_then(|n| n.to_str());
    let Some(name) = project
        .as_ref()
        .and_then(|p| p.git_remote.as_deref())
        .or(folder)
    else {
        return Ok(String::new());
    };

    let mut url = reqwest::Url::parse(&format!("{}/telemetry/session-context", target.url))
        .with_context(|| format!("target {} has an invalid URL", target.name))?;
    url.query_pairs_mut().append_pair("project", name);
    if let Some(id) = session_id {
        url.query_pairs_mut().append_pair("session_id", id);
    }
    let reply: Reply = reqwest::Client::builder()
        .timeout(TIMEOUT)
        .build()?
        .get(url)
        .bearer_auth(&target.api_key)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .with_context(|| format!("asking target {} for recent sessions", target.name))?
        .json()
        .await
        .context("reading the server's answer")?;
    Ok(reply.context)
}
