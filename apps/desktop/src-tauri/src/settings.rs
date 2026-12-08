//! Where the app keeps its connection: `<husk home>/desktop.json`, owner-only.
//! The same URL and key also go to `credentials.json`, which husk-collector
//! reads, so the collector ships to the server the app is connected to.

use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// A server elsewhere; the app only runs the collector.
    Remote,
    /// The server runs on this Mac too.
    Local,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stored {
    pub mode: Mode,
    pub url: String,
    pub api_key: String,
}

pub fn husk_home() -> Result<PathBuf> {
    if let Some(home) = std::env::var_os("HUSK_HOME") {
        return Ok(PathBuf::from(home));
    }
    let home = std::env::var_os("HOME").context("HOME is not set")?;
    Ok(PathBuf::from(home).join(".husk"))
}

fn desktop_path(home: &Path) -> PathBuf {
    home.join("desktop.json")
}

pub fn load(home: &Path) -> Result<Option<Stored>> {
    match fs::read_to_string(desktop_path(home)) {
        Ok(text) => Ok(Some(
            serde_json::from_str(&text).context("reading desktop.json")?,
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Owner-only write through a temp file and rename.
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn save(home: &Path, stored: &Stored) -> Result<()> {
    write_private(&desktop_path(home), &serde_json::to_vec_pretty(stored)?)?;
    // Keep whatever else is in credentials.json (extra collector targets).
    let creds_path = home.join("credentials.json");
    let mut creds: serde_json::Map<String, serde_json::Value> = fs::read_to_string(&creds_path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    creds.insert("url".into(), stored.url.clone().into());
    creds.insert("apiKey".into(), stored.api_key.clone().into());
    write_private(&creds_path, &serde_json::to_vec_pretty(&creds)?)
}

pub fn forget(home: &Path) -> Result<()> {
    match fs::remove_file(desktop_path(home)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn saving_keeps_other_credentials_and_is_owner_only() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("credentials.json"),
            r#"{"url":"old","apiKey":"old","targets":{"team":{"apiKey":"t"}}}"#,
        )
        .unwrap();
        let stored = Stored {
            mode: Mode::Remote,
            url: "https://husk.example.com".into(),
            api_key: "husk_new".into(),
        };
        save(dir.path(), &stored).unwrap();

        let creds: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join("credentials.json")).unwrap())
                .unwrap();
        assert_eq!(creds["url"], "https://husk.example.com");
        assert_eq!(creds["apiKey"], "husk_new");
        assert_eq!(creds["targets"]["team"]["apiKey"], "t");
        for name in ["credentials.json", "desktop.json"] {
            let mode = fs::metadata(dir.path().join(name))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "{name}");
        }
        assert_eq!(load(dir.path()).unwrap().unwrap().api_key, "husk_new");
        forget(dir.path()).unwrap();
        assert!(load(dir.path()).unwrap().is_none());
    }
}
