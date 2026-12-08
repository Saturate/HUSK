//! Install and control husk-collector as a per-user LaunchAgent. The binary
//! is copied out of the app bundle to `<husk home>/bin`, where the CLI puts it
//! too, so the agent keeps working if the app is moved or removed.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use husk_collector::collect::load_target_state;
use husk_collector::sources::{self, FileSource};
use husk_collector::status::source_status;
use serde::Serialize;

pub const LABEL: &str = "io.husk.collector";

/// The tools the collector knows, in the order the app lists them.
const TOOLS: [(&str, &str); 4] = [
    ("claude-code", "Claude Code"),
    ("codex", "Codex"),
    ("opencode", "OpenCode"),
    ("pi", "pi"),
];

#[derive(Serialize)]
pub struct Tool {
    name: &'static str,
    label: &'static str,
    /// The tool's session store exists on this Mac.
    detected: bool,
    enabled: bool,
    files: u64,
    files_pending: u64,
}

#[derive(Serialize)]
pub struct Status {
    installed: bool,
    running: bool,
    tools: Vec<Tool>,
    spool_bytes: u64,
    log_path: PathBuf,
}

fn plist_path() -> Result<PathBuf> {
    let home = std::env::var_os("HOME").context("HOME is not set")?;
    Ok(PathBuf::from(home)
        .join("Library/LaunchAgents")
        .join(format!("{LABEL}.plist")))
}

pub fn installed_binary(husk_home: &Path) -> PathBuf {
    husk_home.join("bin").join("husk-collector")
}

/// The copy shipped inside HUSK.app, next to the app's own executable.
fn bundled_binary() -> Result<PathBuf> {
    let exe = std::env::current_exe().context("locating the app")?;
    Ok(exe.with_file_name("husk-collector"))
}

fn uid() -> Result<String> {
    let out = Command::new("id").arg("-u").output()?;
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub fn plist(husk_home: &Path) -> String {
    let bin = xml_escape(&installed_binary(husk_home).to_string_lossy());
    let home = xml_escape(&husk_home.to_string_lossy());
    let log = xml_escape(&husk_home.join("collector.log").to_string_lossy());
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>{LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>{bin}</string>
		<string>run</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HUSK_HOME</key>
		<string>{home}</string>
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
"#
    )
}

fn launchctl(args: &[&str]) -> Result<std::process::Output> {
    Ok(Command::new("launchctl").args(args).output()?)
}

/// Copy the bundled binary out and (re)load the LaunchAgent.
pub fn install(husk_home: &Path) -> Result<()> {
    let target = installed_binary(husk_home);
    fs::create_dir_all(target.parent().context("bin dir")?)?;
    let tmp = target.with_extension("new");
    fs::copy(bundled_binary()?, &tmp).context("copying husk-collector out of the app")?;
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755))?;
    fs::rename(&tmp, &target)?;

    let plist_path = plist_path()?;
    fs::create_dir_all(plist_path.parent().context("LaunchAgents dir")?)?;
    let domain = format!("gui/{}", uid()?);
    let path = plist_path.to_string_lossy().to_string();
    if plist_path.exists() {
        let _ = launchctl(&["bootout", &domain, &path]);
    }
    fs::write(&plist_path, plist(husk_home))?;
    let out = launchctl(&["bootstrap", &domain, &path])?;
    if !out.status.success() {
        bail!(
            "launchctl bootstrap failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

pub fn uninstall() -> Result<()> {
    let plist_path = plist_path()?;
    if plist_path.exists() {
        let domain = format!("gui/{}", uid()?);
        let _ = launchctl(&["bootout", &domain, &plist_path.to_string_lossy()]);
        fs::remove_file(&plist_path)?;
    }
    Ok(())
}

fn restart() -> Result<()> {
    let target = format!("gui/{}/{LABEL}", uid()?);
    launchctl(&["kickstart", "-k", &target])?;
    Ok(())
}

fn running() -> bool {
    let Ok(uid) = uid() else { return false };
    launchctl(&["print", &format!("gui/{uid}/{LABEL}")])
        .map(|o| {
            o.status.success() && String::from_utf8_lossy(&o.stdout).contains("state = running")
        })
        .unwrap_or(false)
}

fn dir_size(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_size(&e.path()),
            Ok(_) => e.metadata().map(|m| m.len()).unwrap_or(0),
            Err(_) => 0,
        })
        .sum()
}

