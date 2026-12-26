//! Where the app keeps its connection: `<husk home>/desktop.json`, owner-only.
//! The same URL and key also go to `credentials.json`, which husk-collector
//! reads, so the collector ships to the server the app is connected to.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use husk_collector::{config, config_file, files};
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
    if path.exists() {
        fs::set_permissions(path, fs::Permissions::from_mode(files::OWNER_ONLY))?;
    }
    files::replace(path, bytes)
}

fn read_optional(path: &Path) -> Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
    }
}

pub fn save(home: &Path, stored: &Stored) -> Result<()> {
    // Keep whatever else is in credentials.json (extra collector targets).
    let creds_path = home.join("credentials.json");
    let mut creds: serde_json::Map<String, serde_json::Value> = match read_optional(&creds_path)? {
        Some(text) => serde_json::from_str(&text)
            .with_context(|| format!("{} is not valid JSON; fix it first", creds_path.display()))?,
        None => serde_json::Map::new(),
    };
    creds.insert("url".into(), stored.url.clone().into());
    creds.insert("apiKey".into(), stored.api_key.clone().into());
    if let Some(targets) = creds.get_mut("targets").and_then(|t| t.as_object_mut()) {
        targets.remove(config::DEFAULT_TARGET);
    }

    let config_before = read_optional(&home.join("husk.toml"))?;
    config_file::point_server(home, &stored.url)?;
    if let Err(e) = write_private(&creds_path, &serde_json::to_vec_pretty(&creds)?) {
        if let Some(text) = config_before {
            files::replace(&home.join("husk.toml"), text.as_bytes())?;
        }
        return Err(e);
    }
    write_private(&desktop_path(home), &serde_json::to_vec_pretty(stored)?)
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

    fn stored(url: &str) -> Stored {
        Stored {
            mode: Mode::Remote,
            url: url.into(),
            api_key: "husk_new".into(),
        }
    }

    #[test]
    fn unparsable_credentials_are_left_as_they_were() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.json");
        let text = r#"{"targets":{"team":{"apiKey":"t"}},}"#;
        fs::write(&path, text).unwrap();
        assert!(save(dir.path(), &stored("https://new")).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        assert!(load(dir.path()).unwrap().is_none());
    }

    #[test]
    fn a_new_key_never_goes_to_the_server_husk_toml_named_before() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("husk.toml");
        fs::write(
            &path,
            "# mine\n[collector]\nserver_url = \"https://old\" \nhost = \"mac\" # keep\n",
        )
        .unwrap();
        save(dir.path(), &stored("https://new")).unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "# mine\n[collector]\nserver_url = \"https://new\" \nhost = \"mac\" # keep\n"
        );

        fs::write(
            &path,
            "[[collector.targets]]\nname = \"default\"\nurl = \"https://old\"\n\n[[collector.targets]]\nname = \"team\"\nurl = \"https://team\"\n",
        )
        .unwrap();
        save(dir.path(), &stored("https://new")).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("https://old"), "{text}");
        assert!(text.contains("https://new") && text.contains("https://team"));
    }

    #[test]
    fn an_inline_target_and_its_own_key_change_together() {
        let dir = tempfile::tempdir().unwrap();
        let toml = dir.path().join("husk.toml");
        let creds = dir.path().join("credentials.json");
        fs::write(
            &toml,
            "[collector]\ntargets = [{ name = \"default\", url = \"https://old\" }, { name = \"team\", url = \"https://team\" }]\n",
        )
        .unwrap();
        fs::write(
            &creds,
            r#"{"targets":{"default":{"apiKey":"husk_old"},"team":{"apiKey":"husk_team"}}}"#,
        )
        .unwrap();
        save(dir.path(), &stored("https://new")).unwrap();
        let text = fs::read_to_string(&toml).unwrap();
        assert!(!text.contains("https://old"), "{text}");
        assert!(text.contains("https://new") && text.contains("https://team"));
        let text = fs::read_to_string(&creds).unwrap();
        assert!(!text.contains("husk_old"), "{text}");
        assert!(text.contains("husk_new") && text.contains("husk_team"));
    }

    #[test]
    fn cursors_from_before_the_switch_stay_with_the_old_server() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("targets/default");
        fs::create_dir_all(&base).unwrap();
        fs::write(base.join("state.json"), "{}").unwrap();
        fs::write(
            dir.path().join("credentials.json"),
            r#"{"url":"https://old","apiKey":"husk_old"}"#,
        )
        .unwrap();
        save(dir.path(), &stored("https://new")).unwrap();
        assert_eq!(
            fs::read_to_string(base.join("server-url")).unwrap(),
            "https://old"
        );
    }
}
