use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Deserialize;

/// Server body cap is 16 MB; staying well under leaves room for JSON escaping.
pub const DEFAULT_MAX_BATCH_BYTES: usize = 4 * 1024 * 1024;
/// Bounds disk use while the server is down for a long time.
pub const DEFAULT_SPOOL_MAX_BYTES: u64 = 512 * 1024 * 1024;
/// The standard OTLP/HTTP port, so tools' default endpoint works.
pub const DEFAULT_RELAY_LISTEN: &str = "127.0.0.1:4318";

#[derive(Debug, Clone)]
pub struct Config {
    pub server_url: String,
    pub api_key: String,
    pub host: String,
    /// `~/.husk`: credentials, husk.toml, cursor state.
    pub husk_home: PathBuf,
    /// `~/.claude`
    pub claude_dir: PathBuf,
    pub sources: Vec<String>,
    pub exclude_paths: Vec<PathBuf>,
    pub max_batch_bytes: usize,
    pub spool_max_bytes: u64,
    pub relay_listen: std::net::SocketAddr,
}

impl Config {
    pub fn state_path(&self) -> PathBuf {
        self.husk_home.join("collector-state.json")
    }

    pub fn source_enabled(&self, name: &str) -> bool {
        self.sources.iter().any(|s| s == name)
    }

    pub fn is_excluded(&self, path: &Path) -> bool {
        self.exclude_paths.iter().any(|p| path.starts_with(p))
    }
}

#[derive(Deserialize, Default)]
struct FileConfig {
    collector: Option<CollectorSection>,
}

#[derive(Deserialize, Default)]
struct CollectorSection {
    server_url: Option<String>,
    host: Option<String>,
    sources: Option<Vec<String>>,
    exclude_paths: Option<Vec<String>>,
    max_batch_bytes: Option<usize>,
    spool_max_bytes: Option<u64>,
    relay_listen: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credentials {
    url: Option<String>,
    api_key: Option<String>,
}

fn home_dir() -> Result<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .context("HOME is not set")
}

fn expand_tilde(raw: &str, home: &Path) -> PathBuf {
    match raw.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => PathBuf::from(raw),
    }
}

fn system_hostname() -> String {
    std::process::Command::new("hostname")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown-host".to_string())
}

/// Precedence: env vars, then `~/.husk/husk.toml` `[collector]`, then
/// `~/.husk/credentials.json`. The API key is never read from husk.toml.
pub fn load(server_url_override: Option<String>) -> Result<Config> {
    let home = home_dir()?;
    let husk_home = std::env::var_os("HUSK_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".husk"));
    let claude_dir = std::env::var_os("HUSK_CLAUDE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".claude"));

    let toml_path = husk_home.join("husk.toml");
    let file: FileConfig = match std::fs::read_to_string(&toml_path) {
        Ok(text) => {
            toml::from_str(&text).with_context(|| format!("parsing {}", toml_path.display()))?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => FileConfig::default(),
        Err(e) => return Err(e).with_context(|| format!("reading {}", toml_path.display())),
    };
    let section = file.collector.unwrap_or_default();

    let creds_path = husk_home.join("credentials.json");
    let creds: Option<Credentials> = match std::fs::read_to_string(&creds_path) {
        Ok(text) => Some(
            serde_json::from_str(&text)
                .with_context(|| format!("parsing {}", creds_path.display()))?,
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e).with_context(|| format!("reading {}", creds_path.display())),
    };

    let server_url = server_url_override
        .or_else(|| std::env::var("HUSK_URL").ok())
        .or(section.server_url)
        .or_else(|| creds.as_ref().and_then(|c| c.url.clone()))
        .context("no server URL: set HUSK_URL, [collector] server_url, or run `husk init`")?;
    let api_key = std::env::var("HUSK_API_KEY")
        .ok()
        .or_else(|| creds.as_ref().and_then(|c| c.api_key.clone()))
        .context("no API key: set HUSK_API_KEY or run `husk init`")?;
    if !api_key.starts_with("husk_") {
        bail!("API key does not look like a HUSK key (expected husk_ prefix)");
    }

    let relay_listen: std::net::SocketAddr = section
        .relay_listen
        .as_deref()
        .unwrap_or(DEFAULT_RELAY_LISTEN)
        .parse()
        .context("[collector] relay_listen must be host:port")?;

    let host = section.host.unwrap_or_else(system_hostname);
    // The server refuses longer host names; fail here, not on every batch.
    // Counted in UTF-16 units, as the server's validator does.
    if host.is_empty() || host.encode_utf16().count() > 256 {
        bail!("[collector] host must be 1-256 characters");
    }
    let max_batch_bytes = section.max_batch_bytes.unwrap_or(DEFAULT_MAX_BATCH_BYTES);
    // The server caps a request at 16 MB and JSON escaping can double a line.
    if !(64 * 1024..=8 * 1024 * 1024).contains(&max_batch_bytes) {
        bail!("[collector] max_batch_bytes must be between 64 KiB and 8 MiB");
    }
    // The relay sends with the user's API key, so it only ever serves this machine.
    // Exactly the addresses the relay's Host check accepts.
    let loopback: [std::net::IpAddr; 2] = [
        std::net::Ipv4Addr::LOCALHOST.into(),
        std::net::Ipv6Addr::LOCALHOST.into(),
    ];
    if !loopback.contains(&relay_listen.ip()) {
        bail!("[collector] relay_listen must be 127.0.0.1 or [::1]");
    }

    Ok(Config {
        server_url: server_url.trim_end_matches('/').to_string(),
        api_key,
        host,
        husk_home,
        claude_dir,
        sources: section
            .sources
            .unwrap_or_else(|| vec!["claude-code".to_string()]),
        exclude_paths: section
            .exclude_paths
            .unwrap_or_default()
            .iter()
            .map(|p| expand_tilde(p, &home))
            .collect(),
        max_batch_bytes,
        spool_max_bytes: section.spool_max_bytes.unwrap_or(DEFAULT_SPOOL_MAX_BYTES),
        relay_listen,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tilde_expands_to_home() {
        let home = Path::new("/Users/me");
        assert_eq!(
            expand_tilde("~/code/secret", home),
            PathBuf::from("/Users/me/code/secret")
        );
        assert_eq!(expand_tilde("/abs", home), PathBuf::from("/abs"));
    }

    #[test]
    fn exclusion_matches_path_prefixes_only() {
        let cfg = Config {
            server_url: "http://x".into(),
            api_key: "husk_x".into(),
            host: "h".into(),
            husk_home: "/tmp/h".into(),
            claude_dir: "/tmp/c".into(),
            sources: vec![],
            exclude_paths: vec!["/Users/me/code/secret".into()],
            max_batch_bytes: 1,
            spool_max_bytes: 1,
            relay_listen: DEFAULT_RELAY_LISTEN.parse().unwrap(),
        };
        assert!(cfg.is_excluded(Path::new("/Users/me/code/secret/a.jsonl")));
        assert!(!cfg.is_excluded(Path::new("/Users/me/code/secret-other/a.jsonl")));
    }
}
