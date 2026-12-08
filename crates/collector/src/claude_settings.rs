//! Point Claude Code's OTel export at the relay and route its status line
//! through `husk-collector statusline`. Used by the desktop app directly and
//! by the CLI through `husk-collector claude-settings`, so the rules live in
//! one place.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::{Map, Value};

pub const RELAY_ENDPOINT: &str = "http://127.0.0.1:4318";
/// Claude Code's default: transcripts older than this are deleted.
const DEFAULT_CLEANUP_DAYS: i64 = 30;
const MIN_RETENTION_DAYS: i64 = 365;
pub const LONG_RETENTION_DAYS: i64 = 3650;

const OTEL_ENV: [(&str, &str); 7] = [
    ("CLAUDE_CODE_ENABLE_TELEMETRY", "1"),
    ("OTEL_LOGS_EXPORTER", "otlp"),
    ("OTEL_METRICS_EXPORTER", "otlp"),
    ("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf"),
    ("OTEL_EXPORTER_OTLP_ENDPOINT", RELAY_ENDPOINT),
    ("OTEL_LOG_USER_PROMPTS", "1"),
    ("OTEL_LOG_TOOL_DETAILS", "1"),
];

/// Decisions only the user can make; the plan reports when they apply.
#[derive(Debug, Default, Clone, Copy)]
pub struct Choices {
    /// Replace an OTel endpoint the user set to somewhere else.
    pub replace_endpoint: bool,
    /// Raise cleanupPeriodDays to LONG_RETENTION_DAYS when it is under a year.
    pub keep_transcripts: bool,
}

#[derive(Debug, Serialize)]
pub struct Plan {
    #[serde(skip)]
    pub settings: Value,
    /// Human-readable list of what would change; empty when nothing would.
    pub changes: Vec<String>,
    /// An OTel endpoint already set to somewhere other than the relay.
    pub other_endpoint: Option<String>,
    /// cleanupPeriodDays when it would delete transcripts within a year.
    pub short_retention: Option<i64>,
    pub path: PathBuf,
}

pub fn settings_path() -> Result<PathBuf> {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        return Ok(PathBuf::from(dir).join("settings.json"));
    }
    let home = std::env::var_os("HOME").context("HOME is not set")?;
    Ok(PathBuf::from(home).join(".claude").join("settings.json"))
}

pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn read(path: &Path) -> Result<Value> {
    match fs::read_to_string(path) {
        Ok(text) => {
            let value: Value = serde_json::from_str(&text)
                .with_context(|| format!("{} is not valid JSON", path.display()))?;
            if !value.is_object() {
                bail!("{} is not a JSON object", path.display());
            }
            Ok(value)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Object(Map::new())),
        Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
    }
}

/// What would change in `current`. Never replaces an OTel endpoint set
/// elsewhere or raises retention unless `choices` says so.
pub fn plan(current: Value, collector: &Path, choices: Choices, path: PathBuf) -> Result<Plan> {
    let Value::Object(mut settings) = current else {
        bail!("Claude Code settings must be a JSON object");
    };
    let mut changes = Vec::new();

    let mut env = match settings.remove("env") {
        Some(Value::Object(env)) => env,
        Some(_) => bail!("settings.env is not an object"),
        None => Map::new(),
    };
    let other_endpoint = env
        .get("OTEL_EXPORTER_OTLP_ENDPOINT")
        .and_then(Value::as_str)
        .filter(|e| *e != RELAY_ENDPOINT)
        .map(str::to_string);
    for (key, value) in OTEL_ENV {
        if key == "OTEL_EXPORTER_OTLP_ENDPOINT"
            && other_endpoint.is_some()
            && !choices.replace_endpoint
        {
            continue;
        }
        if env.get(key).and_then(Value::as_str) != Some(value) {
            env.insert(key.into(), value.into());
            changes.push(match (key, &other_endpoint) {
                ("OTEL_EXPORTER_OTLP_ENDPOINT", Some(old)) => {
                    format!("env.{key}={value} (was {old})")
                }
                _ => format!("env.{key}={value}"),
            });
        }
    }
    settings.insert("env".into(), Value::Object(env));

    let ours = format!("{} statusline", shell_quote(&collector.to_string_lossy()));
    match settings.get_mut("statusLine") {
        None => {
            settings.insert(
                "statusLine".into(),
                serde_json::json!({ "type": "command", "command": ours }),
            );
            changes.push("statusLine: record rate limits via husk-collector".into());
        }
        Some(Value::Object(line)) => {
            let existing = line
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if !existing.starts_with(&ours) {
                let command = if existing.is_empty() {
                    ours.clone()
                } else {
                    format!("{ours} -- sh -c {}", shell_quote(&existing))
                };
                line.insert("command".into(), command.into());
                changes.push(format!(
                    "statusLine: keep \"{existing}\", recorded via husk-collector"
                ));
            }
        }
        Some(_) => bail!("settings.statusLine is not an object"),
    }

    let days = settings
        .get("cleanupPeriodDays")
        .and_then(Value::as_i64)
        .unwrap_or(DEFAULT_CLEANUP_DAYS);
    let short_retention = (days < MIN_RETENTION_DAYS).then_some(days);
    if short_retention.is_some() && choices.keep_transcripts {
        settings.insert("cleanupPeriodDays".into(), LONG_RETENTION_DAYS.into());
        changes.push(format!("cleanupPeriodDays={LONG_RETENTION_DAYS}"));
    }

    Ok(Plan {
        settings: Value::Object(settings),
        changes,
        other_endpoint,
        short_retention,
        path,
    })
}