pub fn status(husk_home: &Path) -> Result<Status> {
    let cfg = husk_collector::config::load(None)?;
    let target = cfg
        .targets
        .first()
        .context("no collector target configured")?;
    let state = load_target_state(&cfg, target)?;
    let file_sources: Vec<Box<dyn FileSource>> = sources::enabled_sources(&cfg);

    let tools = TOOLS
        .iter()
        .map(|&(name, label)| {
            let detected = match name {
                "claude-code" => cfg.claude_dir.join("projects").is_dir(),
                "codex" => cfg.codex_dir.is_dir(),
                "pi" => cfg.pi_store.root().is_dir(),
                _ => cfg.opencode_db.is_file(),
            };
            let (mut files, mut files_pending) = (0, 0);
            for source in file_sources.iter().filter(|s| s.name() == name) {
                if let Ok(s) = source_status(source.as_ref(), &cfg, target, &state) {
                    files += s.files;
                    files_pending += s.files_pending;
                }
            }
            Tool {
                name,
                label,
                detected,
                enabled: cfg.source_enabled(name),
                files,
                files_pending,
            }
        })
        .collect();

    let installed = plist_path()?.exists() && installed_binary(husk_home).exists();
    Ok(Status {
        installed,
        running: installed && running(),
        tools,
        spool_bytes: dir_size(&husk_home.join("targets")),
        log_path: husk_home.join("collector.log"),
    })
}

/// Turn one tool on or off in husk.toml `[collector] sources`, then restart
/// the collector so it takes effect.
pub fn set_tool(husk_home: &Path, name: &str, enabled: bool) -> Result<()> {
    if !TOOLS.iter().any(|(n, _)| *n == name) {
        bail!("unknown tool {name}");
    }
    let cfg = husk_collector::config::load(None)?;
    let mut sources: Vec<String> = TOOLS
        .iter()
        .map(|(n, _)| n.to_string())
        .filter(|n| {
            if n == name {
                enabled
            } else {
                cfg.source_enabled(n)
            }
        })
        .collect();
    sources.dedup();

    let path = husk_home.join("husk.toml");
    let mut doc: toml::Table = match fs::read_to_string(&path) {
        Ok(text) => text.parse().context("parsing husk.toml")?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => toml::Table::new(),
        Err(e) => return Err(e.into()),
    };
    let collector = doc
        .entry("collector")
        .or_insert_with(|| toml::Value::Table(toml::Table::new()));
    let Some(table) = collector.as_table_mut() else {
        bail!("[collector] in husk.toml is not a table");
    };
    table.insert(
        "sources".into(),
        toml::Value::Array(sources.into_iter().map(toml::Value::String).collect()),
    );
    fs::write(&path, toml::to_string_pretty(&doc)?)?;
    if plist_path()?.exists() {
        restart()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turning_a_tool_off_rewrites_only_the_collector_sources() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("husk.toml"),
            "[server]\nport = 3000\n\n[collector]\nserver_url = \"http://127.0.0.1:3000\"\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("credentials.json"),
            r#"{"url":"http://127.0.0.1:3000","apiKey":"husk_x"}"#,
        )
        .unwrap();
        // SAFETY: single-threaded within this test; no other test reads HUSK_HOME.
        unsafe { std::env::set_var("HUSK_HOME", dir.path()) };
        set_tool(dir.path(), "codex", false).unwrap();
        let doc: toml::Table = fs::read_to_string(dir.path().join("husk.toml"))
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(doc["server"]["port"].as_integer(), Some(3000));
        assert_eq!(
            doc["collector"]["server_url"].as_str(),
            Some("http://127.0.0.1:3000")
        );
        let sources: Vec<&str> = doc["collector"]["sources"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(toml::Value::as_str)
            .collect();
        assert_eq!(sources, ["claude-code", "opencode", "pi"]);
        assert!(set_tool(dir.path(), "cursor", true).is_err());
    }

    #[test]
    fn the_agent_runs_the_copied_binary_with_husk_home_pinned() {
        let p = plist(Path::new("/Users/me/.husk"));
        assert!(p.contains(
            "<string>/Users/me/.husk/bin/husk-collector</string>\n\t\t<string>run</string>"
        ));
        assert!(p.contains("<key>HUSK_HOME</key>\n\t\t<string>/Users/me/.husk</string>"));
        assert!(p.contains("<key>KeepAlive</key>\n\t<true/>"));
    }
}
