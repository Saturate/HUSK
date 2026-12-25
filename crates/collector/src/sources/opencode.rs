//! opencode 2.x keeps sessions in SQLite (`opencode.db`): one `session_v2`
//! row per session and its messages in `session_message`, ordered by `seq`.
//! Each session is its own stream, cursor = next `seq`.
//!
//! Assistant rows are updated in place while a reply streams, so a stream
//! stops at an assistant row that hasn't completed: it is picked up whole on a
//! later pass. A row that never completes (opencode died mid-reply) is sent
//! anyway once it hasn't changed for `STALE_AFTER_MS`.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags, params};

/// After this long without an update, an unfinished reply is sent as it is.
pub const STALE_AFTER_MS: i64 = 10 * 60 * 1000;

pub struct Stream {
    pub session_id: String,
    pub directory: Option<String>,
}

pub struct Row {
    /// `seq` within the session.
    pub offset: u64,
    /// JSON line sent to the server.
    pub line: String,
}

pub struct OpenCode {
    db_path: PathBuf,
}

impl OpenCode {
    pub fn new(db_path: PathBuf) -> Self {
        Self { db_path }
    }

    pub fn name(&self) -> &'static str {
        "opencode"
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// Open read-only for one pass and close afterwards, so the collector
    /// never holds the database between passes. None when opencode isn't
    /// installed (no database).
    pub fn open(&self) -> Result<Option<Connection>> {
        if !self.db_path.exists() {
            return Ok(None);
        }
        let conn = Connection::open_with_flags(
            &self.db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .with_context(|| format!("opening {}", self.db_path.display()))?;
        conn.busy_timeout(Duration::from_secs(2))?;
        // Pre-2.0 databases have no session_v2 table.
        let has_v2: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_v2')",
            [],
            |r| r.get(0),
        )?;
        Ok(has_v2.then_some(conn))
    }

