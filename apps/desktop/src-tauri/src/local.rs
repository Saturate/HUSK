//! "This Mac": run the HUSK server here as a LaunchAgent, laid out the way
//! `husk init` does it (~/.husk/server, port 3000), and connect the app to it
//! with a key it creates itself, so there is no login screen.

use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use sha2::{Digest, Sha256};

pub const LABEL: &str = "io.husk.server";
const GITHUB_REPO: &str = "Saturate/HUSK";
const HEALTH_TIMEOUT: Duration = Duration::from_secs(90);

pub fn port() -> u16 {
    std::env::var("HUSK_LOCAL_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(3000)
}

pub fn url() -> String {
    format!("http://127.0.0.1:{}", port())
}

fn server_dir(home: &Path) -> PathBuf {
    home.join("server")
}

fn bun(home: &Path) -> PathBuf {
    home.join("bin").join("bun")
}

/// HUSK_RELEASE_URL replaces GitHub as the download base (mirrors, testing).
fn asset_url(version: &str, name: &str) -> String {
    let base = std::env::var("HUSK_RELEASE_URL")
        .unwrap_or_else(|_| format!("https://github.com/{GITHUB_REPO}/releases/download"));
    format!("{}/husk/{version}/{name}", base.trim_end_matches('/'))
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
}

fn newest_server_version(releases: Vec<Release>) -> Option<String> {
    releases
        .into_iter()
        .filter(|r| !r.draft && !r.prerelease)
        .filter_map(|r| r.tag_name.strip_prefix("husk/").map(str::to_owned))
        .find(|version| {
            version
                .strip_prefix('v')
                .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
        })
}

/// HUSK_VERSION if set, else the newest server release.
async fn release_version(client: &reqwest::Client) -> Result<String> {
    if let Ok(v) = std::env::var("HUSK_VERSION") {
        return Ok(if v.starts_with('v') {
            v
        } else {
            format!("v{v}")
        });
    }
    let res = client
        .get(format!(
            "https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=100"
        ))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await?;
    if !res.status().is_success() {
        bail!(
            "could not list HUSK releases (GitHub answered {})",
            res.status()
        );
    }
    newest_server_version(res.json().await?).context("HUSK has no server release yet")
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Download `url` only if it matches the `<url>.sha256` published next to it.
pub async fn download_verified(client: &reqwest::Client, url: &str) -> Result<Vec<u8>> {
    let sums = client
        .get(format!("{url}.sha256"))
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let expected = sums
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_string();
    if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("{url}.sha256 is not a sha256 checksum");
    }
    let bytes = client
        .get(url)
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?
        .to_vec();
    let actual = hex(&Sha256::digest(&bytes));
    if actual != expected {
        bail!("checksum mismatch for {url}: expected {expected}, got {actual}");
    }
    Ok(bytes)
}

/// Unpack a server release into ~/.husk/server, replacing an older one.
fn unpack_server(home: &Path, tarball: &[u8], version: &str) -> Result<()> {
    fs::create_dir_all(home)?;
    let staging = home.join(format!(".server-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging)?;
    let tar_path = staging.join("server.tar.gz");
    fs::write(&tar_path, tarball)?;
    let out = Command::new("tar")
        .args(["xzf"])
        .arg(&tar_path)
        .args(["--strip-components=1", "-C"])
        .arg(&staging)
        .output()?;
    fs::remove_file(&tar_path)?;
    if !out.status.success() {
        let _ = fs::remove_dir_all(&staging);
        bail!(
            "unpacking the server failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let target = server_dir(home);
    let _ = fs::remove_dir_all(&target);
    fs::rename(&staging, &target)?;
    // Same file the CLI writes, so `husk status` reports the installed version.
    fs::write(
        home.join("version.json"),
        serde_json::to_vec_pretty(&serde_json::json!({ "version": version }))?,
    )?;
    Ok(())
}

/// The Bun runtime shipped inside HUSK.app, copied out like the collector.
fn install_bun(home: &Path) -> Result<()> {
    let bundled = std::env::current_exe()?.with_file_name("bun");
    let target = bun(home);
    fs::create_dir_all(target.parent().context("bin dir")?)?;
    let tmp = target.with_extension("new");
    fs::copy(&bundled, &tmp).context("copying Bun out of the app")?;
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755))?;
    fs::rename(&tmp, &target)?;
    Ok(())
}

fn install_deps(home: &Path) -> Result<()> {
    let out = Command::new(bun(home))
        .args([
            "install",
            "--frozen-lockfile",
            "--production",
            "--filter",
            "@husk/server",
        ])
        .current_dir(server_dir(home))
        .env("NODE_ENV", "production")
        .output()?;
    if !out.status.success() {
        bail!(
            "installing server dependencies failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

fn xml(s: &Path) -> String {
    s.to_string_lossy()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub fn plist(home: &Path) -> String {
    let data = home.join("data");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>{LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>{bun}</string>
		<string>run</string>
		<string>src/index.ts</string>
	</array>
	<key>WorkingDirectory</key>
	<string>{app}</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HUSK_HOST</key>
		<string>127.0.0.1</string>
		<key>HUSK_PORT</key>
		<string>{port}</string>
		<key>HUSK_DB_PATH</key>
		<string>{db}</string>
		<key>HUSK_RAW_DIR</key>
		<string>{raw}</string>
		<key>HUSK_STORAGE</key>
		<string>sqlite-vec</string>
		<key>HUSK_EMBEDDINGS</key>
		<string>transformers</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>{log}</string>
	<key>StandardErrorPath</key>
	<string>{log}</string>
</dict>
</plist>
"#,
        bun = xml(&bun(home)),
        app = xml(&server_dir(home).join("apps").join("server")),
        port = port(),
        db = xml(&data.join("husk.db")),
        raw = xml(&data.join("raw")),
        log = xml(&home.join("husk.log")),
    )
}

fn plist_path() -> Result<PathBuf> {
    let home = std::env::var_os("HOME").context("HOME is not set")?;
    Ok(PathBuf::from(home)
        .join("Library/LaunchAgents")
        .join(format!("{LABEL}.plist")))
}

fn start_service(home: &Path) -> Result<()> {
    fs::create_dir_all(home.join("data"))?;
    let path = plist_path()?;
    fs::create_dir_all(path.parent().context("LaunchAgents dir")?)?;
    let uid = String::from_utf8_lossy(&Command::new("id").arg("-u").output()?.stdout)
        .trim()
        .to_string();
    let domain = format!("gui/{uid}");
    let p = path.to_string_lossy().to_string();
    if path.exists() {
        let _ = Command::new("launchctl")
            .args(["bootout", &domain, &p])
            .output();
    }
    fs::write(&path, plist(home))?;
    let out = Command::new("launchctl")
        .args(["bootstrap", &domain, &p])
        .output()?;
    if !out.status.success() {
        bail!(
            "launchctl bootstrap failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

pub async fn healthy(client: &reqwest::Client) -> bool {
    matches!(
        client.get(format!("{}/health", url())).timeout(Duration::from_secs(2)).send().await,
        Ok(r) if r.status().is_success()
    )
}

async fn wait_healthy(client: &reqwest::Client) -> Result<()> {
    let deadline = std::time::Instant::now() + HEALTH_TIMEOUT;
    while std::time::Instant::now() < deadline {
        if healthy(client).await {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    bail!("the server did not start; see ~/.husk/husk.log")
}

fn random_secret() -> Result<String> {
    let mut buf = [0u8; 24];
    fs::File::open("/dev/urandom")?.read_exact(&mut buf)?;
    Ok(hex(&buf))
}

fn is_own_service(plist: &str, home: &Path) -> bool {
    plist.contains(&format!(
        "<string>{}</string>",
        xml(&server_dir(home).join("apps").join("server"))
    ))
}

fn saved_admin_password(home: &Path) -> Option<String> {
    let text = fs::read_to_string(home.join("admin.txt")).ok()?;
    let password = text.lines().find_map(|l| l.strip_prefix("password: "))?;
    Some(password.to_string())
}

fn save_admin_password(home: &Path, password: &str) -> Result<()> {
    let mut admin = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(home.join("admin.txt"))?;
    writeln!(admin, "username: admin\npassword: {password}")?;
    Ok(())
}

/// First admin account and a key for the app and collector. The password is
/// kept owner-only in admin.txt for signing in from a browser.
pub async fn create_admin_key(client: &reqwest::Client, base: &str, home: &Path) -> Result<String> {
    let saved = saved_admin_password(home);
    let password = match &saved {
        Some(password) => password.clone(),
        None => {
            let password = random_secret()?;
            save_admin_password(home, &password)?;
            password
        }
    };
    let creds = serde_json::json!({ "username": "admin", "password": password });
    let setup = client
        .post(format!("{base}/setup"))
        .json(&creds)
        .send()
        .await?;
    let has_users = setup.status() == reqwest::StatusCode::FORBIDDEN;
    if has_users && saved.is_none() {
        fs::remove_file(home.join("admin.txt"))?;
        bail!("this server already has users; connect to {base} with an API key instead");
    }
    if !has_users {
        setup.error_for_status()?;
    }

    let login = client
        .post(format!("{base}/api/auth/login"))
        .json(&creds)
        .send()
        .await?;
    let cookie = login
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find_map(|v| {
            v.split(';')
                .next()
                .filter(|c| c.starts_with("husk_session="))
        })
        .map(str::to_string)
        .with_context(|| {
            format!("signing in with admin.txt failed; connect to {base} with an API key instead")
        })?;
    #[derive(Deserialize)]
    struct Created {
        key: String,
    }
    let created: Created = client
        .post(format!("{base}/api/keys"))
        .header("Cookie", cookie)
        .json(&serde_json::json!({ "label": "HUSK app (this Mac)", "scopes": ["ingest", "memory", "app"] }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(created.key)
}

/// Install and start the server on this Mac. Returns the app's API key.
pub async fn setup(
    client: &reqwest::Client,
    home: &Path,
    progress: impl Fn(&str),
) -> Result<String> {
    if healthy(client).await {
        let is_own = fs::read_to_string(plist_path()?).is_ok_and(|p| is_own_service(&p, home));
        if is_own {
            progress("Creating your account");
            return create_admin_key(client, &url(), home).await;
        }
        bail!(
            "a HUSK server already answers on {}; connect to it with an API key instead",
            url()
        );
    }
    progress("Finding the latest HUSK release");
    let version = release_version(client).await?;
    progress("Downloading the server");
    let tarball = download_verified(
        client,
        &asset_url(
            &version,
            &format!("husk-server-{}.tar.gz", version.trim_start_matches('v')),
        ),
    )
    .await?;
    let home_owned = home.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        unpack_server(&home_owned, &tarball, &version)?;
        install_bun(&home_owned)
    })
    .await??;
    progress("Installing the server's dependencies (a few hundred MB)");
    let home_owned = home.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || install_deps(&home_owned)).await??;
    progress("Starting the server");
    start_service(home)?;
    wait_healthy(client).await?;
    progress("Creating your account");
    create_admin_key(client, &url(), home).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_agent_runs_bun_from_husk_home_on_its_data_dir() {
        let p = plist(Path::new("/Users/me/.husk"));
        assert!(p.contains("<string>/Users/me/.husk/bin/bun</string>\n\t\t<string>run</string>"));
        assert!(p.contains("<string>/Users/me/.husk/server/apps/server</string>"));
        assert!(p.contains("<string>/Users/me/.husk/data/husk.db</string>"));
        assert!(p.contains(&format!("<string>{}</string>", port())));
        assert!(p.contains("<key>HUSK_HOST</key>\n\t\t<string>127.0.0.1</string>"));
        assert!(is_own_service(&p, Path::new("/Users/me/.husk")));
        assert!(!is_own_service(&p, Path::new("/Users/me/.husk/other")));
    }

    #[test]
    fn cli_releases_drafts_and_prereleases_are_not_the_server() {
        let releases: Vec<Release> = serde_json::from_str(
            r#"[{"tag_name":"cli/v0.3.0","draft":false,"prerelease":false},
                {"tag_name":"husk/v2.0.0","draft":true,"prerelease":false},
                {"tag_name":"husk/v2.0.0-rc.1","draft":false,"prerelease":true},
                {"tag_name":"husk/v1.2.0","draft":false,"prerelease":false},
                {"tag_name":"husk/v1.1.0","draft":false,"prerelease":false}]"#,
        )
        .unwrap();
        assert_eq!(newest_server_version(releases).as_deref(), Some("v1.2.0"));
    }

    fn answer(responses: Vec<&'static str>) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for response in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0u8; 4096];
                let _ = stream.read(&mut request).unwrap();
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        base
    }

    const FORBIDDEN: &str =
        "HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
    const LOGGED_IN: &str = "HTTP/1.1 200 OK\r\nset-cookie: husk_session=s; Path=/\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
    const KEY: &str = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 16\r\nconnection: close\r\n\r\n{\"key\":\"husk_k\"}";

    #[test]
    fn an_interrupted_setup_continues_with_the_saved_password() {
        let dir = tempfile::tempdir().unwrap();
        save_admin_password(dir.path(), "pw").unwrap();
        let base = answer(vec![FORBIDDEN, LOGGED_IN, KEY]);
        let client = reqwest::Client::new();
        let key = tauri::async_runtime::block_on(create_admin_key(&client, &base, dir.path()));
        assert_eq!(key.unwrap(), "husk_k");
        assert_eq!(saved_admin_password(dir.path()).as_deref(), Some("pw"));
    }

    #[test]
    fn a_server_with_other_users_leaves_no_password_behind() {
        let dir = tempfile::tempdir().unwrap();
        let base = answer(vec![FORBIDDEN]);
        let client = reqwest::Client::new();
        let key = tauri::async_runtime::block_on(create_admin_key(&client, &base, dir.path()));
        assert!(key.unwrap_err().to_string().contains("already has users"));
        assert!(!dir.path().join("admin.txt").exists());
    }

    /// Installs a real server LaunchAgent: run by hand with HUSK_HOME,
    /// HUSK_LOCAL_PORT, HUSK_RELEASE_URL and HUSK_VERSION pointing at scratch
    /// values, then unload io.husk.server afterwards.
    #[test]
    #[ignore = "downloads, installs a LaunchAgent and starts a server"]
    fn sets_up_a_working_server_on_this_mac() {
        let home = PathBuf::from(std::env::var("HUSK_HOME").expect("HUSK_HOME"));
        let exe_dir = std::env::current_exe().unwrap();
        let bundled_bun = std::env::var("HUSK_TEST_BUN").expect("HUSK_TEST_BUN");
        fs::copy(bundled_bun, exe_dir.with_file_name("bun")).unwrap();
        let client = reqwest::Client::new();
        let key =
            tauri::async_runtime::block_on(setup(&client, &home, |step| eprintln!("step: {step}")))
                .unwrap();
        assert!(key.starts_with("husk_"));
        assert!(tauri::async_runtime::block_on(healthy(&client)));
        println!("KEY={key}");
    }

    #[test]
    fn unpacking_replaces_the_previous_server() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src/husk-server/apps/server/src");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("index.ts"), "new").unwrap();
        let tgz = dir.path().join("s.tar.gz");
        assert!(
            Command::new("tar")
                .args(["czf"])
                .arg(&tgz)
                .args(["-C"])
                .arg(dir.path().join("src"))
                .arg("husk-server")
                .status()
                .unwrap()
                .success()
        );
        let home = dir.path().join("home");
        fs::create_dir_all(home.join("server/stale")).unwrap();
        unpack_server(&home, &fs::read(&tgz).unwrap(), "v1.0.0").unwrap();
        assert_eq!(
            fs::read_to_string(home.join("server/apps/server/src/index.ts")).unwrap(),
            "new"
        );
        assert!(!home.join("server/stale").exists());
        assert!(
            fs::read_to_string(home.join("version.json"))
                .unwrap()
                .contains("v1.0.0")
        );
    }
}
