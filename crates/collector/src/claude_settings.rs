//! Point Claude Code's OTel export at the relay. Used by the desktop app directly and
//! by the CLI through `husk-collector claude-settings`, so the rules live in
//! one place.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use reqwest::Url;
use serde::Serialize;
use serde_json::{Map, Value};

/// Claude Code's default: transcripts older than this are deleted.
const DEFAULT_CLEANUP_DAYS: i64 = 30;
const MIN_RETENTION_DAYS: i64 = 365;
pub const LONG_RETENTION_DAYS: i64 = 3650;

const ENDPOINT: &str = "OTEL_EXPORTER_OTLP_ENDPOINT";
const SIGNAL_ENDPOINTS: [&str; 3] = [
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
];

const SIGNAL_PROTOCOLS: [&str; 3] = [
    "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
    "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
    "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
];

const OTEL_ENV: [(&str, &str); 6] = [
    ("CLAUDE_CODE_ENABLE_TELEMETRY", "1"),
    ("OTEL_LOGS_EXPORTER", "otlp"),
    ("OTEL_METRICS_EXPORTER", "otlp"),
    ("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf"),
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
    Ok(crate::config::claude_dir()?.join("settings.json"))
}

fn is_relay(endpoint: &str, relay: &str) -> bool {
    let (Ok(endpoint), Ok(relay)) = (Url::parse(endpoint), Url::parse(relay)) else {
        return false;
    };
    let is_same_host =
        endpoint.host_str() == Some("localhost") || endpoint.host_str() == relay.host_str();
    is_same_host
        && endpoint.scheme() == relay.scheme()
        && endpoint.port_or_known_default() == relay.port_or_known_default()
}

