use std::collections::BTreeMap;
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path as AxPath, RawQuery, State as AxState};
use axum::http::StatusCode;
use axum::routing::{post, put};
use axum::{Json, Router};
use serde_json::{Value, json};

use husk_collector::collect::{Collector, PassOptions, Summary, load_target_state};
use husk_collector::config::{Config, Target};
use husk_collector::ship::Shipper;
use husk_collector::sources;

#[derive(Default)]
struct Stub {
    stored: BTreeMap<String, Vec<u8>>,
    checks: u32,
    uploads: Vec<String>,
}

type Shared = Arc<Mutex<Stub>>;

async fn check(AxState(stub): AxState<Shared>, Json(body): Json<Value>) -> Json<Value> {
    let mut s = stub.lock().unwrap();
    s.checks += 1;
    let missing: Vec<String> = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["sha256"].as_str().unwrap().to_string())
        .filter(|h| !s.stored.contains_key(h))
        .collect();
    Json(json!({ "missing": missing }))
}

async fn upload(
    AxState(stub): AxState<Shared>,
    AxPath(sha): AxPath<String>,
    RawQuery(q): RawQuery,
    body: Bytes,
) -> StatusCode {
    let url = reqwest::Url::parse(&format!("http://x/?{}", q.unwrap_or_default())).unwrap();
    let path = url
        .query_pairs()
        .find(|(k, _)| k == "path")
        .map(|(_, v)| v.into_owned())
        .unwrap();
    let mut s = stub.lock().unwrap();
    s.uploads.push(path);
    s.stored.insert(sha, body.to_vec());
    StatusCode::CREATED
}

async fn events(Json(body): Json<Value>) -> Json<Value> {
    let n = body["events"].as_array().map(|a| a.len()).unwrap_or(0);
    Json(json!({ "accepted": n, "duplicates": 0 }))
}

async fn start_stub() -> (String, Shared) {
    let shared: Shared = Arc::default();
    let app = Router::new()
        .route("/telemetry/ingest/events", post(events))
        .route("/telemetry/ingest/blobs/check", post(check))
        .route("/telemetry/ingest/blobs/{sha}", put(upload))
        .with_state(shared.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}"), shared)
}

fn config(dir: &std::path::Path, url: &str, include_remotes: Vec<String>) -> Config {
    Config {
        targets: vec![Target {
            name: "default".into(),
            url: url.into(),
            api_key: "husk_test".into(),
            exclude_paths: vec![],
            include_remotes,
            exclude_remotes: vec![],
            relay_otlp: true,
        }],
        host: "test-host".into(),
        husk_home: dir.join("husk"),
        claude_dir: dir.join("claude"),
        codex_dir: dir.join("codex"),
        pi_store: husk_collector::locations::PiStore::PerProject(dir.join("pi")),
        opencode_db: dir.join("opencode.db"),
        sources: vec!["claude-code".into()],
        exclude_paths: vec![],
        max_batch_bytes: 1 << 20,
        spool_max_bytes: 1 << 20,
        relay_listen: "127.0.0.1:0".parse().unwrap(),
    }
}

async fn run_pass(cfg: &Config) -> Summary {
    let target = &cfg.targets[0];
    let mut shipper = Shipper::new(&target.url, &target.api_key, &cfg.host).unwrap();
    shipper.base_backoff = Duration::from_millis(10);
    let mut state = load_target_state(cfg, target).unwrap();
    let srcs = sources::enabled_sources(cfg);
    Collector::new(cfg, target, &shipper)
        .pass(
            &srcs,
            &mut state,
            &PassOptions {
                since: None,
                dry_run: false,
            },
        )
        .await
        .unwrap()
}

fn side_files(claude: &std::path::Path) {
    let tool = claude.join("projects/-w-app/s1/tool-results");
    fs::create_dir_all(&tool).unwrap();
    fs::write(tool.join("out.txt"), "big tool output").unwrap();
    fs::create_dir_all(claude.join("sessions")).unwrap();
    fs::write(claude.join("sessions/42.json"), r#"{"pid":42}"#).unwrap();
    fs::create_dir_all(claude.join("file-history/s1")).unwrap();
    fs::write(claude.join("file-history/s1/a@v1"), "big tool output").unwrap();
}

#[tokio::test]
async fn side_files_are_uploaded_once_and_again_only_when_they_change() {
    let (url, stub) = start_stub().await;
    let dir = tempfile::tempdir().unwrap();
    let cfg = config(dir.path(), &url, vec![]);
    side_files(&cfg.claude_dir);

    let first = run_pass(&cfg).await;
    assert_eq!(first.blobs_seen, 3);
    assert_eq!(first.blobs_uploaded, 3);
    assert_eq!(
        stub.lock().unwrap().stored.len(),
        2,
        "same content stored once"
    );

    let second = run_pass(&cfg).await;
    assert_eq!(second.blobs_uploaded, 0);
    assert_eq!(
        stub.lock().unwrap().checks,
        1,
        "unchanged files aren't re-checked"
    );

    std::thread::sleep(Duration::from_millis(20));
    fs::write(
        cfg.claude_dir.join("sessions/42.json"),
        r#"{"pid":42,"x":1}"#,
    )
    .unwrap();
    let third = run_pass(&cfg).await;
    assert_eq!(third.blobs_uploaded, 1);
    assert_eq!(
        stub.lock().unwrap().uploads.last().map(String::as_str),
        Some("sessions/42.json")
    );
}

#[tokio::test]
async fn a_target_filtered_by_repository_gets_no_side_files() {
    let (url, stub) = start_stub().await;
    let dir = tempfile::tempdir().unwrap();
    let cfg = config(dir.path(), &url, vec!["github.com/team/*".into()]);
    side_files(&cfg.claude_dir);

    let summary = run_pass(&cfg).await;
    assert_eq!(summary.blobs_uploaded, 0);
    assert_eq!(stub.lock().unwrap().checks, 0);
}

#[tokio::test]
async fn history_lines_are_shipped_as_their_own_source() {
    let (url, _stub) = start_stub().await;
    let dir = tempfile::tempdir().unwrap();
    let cfg = config(dir.path(), &url, vec![]);
    fs::create_dir_all(&cfg.claude_dir).unwrap();
    fs::write(
        cfg.claude_dir.join("history.jsonl"),
        "{\"display\":\"hi\",\"project\":\"/w/app\"}\n",
    )
    .unwrap();
    let summary = run_pass(&cfg).await;
    assert_eq!(summary.lines_accepted, 1);
}