    /// Every session, or those with a message updated since `since`.
    pub fn streams(&self, conn: &Connection, since: Option<SystemTime>) -> Result<Vec<Stream>> {
        let since_ms = since
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .and_then(|d| i64::try_from(d.as_millis()).ok());
        let mut stmt = conn.prepare(
            "SELECT id, directory FROM session_v2 s
             WHERE ?1 IS NULL OR EXISTS (
               SELECT 1 FROM session_message m WHERE m.session_id = s.id AND m.time_updated >= ?1)
             ORDER BY time_created, id",
        )?;
        let rows = stmt.query_map([since_ms], |r| {
            Ok(Stream {
                session_id: r.get(0)?,
                directory: r.get(1)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(Into::into)
    }

    /// Rows with `seq >= from`, in order, up to `limit`, stopping before an
    /// assistant reply that is still being written.
    pub fn read(
        &self,
        conn: &Connection,
        session_id: &str,
        from: u64,
        limit: usize,
    ) -> Result<Vec<Row>> {
        let now_ms = i64::try_from(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
        )
        .unwrap_or(i64::MAX);
        let mut stmt = conn.prepare(
            "SELECT id, type, seq, time_created, time_updated, data,
                    json_extract(data, '$.time.completed') IS NOT NULL
             FROM session_message WHERE session_id = ?1 AND seq >= ?2 ORDER BY seq LIMIT ?3",
        )?;
        let from = i64::try_from(from).unwrap_or(i64::MAX);
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let mut rows = stmt.query(params![session_id, from, limit])?;
        let mut out = Vec::new();
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let kind: String = r.get(1)?;
            let seq: i64 = r.get(2)?;
            let created: i64 = r.get(3)?;
            let updated: i64 = r.get(4)?;
            let data: String = r.get(5)?;
            let completed: bool = r.get(6)?;
            if kind == "assistant" && !completed && now_ms - updated < STALE_AFTER_MS {
                break;
            }
            let data_value: serde_json::Value =
                serde_json::from_str(&data).unwrap_or(serde_json::Value::String(data));
            let line = serde_json::json!({
                "session_id": session_id,
                "id": id,
                "type": kind,
                "seq": seq,
                "time_created": created,
                "time_updated": updated,
                "data": data_value,
            });
            out.push(Row {
                offset: u64::try_from(seq).unwrap_or(0),
                line: line.to_string(),
            });
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("opencode.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL);
             CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
               seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
             INSERT INTO session_v2 VALUES ('ses_a', '/w/a', 1), ('ses_b', '/w/b', 2);",
        )
        .unwrap();
        (dir, path)
    }

    fn insert(
        path: &Path,
        id: &str,
        session: &str,
        kind: &str,
        seq: i64,
        updated: i64,
        data: &str,
    ) {
        Connection::open(path)
            .unwrap()
            .execute(
                "INSERT INTO session_message VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6)",
                params![id, session, kind, seq, updated, data],
            )
            .unwrap();
    }

    fn now_ms() -> i64 {
        i64::try_from(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis(),
        )
        .unwrap()
    }

    #[test]
    fn streams_are_sessions_and_rows_come_in_seq_order() {
        let (_d, path) = fixture();
        insert(
            &path,
            "m2",
            "ses_a",
            "assistant",
            1,
            now_ms(),
            r#"{"time":{"completed":5}}"#,
        );
        insert(
            &path,
            "m1",
            "ses_a",
            "user",
            0,
            now_ms(),
            r#"{"text":"hi"}"#,
        );
        let oc = OpenCode::new(path);
        let conn = oc.open().unwrap().unwrap();
        let streams = oc.streams(&conn, None).unwrap();
        assert_eq!(
            streams
                .iter()
                .map(|s| s.session_id.as_str())
                .collect::<Vec<_>>(),
            ["ses_a", "ses_b"]
        );
        assert_eq!(streams[0].directory.as_deref(), Some("/w/a"));
        let rows = oc.read(&conn, "ses_a", 0, 100).unwrap();
        assert_eq!(rows.iter().map(|r| r.offset).collect::<Vec<_>>(), [0, 1]);
        let first: serde_json::Value = serde_json::from_str(&rows[0].line).unwrap();
        assert_eq!(first["type"], "user");
        assert_eq!(first["session_id"], "ses_a");
        assert_eq!(first["data"]["text"], "hi");
        assert_eq!(oc.read(&conn, "ses_a", 1, 100).unwrap().len(), 1);
    }

    #[test]
    fn since_leaves_out_sessions_untouched_after_it() {
        let (_d, path) = fixture();
        insert(&path, "old", "ses_a", "user", 0, 1, "{}");
        insert(&path, "new", "ses_b", "user", 0, 5_000, "{}");
        let oc = OpenCode::new(path);
        let conn = oc.open().unwrap().unwrap();
        let since = UNIX_EPOCH + Duration::from_secs(2);
        let ids: Vec<_> = oc
            .streams(&conn, Some(since))
            .unwrap()
            .into_iter()
            .map(|s| s.session_id)
            .collect();
        assert_eq!(ids, ["ses_b"]);
    }

    #[test]
    fn stops_before_a_reply_still_being_written_unless_it_went_stale() {
        let (_d, path) = fixture();
        insert(
            &path,
            "m1",
            "ses_a",
            "user",
            0,
            now_ms(),
            r#"{"text":"hi"}"#,
        );
        insert(
            &path,
            "m2",
            "ses_a",
            "assistant",
            1,
            now_ms(),
            r#"{"time":{"created":1}}"#,
        );
        insert(
            &path,
            "m3",
            "ses_a",
            "user",
            2,
            now_ms(),
            r#"{"text":"later"}"#,
        );
        insert(
            &path,
            "m4",
            "ses_b",
            "assistant",
            0,
            now_ms() - STALE_AFTER_MS - 1,
            r#"{"time":{}}"#,
        );
        let oc = OpenCode::new(path);
        let conn = oc.open().unwrap().unwrap();
        assert_eq!(oc.read(&conn, "ses_a", 0, 100).unwrap().len(), 1);
        assert_eq!(oc.read(&conn, "ses_b", 0, 100).unwrap().len(), 1);
    }

    #[test]
    fn no_database_or_pre_v2_database_means_nothing_to_read() {
        let dir = tempfile::tempdir().unwrap();
        assert!(
            OpenCode::new(dir.path().join("missing.db"))
                .open()
                .unwrap()
                .is_none()
        );
        let old = dir.path().join("old.db");
        Connection::open(&old)
            .unwrap()
            .execute_batch("CREATE TABLE session (id TEXT);")
            .unwrap();
        assert!(OpenCode::new(old).open().unwrap().is_none());
    }
}