fn is_relay_base(endpoint: &str, relay: &str) -> bool {
    is_relay(endpoint, relay) && Url::parse(endpoint).is_ok_and(|url| url.path() == "/")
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
/// elsewhere or raises retention unless `choices` says so. While OTel goes
/// elsewhere, nothing about it changes: turning on prompt export would send
/// the prompts there.
pub fn plan(current: Value, choices: Choices, path: PathBuf, relay: &str) -> Result<Plan> {
    let Value::Object(mut settings) = current else {
        bail!("Claude Code settings must be a JSON object");
    };
    let mut changes = Vec::new();

    let mut env = match settings.get("env") {
        Some(Value::Object(env)) => env.clone(),
        Some(_) => bail!("settings.env is not an object"),
        None => Map::new(),
    };
    let other_endpoint = std::iter::once(ENDPOINT)
        .chain(SIGNAL_ENDPOINTS)
        .filter_map(|key| env.get(key).and_then(Value::as_str))
        .find(|e| !e.is_empty() && !is_relay(e, relay))
        .map(str::to_string);
    if other_endpoint.is_none() || choices.replace_endpoint {
        for key in SIGNAL_ENDPOINTS.into_iter().chain(SIGNAL_PROTOCOLS) {
            if let Some(old) = env.shift_remove(key) {
                changes.push(format!(
                    "env.{key} removed (was {})",
                    old.as_str().unwrap_or("")
                ));
            }
        }
        let is_set = env
            .get(ENDPOINT)
            .and_then(Value::as_str)
            .is_some_and(|e| is_relay_base(e, relay));
        let endpoint = (!is_set).then_some((ENDPOINT, relay));
        for (key, value) in OTEL_ENV.into_iter().chain(endpoint) {
            let old = env.insert(key.into(), value.into());
            let old = old.as_ref().and_then(Value::as_str);
            if old != Some(value) {
                changes.push(match old {
                    Some(old) if key == ENDPOINT => format!("env.{key}={value} (was {old})"),
                    _ => format!("env.{key}={value}"),
                });
            }
        }
        settings.insert("env".into(), Value::Object(env));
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

pub fn plan_for_this_machine(choices: Choices) -> Result<Plan> {
    let path = settings_path()?;
    let relay = crate::config::relay_listen(&crate::config::husk_home()?)?;
    plan(read(&path)?, choices, path, &format!("http://{relay}"))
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
    crate::files::replace(&plan.path, text.as_bytes())?;
    Ok(backup)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const RELAY_ENDPOINT: &str = "http://127.0.0.1:4318";

    fn plan_of(current: Value, choices: Choices) -> Plan {
        plan(
            current,
            choices,
            PathBuf::from("/x/settings.json"),
            RELAY_ENDPOINT,
        )
        .unwrap()
    }

    #[test]
    fn empty_settings_get_otel_to_the_relay() {
        let p = plan_of(json!({}), Choices::default());
        assert_eq!(
            p.settings["env"]["OTEL_EXPORTER_OTLP_ENDPOINT"],
            RELAY_ENDPOINT
        );
        assert_eq!(p.settings["env"]["OTEL_LOG_TOOL_DETAILS"], "1");
        assert_eq!(p.other_endpoint, None);
        assert_eq!(p.changes.len(), 7);
    }

    #[test]
    fn the_status_line_is_left_alone() {
        let line = json!({ "type": "command", "command": "ccbar", "refreshInterval": 1 });
        let p = plan_of(json!({ "statusLine": line }), Choices::default());
        assert_eq!(p.settings["statusLine"], line);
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
    fn prompts_are_never_turned_on_for_an_endpoint_the_user_keeps() {
        for key in [ENDPOINT, "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"] {
            let current = json!({ "env": {
                key: "https://otel.example.com",
                "OTEL_LOG_USER_PROMPTS": "0",
                "OTEL_EXPORTER_OTLP_PROTOCOL": "grpc",
            } });
            let p = plan_of(current.clone(), Choices::default());
            assert_eq!(p.settings, current, "{key}");
            assert!(p.changes.is_empty(), "{key}");
            assert!(p.other_endpoint.is_some(), "{key}");
            let replace = Choices {
                replace_endpoint: true,
                ..Choices::default()
            };
            let env = &plan_of(current, replace).settings["env"];
            assert_eq!(env[ENDPOINT], RELAY_ENDPOINT);
            assert!(!env.to_string().contains("otel.example.com"), "{key}");
        }
    }

    #[test]
    fn protocols_set_per_signal_do_not_outlive_the_endpoint_they_were_for() {
        for signal in ["LOGS", "METRICS", "TRACES"] {
            let key = format!("OTEL_EXPORTER_OTLP_{signal}_PROTOCOL");
            let current = json!({ "env": { &key: "grpc" } });
            let p = plan_of(current, Choices::default());
            assert!(p.settings["env"].get(&key).is_none(), "{key}");
            assert!(p.changes.iter().any(|c| c.contains(&key)), "{key}");
        }
    }

    #[test]
    fn localhost_on_the_relay_port_is_the_relay() {
        let mut current = plan_of(json!({}), Choices::default()).settings;
        for endpoint in ["http://localhost:4318", "http://LOCALHOST:4318/"] {
            current["env"][ENDPOINT] = endpoint.into();
            let p = plan_of(current.clone(), Choices::default());
            assert_eq!(p.other_endpoint, None, "{endpoint}");
            assert!(p.changes.is_empty(), "{endpoint}: {:?}", p.changes);
        }
        for endpoint in [
            "http://localhost:43180",
            "http://localhost:9999",
            "https://localhost:4318",
            "http://localhost.example.com:4318",
        ] {
            current["env"][ENDPOINT] = endpoint.into();
            let p = plan_of(current.clone(), Choices::default());
            assert_eq!(p.other_endpoint.as_deref(), Some(endpoint));
        }
    }

    #[test]
    fn a_relay_on_another_port_is_recognised() {
        let relay = "http://127.0.0.1:4319";
        let current = json!({ "env": { ENDPOINT: relay } });
        let p = plan(current, Choices::default(), PathBuf::new(), relay).unwrap();
        assert_eq!(p.other_endpoint, None);
        assert_eq!(p.settings["env"][ENDPOINT], relay);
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
            Choices::default(),
            path.clone(),
            RELAY_ENDPOINT,
        )
        .unwrap();
        let backup = apply(&p).unwrap().unwrap();
        assert_eq!(fs::read_to_string(backup).unwrap(), r#"{"model":"opus"}"#);
        let written: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(written["model"], "opus");
        assert_eq!(written["env"]["CLAUDE_CODE_ENABLE_TELEMETRY"], "1");
    }
}
