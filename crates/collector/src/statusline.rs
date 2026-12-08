//! `husk-collector statusline [-- <command>]`: Claude Code's status line
//! hook. Records the status JSON (rate limits, session cost, context size)
//! to `<husk home>/statusline.jsonl`, then runs the user's own status line
//! command with the same input and passes its output through.
//!
//! Claude Code calls this about once a second, so it never touches the
//! network: the `run` daemon ships the file like any other session log.
//! A line is only written when the status changed.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};

use anyhow::Result;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const FILE: &str = "statusline.jsonl";

/// Changes on every refresh, so it must not count as a change.
const WALL_CLOCK_FIELDS: [&str; 1] = ["/cost/total_duration_ms"];

/// Append the status to the log unless it equals the last one recorded for
/// its session. Returns whether a line was written.
pub fn record(husk_home: &Path, input: &str, now_ms: u64) -> Result<bool> {
    let Ok(status) = serde_json::from_str::<Value>(input) else {
        return Ok(false);
    };
    let mut comparable = status.clone();
    for pointer in WALL_CLOCK_FIELDS {
        if let Some(v) = comparable.pointer_mut(pointer) {
            *v = Value::Null;
        }
    }
    let digest = hex(&Sha256::digest(serde_json::to_vec(&comparable)?));
    let session = status
        .get("session_id")
        .and_then(Value::as_str)
        .unwrap_or("none");

    let last_dir = husk_home.join("statusline-last");
    let last_path = last_dir.join(&hex(&Sha256::digest(session.as_bytes()))[..16]);
    if fs::read_to_string(&last_path).is_ok_and(|prev| prev == digest) {
        return Ok(false);
    }

    fs::create_dir_all(&last_dir)?;
    let line = serde_json::json!({ "observed_at": now_ms, "status": status });
    let mut bytes = serde_json::to_vec(&line)?;
    bytes.push(b'\n');
    // One write of the whole line with O_APPEND, so concurrent sessions
    // never interleave inside a line.
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(husk_home.join(FILE))?
        .write_all(&bytes)?;
    fs::write(&last_path, digest)?;
    Ok(true)
}

/// Run the wrapped status line command with `input` on stdin; its stdout and
/// stderr go straight to ours.
pub fn passthrough(command: &[String], input: &str) -> ExitCode {
    let Some((program, args)) = command.split_first() else {
        return ExitCode::SUCCESS;
    };
    let child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn();
    let Ok(mut child) = child else {
        return ExitCode::FAILURE;
    };
    if let Some(mut stdin) = child.stdin.take() {
        // A command that exits without reading stdin closes the pipe; that's fine.
        let _ = stdin.write_all(input.as_bytes());
    }
    match child.wait() {
        Ok(status) if status.success() => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    }
}

pub fn husk_home() -> Option<PathBuf> {
    std::env::var_os("HUSK_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".husk")))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(home: &Path) -> Vec<Value> {
        fs::read_to_string(home.join(FILE))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn records_a_status_only_when_it_changes() {
        let dir = tempfile::tempdir().unwrap();
        let s1 = r#"{"session_id":"a","cost":{"total_cost_usd":1.0,"total_duration_ms":1000}}"#;
        let s1_later =
            r#"{"session_id":"a","cost":{"total_cost_usd":1.0,"total_duration_ms":2000}}"#;
        let s2 = r#"{"session_id":"a","cost":{"total_cost_usd":1.5,"total_duration_ms":3000}}"#;
        assert!(record(dir.path(), s1, 10).unwrap());
        assert!(
            !record(dir.path(), s1_later, 11).unwrap(),
            "only the wall clock moved"
        );
        assert!(record(dir.path(), s2, 12).unwrap());

        let got = lines(dir.path());
        assert_eq!(got.len(), 2);
        assert_eq!(got[0]["observed_at"], 10);
        assert_eq!(got[1]["status"]["cost"]["total_cost_usd"], 1.5);
    }

    #[test]
    fn sessions_are_deduplicated_separately() {
        let dir = tempfile::tempdir().unwrap();
        let a = r#"{"session_id":"a","model":{"id":"m"}}"#;
        let b = r#"{"session_id":"b","model":{"id":"m"}}"#;
        assert!(record(dir.path(), a, 1).unwrap());
        assert!(record(dir.path(), b, 2).unwrap());
        assert!(!record(dir.path(), a, 3).unwrap());
        assert_eq!(lines(dir.path()).len(), 2);
    }

    #[test]
    fn input_that_is_not_json_is_not_recorded() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!record(dir.path(), "not json", 1).unwrap());
        assert!(!dir.path().join(FILE).exists());
    }
}