pub fn plan_for_this_machine(collector: &Path, choices: Choices) -> Result<Plan> {
    let path = settings_path()?;
    plan(read(&path)?, collector, choices, path)
}

/// Write the plan's settings, keeping the previous file as a timestamped
/// backup. Returns the backup's path when there was a previous file.
pub fn apply(plan: &Plan) -> Result<Option<PathBuf>> {
    if let Some(dir) = plan.path.parent() {
        fs::create_dir_all(dir)?;
    }
    let backup = if plan.path.exists() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let backup = plan
            .path
            .with_extension(format!("json.husk-backup-{stamp}"));
        fs::copy(&plan.path, &backup)?;
        Some(backup)
    } else {
        None
    };
    let mut text = serde_json::to_string_pretty(&plan.settings)?;
    text.push('\n');
    let tmp = plan.path.with_extension("json.husk-tmp");
    fs::write(&tmp, text)?;
    fs::rename(&tmp, &plan.path)?;
    Ok(backup)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const COLLECTOR: &str = "/Users/Me Too/.husk/bin/husk-collector";
    const QUOTED: &str = "'/Users/Me Too/.husk/bin/husk-collector'";

    fn plan_of(current: Value, choices: Choices) -> Plan {
        plan(
            current,
            Path::new(COLLECTOR),
            choices,
            PathBuf::from("/x/settings.json"),
        )
        .unwrap()
    }

    #[test]
    fn empty_settings_get_otel_to_the_relay_and_a_recording_status_line() {
        let p = plan_of(json!({}), Choices::default());
        assert_eq!(
            p.settings["env"]["OTEL_EXPORTER_OTLP_ENDPOINT"],
            RELAY_ENDPOINT
        );
        assert_eq!(p.settings["env"]["OTEL_LOG_TOOL_DETAILS"], "1");
        assert_eq!(
            p.settings["statusLine"]["command"],
            format!("{QUOTED} statusline")
        );
        assert_eq!(p.other_endpoint, None);
        assert_eq!(p.changes.len(), 8);
    }

    #[test]
    fn an_existing_status_line_keeps_running_wrapped() {
        let p = plan_of(
            json!({ "statusLine": { "type": "command", "command": "ccbar --compact 'a b'", "refreshInterval": 1 } }),
            Choices::default(),
        );
        assert_eq!(
            p.settings["statusLine"],
            json!({
                "type": "command",
                "command": format!("{QUOTED} statusline -- sh -c 'ccbar --compact '\\''a b'\\'''"),
                "refreshInterval": 1
            })
        );
    }

    #[test]
    fn a_second_run_changes_nothing() {
        let once = plan_of(
            json!({ "statusLine": { "type": "command", "command": "ccbar" } }),
            Choices::default(),
        );
        let twice = plan_of(once.settings.clone(), Choices::default());
        assert_eq!(twice.settings, once.settings);
        assert!(twice.changes.is_empty());
    }

    #[test]
    fn another_endpoint_is_kept_unless_the_user_chooses_to_replace_it() {
        let current =
            json!({ "env": { "OTEL_EXPORTER_OTLP_ENDPOINT": "https://otel.example.com" } });
        let kept = plan_of(current.clone(), Choices::default());
        assert_eq!(
            kept.other_endpoint.as_deref(),
            Some("https://otel.example.com")
        );
        assert_eq!(
            kept.settings["env"]["OTEL_EXPORTER_OTLP_ENDPOINT"],
            "https://otel.example.com"
        );
        let replaced = plan_of(
            current,
            Choices {
                replace_endpoint: true,
                ..Choices::default()
            },
        );
        assert_eq!(
            replaced.settings["env"]["OTEL_EXPORTER_OTLP_ENDPOINT"],
            RELAY_ENDPOINT
        );
    }

    #[test]
    fn unrelated_settings_keep_their_order_and_retention_only_changes_by_choice() {
        let current =
            json!({ "model": "opus", "env": { "FOO": "bar" }, "cleanupPeriodDays": 30, "zeta": 1 });
        let p = plan_of(current.clone(), Choices::default());
        assert_eq!(p.short_retention, Some(30));
        assert_eq!(p.settings["cleanupPeriodDays"], 30);
        assert_eq!(p.settings["env"]["FOO"], "bar");
        let keys: Vec<&String> = p.settings.as_object().unwrap().keys().collect();
        assert_eq!(keys.first().map(|k| k.as_str()), Some("model"));
        let kept = plan_of(
            current,
            Choices {
                keep_transcripts: true,
                ..Choices::default()
            },
        );
        assert_eq!(kept.settings["cleanupPeriodDays"], LONG_RETENTION_DAYS);
        assert_eq!(
            plan_of(json!({ "cleanupPeriodDays": 365000 }), Choices::default()).short_retention,
            None
        );
    }

    #[test]
    fn apply_backs_up_and_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        fs::write(&path, r#"{"model":"opus"}"#).unwrap();
        let p = plan(
            read(&path).unwrap(),
            Path::new(COLLECTOR),
            Choices::default(),
            path.clone(),
        )
        .unwrap();
        let backup = apply(&p).unwrap().unwrap();
        assert_eq!(fs::read_to_string(backup).unwrap(), r#"{"model":"opus"}"#);
        let written: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(written["model"], "opus");
        assert_eq!(written["env"]["CLAUDE_CODE_ENABLE_TELEMETRY"], "1");
    }
}
