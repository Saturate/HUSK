use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use anyhow::{Context, Result, ensure};
use serde_json::Value;

pub const FILE: &str = "claude-usage.jsonl";

pub fn record(husk_home: &Path, input: &str, now_ms: u64) -> Result<()> {
    let usage: Value = serde_json::from_str(input).context("usage sample is not JSON")?;
    ensure!(usage.is_object(), "usage sample is not a JSON object");
    let mut line = serde_json::to_vec(&serde_json::json!({
        "observed_at": now_ms,
        "usage": usage,
    }))?;
    line.push(b'\n');
    fs::create_dir_all(husk_home)?;
    let path = husk_home.join(FILE);
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut f| f.write_all(&line))
        .with_context(|| format!("writing {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_are_appended_as_one_line_each() {
        let dir = tempfile::tempdir().unwrap();
        record(dir.path(), "{\n\"session_id\":\"a\"}", 10).unwrap();
        record(dir.path(), r#"{"session_id":"b"}"#, 11).unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join(FILE)).unwrap(),
            "{\"observed_at\":10,\"usage\":{\"session_id\":\"a\"}}\n{\"observed_at\":11,\"usage\":{\"session_id\":\"b\"}}\n"
        );
    }

    #[test]
    fn anything_but_a_json_object_is_refused_and_not_written() {
        let dir = tempfile::tempdir().unwrap();
        assert!(record(dir.path(), "not json", 1).is_err());
        assert!(record(dir.path(), "[1]", 1).is_err());
        assert!(!dir.path().join(FILE).exists());
    }
}
