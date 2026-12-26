use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::RawQuery;
use axum::extract::State as AxState;
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde_json::{Value, json};

use husk_collector::collect::{Collector, PassOptions, Summary, load_target_state};
use husk_collector::config::{Config, Target};
use husk_collector::cursor::State;
use husk_collector::ship::Shipper;
use husk_collector::sources;

#[derive(Default)]
struct Stub {
    batches: Vec<Value>,
    /// (query string, body length) of each blob upload.
    blob_uploads: Vec<(String, usize)>,
    /// Status codes to answer before succeeding.
    failures: Vec<StatusCode>,
}

type Shared = Arc<Mutex<Stub>>;

async fn ingest(
    AxState(stub): AxState<Shared>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let mut s = stub.lock().unwrap();
    if !s.failures.is_empty() {
        let code = s.failures.remove(0);
        return (code, Json(json!({ "error": "stub failure" })));
    }
    let n = body["events"].as_array().map(|a| a.len()).unwrap_or(0);
    s.batches.push(body);
    (
        StatusCode::OK,
        Json(json!({ "accepted": n, "duplicates": 0 })),
    )
}

async fn blob_check(Json(body): Json<Value>) -> Json<Value> {
    let missing: Vec<Value> = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["sha256"].clone())
        .collect();
    Json(json!({ "missing": missing }))
}

async fn blob_upload(
    AxState(stub): AxState<Shared>,
    RawQuery(q): RawQuery,
    body: Bytes,
) -> StatusCode {
    stub.lock()
        .unwrap()
        .blob_uploads
        .push((q.unwrap_or_default(), body.len()));
    StatusCode::CREATED
}

async fn start_stub() -> (String, Shared) {
    let shared: Shared = Arc::default();
    let app = Router::new()
        .route("/telemetry/ingest/events", post(ingest))
        .route("/telemetry/ingest/blobs/check", post(blob_check))
        .route("/telemetry/ingest/blobs/{sha}", put(blob_upload))
        .layer(axum::extract::DefaultBodyLimit::disable())
        .route("/health", get(|| async { "ok" }))
        .with_state(shared.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}"), shared)
}

struct Env {
    _dir: tempfile::TempDir,
    claude: PathBuf,
    cfg: Config,
}

fn env(server_url: &str) -> Env {
    let dir = tempfile::tempdir().unwrap();
    let claude = dir.path().join("claude");
    fs::create_dir_all(claude.join("projects/-Users-me-app/s1/subagents")).unwrap();
    let cfg = Config {
        targets: vec![target("default", server_url)],
        host: "test-host".into(),
        husk_home: dir.path().join("husk"),
        claude_dir: claude.clone(),
        codex_dir: dir.path().join("codex"),
        pi_store: husk_collector::locations::PiStore::PerProject(dir.path().join("pi")),
        opencode_db: dir.path().join("opencode.db"),
        sources: vec!["claude-code".into()],
        exclude_paths: vec![],
        max_batch_bytes: 1 << 20,
        spool_max_bytes: 1 << 20,
        relay_listen: "127.0.0.1:0".parse().unwrap(),
    };
    Env {
        _dir: dir,
        claude,
        cfg,
    }
}

fn target(name: &str, url: &str) -> Target {
    Target {
        name: name.into(),
        url: url.into(),
        api_key: "husk_test".into(),
        exclude_paths: vec![],
        include_remotes: vec![],
        exclude_remotes: vec![],
        relay_otlp: true,
    }
}

fn line(n: u32) -> String {
    format!(
        r#"{{"type":"user","sessionId":"s1","cwd":"/nonexistent/app","gitBranch":"main","n":{n}}}"#
    )
}

fn append(path: &Path, text: &str) {
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .unwrap();
    f.write_all(text.as_bytes()).unwrap();
}

async fn run_pass(cfg: &Config) -> anyhow::Result<Summary> {
    let target = &cfg.targets[0];
    let mut shipper = Shipper::new(&target.url, &target.api_key, &cfg.host)?;
    shipper.base_backoff = Duration::from_millis(10);
    let mut state = load_target_state(cfg, target)?;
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
}

fn sent_events(stub: &Shared) -> Vec<Value> {
    stub.lock()
        .unwrap()
        .batches
        .iter()
        .flat_map(|b| b["events"].as_array().cloned().unwrap_or_default())
        .collect()
}

#[tokio::test]
async fn ships_each_line_once_and_holds_back_partial_lines() {
    let (url, stub) = start_stub().await;
    let e = env(&url);
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    let sub = e
        .claude
        .join("projects/-Users-me-app/s1/subagents/agent-a.jsonl");
    append(&main, &format!("{}\n{}\n{{\"partial", line(1), line(2)));
    append(&sub, &format!("{}\n", line(3)));

    let first = run_pass(&e.cfg).await.unwrap();
    assert_eq!(first.lines_accepted, 3);

    let events = sent_events(&stub);
    let files: Vec<_> = events
        .iter()
        .map(|e| e["file"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        files,
        [
            "projects/-Users-me-app/s1.jsonl",
            "projects/-Users-me-app/s1.jsonl",
            "projects/-Users-me-app/s1/subagents/agent-a.jsonl"
        ]
    );
    assert_eq!(events[0]["offset"], 0);
    assert_eq!(events[1]["offset"], line(1).len() as u64 + 1);
    assert_eq!(events[0]["source"], "claude-code");
    assert_eq!(events[0]["project"]["cwd"], "/nonexistent/app");
    assert_eq!(events[0]["project"]["git_branch"], "main");
    assert_eq!(stub.lock().unwrap().batches[0]["host"], "test-host");

    // Nothing new: nothing sent.
    let again = run_pass(&e.cfg).await.unwrap();
    assert_eq!(again.lines_sent, 0);

    // The writer finishes the partial line: it goes out with its own offset.
    append(&main, "\":true}\n");
    run_pass(&e.cfg).await.unwrap();
    let events = sent_events(&stub);
    assert_eq!(events.len(), 4);
    assert_eq!(events[3]["line"], "{\"partial\":true}");
    assert_eq!(
        events[3]["offset"],
        (line(1).len() + line(2).len() + 2) as u64
    );
}

#[tokio::test]
async fn retries_server_errors_without_duplicating() {
    let (url, stub) = start_stub().await;
    stub.lock().unwrap().failures = vec![
        StatusCode::SERVICE_UNAVAILABLE,
        StatusCode::TOO_MANY_REQUESTS,
    ];
    let e = env(&url);
    append(
        &e.claude.join("projects/-Users-me-app/s1.jsonl"),
        &format!("{}\n", line(1)),
    );

    let summary = run_pass(&e.cfg).await.unwrap();
    assert_eq!(summary.lines_accepted, 1);
    assert_eq!(sent_events(&stub).len(), 1);
}

#[tokio::test]
async fn a_rejected_batch_leaves_cursors_where_they_were() {
    let (url, stub) = start_stub().await;
    stub.lock().unwrap().failures = vec![StatusCode::BAD_REQUEST];
    let e = env(&url);
    append(
        &e.claude.join("projects/-Users-me-app/s1.jsonl"),
        &format!("{}\n", line(1)),
    );

    assert!(run_pass(&e.cfg).await.is_err());
    let state_path = e.cfg.targets[0].state_path(&e.cfg.husk_home);
    assert!(State::load(&state_path).unwrap().streams.is_empty());

    // Fixed server: the same line is sent on the next pass.
    run_pass(&e.cfg).await.unwrap();
    assert_eq!(sent_events(&stub).len(), 1);
}

#[tokio::test]
async fn splits_large_backlogs_into_size_capped_batches() {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.max_batch_bytes = 2_000;
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    for n in 0..50 {
        append(&main, &format!("{}\n", line(n)));
    }

    run_pass(&e.cfg).await.unwrap();
    let sizes: Vec<usize> = stub
        .lock()
        .unwrap()
        .batches
        .iter()
        .map(|b| serde_json::to_string(b).unwrap().len())
        .collect();
    assert!(
        sizes.len() > 5,
        "expected several batches, got {}",
        sizes.len()
    );
    // A batch may overshoot the cap by at most one line.
    for size in &sizes {
        assert!(
            *size <= 2_000 + line(0).len() * 2 + 512,
            "batch of {size} bytes"
        );
    }
    let ns: Vec<_> = sent_events(&stub)
        .iter()
        .map(|ev| {
            serde_json::from_str::<Value>(ev["line"].as_str().unwrap()).unwrap()["n"]
                .as_u64()
                .unwrap()
        })
        .collect();
    assert_eq!(ns, (0..50).collect::<Vec<_>>());
}

#[tokio::test]
async fn excluded_paths_are_never_sent() {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.exclude_paths = vec![e.claude.join("projects/-Users-me-app/s1")];
    append(
        &e.claude
            .join("projects/-Users-me-app/s1/subagents/agent-a.jsonl"),
        &format!("{}\n", line(1)),
    );
    append(
        &e.claude.join("projects/-Users-me-app/s1.jsonl"),
        &format!("{}\n", line(2)),
    );

    run_pass(&e.cfg).await.unwrap();
    let files: Vec<_> = sent_events(&stub)
        .iter()
        .map(|e| e["file"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(files, ["projects/-Users-me-app/s1.jsonl"]);
}

#[tokio::test]
async fn a_rewritten_file_becomes_a_new_stream() {
    let (url, stub) = start_stub().await;
    let e = env(&url);
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    append(&main, &format!("{}\n{}\n", line(1), line(2)));
    run_pass(&e.cfg).await.unwrap();

    fs::write(&main, format!("{}\n", line(9))).unwrap();
    run_pass(&e.cfg).await.unwrap();

    let last = sent_events(&stub).pop().unwrap();
    assert_eq!(last["file"], "projects/-Users-me-app/s1.jsonl#1");
    assert_eq!(last["offset"], 0);
}

#[tokio::test]
async fn run_ships_new_lines_as_they_are_written() {
    let (url, stub) = start_stub().await;
    let e = env(&url);
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    append(&main, &format!("{}\n", line(1)));

    let cfg = e.cfg.clone();
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let opts = husk_collector::daemon::RunOptions {
            interval: Duration::from_millis(50),
            relay_addr: None,
            since: None,
        };
        husk_collector::daemon::run(&cfg, opts, async {
            let _ = stop_rx.await;
        })
        .await
    });

    let wait_for = |n: usize| {
        let stub = stub.clone();
        async move {
            for _ in 0..100 {
                if sent_events(&stub).len() >= n {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            false
        }
    };
    assert!(wait_for(1).await, "first line not shipped");
    append(&main, &format!("{}\n", line(2)));
    assert!(wait_for(2).await, "appended line not shipped");

    stop_tx.send(()).unwrap();
    handle.await.unwrap().unwrap();
    assert_eq!(sent_events(&stub).len(), 2);
}

#[tokio::test]
async fn caps_events_per_batch_below_the_server_limit() {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.max_batch_bytes = 64 << 20;
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    let mut text = String::new();
    for _ in 0..9_000 {
        text.push_str("{}\n");
    }
    append(&main, &text);

    run_pass(&e.cfg).await.unwrap();
    let sizes: Vec<usize> = stub
        .lock()
        .unwrap()
        .batches
        .iter()
        .map(|b| b["events"].as_array().unwrap().len())
        .collect();
    assert!(
        sizes
            .iter()
            .all(|n| *n <= husk_collector::collect::MAX_EVENTS_PER_BATCH)
    );
    assert_eq!(sizes.iter().sum::<usize>(), 9_000);
}

#[tokio::test]
async fn no_batch_exceeds_the_cap_except_a_single_oversized_line() {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.max_batch_bytes = 4_000;
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    // Escape-heavy lines: every quote doubles when JSON-encoded.
    let quoty = format!("{{\"q\":\"{}\"}}", "\\\"".repeat(400));
    for n in 0..6 {
        append(&main, &format!("{}\n{quoty}\n", line(n)));
    }
    // One line bigger than the whole cap must still go out, on its own.
    let big = format!("{{\"big\":\"{}\"}}", "x".repeat(10_000));
    append(&main, &format!("{big}\n{}\n", line(99)));

    run_pass(&e.cfg).await.unwrap();
    let batches = stub.lock().unwrap().batches.clone();
    for b in &batches {
        let n = b["events"].as_array().unwrap().len();
        let size = serde_json::to_vec(&b["events"]).unwrap().len();
        assert!(
            size <= 4_000 || n == 1,
            "batch of {n} events is {size} bytes"
        );
    }
    assert_eq!(sent_events(&stub).len(), 14);
}

#[tokio::test]
async fn a_line_too_large_to_batch_is_kept_as_a_blob() {
    let (url, stub) = start_stub().await;
    let e = env(&url);
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    // NUL bytes encode as \u0000 (6x): 3 MiB raw passes the raw-size check
    // but is ~18 MiB as JSON, over the server's 16 MiB body cap.
    let mut bytes = format!("{}\n", line(1)).into_bytes();
    bytes.extend(std::iter::repeat_n(0u8, 3 * 1024 * 1024));
    bytes.push(b'\n');
    bytes.extend(format!("{}\n", line(2)).into_bytes());
    std::fs::write(&main, bytes).unwrap();

    let summary = run_pass(&e.cfg).await.unwrap();
    assert_eq!(summary.lines_skipped, 0);
    assert_eq!(summary.lines_stored_as_blobs, 1);
    let uploads = stub.lock().unwrap().blob_uploads.clone();
    assert_eq!(uploads.len(), 1);
    let (query, len) = &uploads[0];
    assert!(query.contains("source=claude-code-line"), "{query}");
    let offset = line(1).len() + 1;
    assert!(query.contains(&format!("s1.jsonl%23{offset}")), "{query}");
    assert_eq!(*len, 3 * 1024 * 1024);
    let ns: Vec<_> = sent_events(&stub)
        .iter()
        .map(|ev| serde_json::from_str::<Value>(ev["line"].as_str().unwrap()).unwrap()["n"].clone())
        .collect();
    assert_eq!(ns, [json!(1), json!(2)]);
}

#[tokio::test]
async fn run_stops_promptly_while_retrying_a_down_server() {
    let (url, stub) = start_stub().await;
    stub.lock().unwrap().failures = vec![StatusCode::SERVICE_UNAVAILABLE; 50];
    let e = env(&url);
    append(
        &e.claude.join("projects/-Users-me-app/s1.jsonl"),
        &format!("{}\n", line(1)),
    );

    let cfg = e.cfg.clone();
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let opts = husk_collector::daemon::RunOptions {
            interval: Duration::from_millis(50),
            relay_addr: None,
            since: None,
        };
        husk_collector::daemon::run(&cfg, opts, async {
            let _ = stop_rx.await;
        })
        .await
    });
    // Let the first pass get into its retry backoff (1 s, 2 s, ...).
    tokio::time::sleep(Duration::from_millis(300)).await;
    let started = std::time::Instant::now();
    stop_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("run did not stop within 2 s")
        .unwrap()
        .unwrap();
    assert!(started.elapsed() < Duration::from_secs(2));
}

// --- thick agent: several targets ---

async fn wait_until(mut check: impl FnMut() -> bool) -> bool {
    for _ in 0..150 {
        if check() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

fn spawn_run(
    cfg: Config,
) -> (
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<anyhow::Result<()>>,
) {
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let opts = husk_collector::daemon::RunOptions {
            interval: Duration::from_millis(50),
            relay_addr: None,
            since: None,
        };
        husk_collector::daemon::run(&cfg, opts, async {
            let _ = stop_rx.await;
        })
        .await
    });
    (stop_tx, handle)
}

#[tokio::test]
async fn a_target_that_is_down_does_not_hold_back_the_others() {
    let (local_url, local) = start_stub().await;
    let (team_url, team) = start_stub().await;
    team.lock().unwrap().failures = vec![StatusCode::SERVICE_UNAVAILABLE; 10_000];
    let mut e = env(&local_url);
    e.cfg.targets = vec![target("local", &local_url), target("team", &team_url)];
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    append(&main, &format!("{}\n{}\n", line(1), line(2)));

    let (stop, handle) = spawn_run(e.cfg.clone());
    assert!(
        wait_until(|| sent_events(&local).len() == 2).await,
        "local got nothing"
    );
    assert!(sent_events(&team).is_empty());

    // The team server comes back: it catches up on its own cursor.
    team.lock().unwrap().failures.clear();
    assert!(
        wait_until(|| sent_events(&team).len() == 2).await,
        "team did not catch up"
    );
    stop.send(()).unwrap();
    handle.await.unwrap().unwrap();
    assert_eq!(sent_events(&local).len(), 2, "local got duplicates");
}

fn git_repo(dir: &Path, remote: &str) {
    fs::create_dir_all(dir).unwrap();
    let git = |args: &[&str]| {
        let ok = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "git {args:?}");
    };
    git(&["init", "-q"]);
    git(&["remote", "add", "origin", remote]);
}

#[tokio::test]
async fn a_filtered_target_only_gets_matching_repositories() {
    let (local_url, local) = start_stub().await;
    let (team_url, team) = start_stub().await;
    let mut e = env(&local_url);
    let repos = e.cfg.husk_home.parent().unwrap().join("repos");
    let work = repos.join("work");
    let private = repos.join("private");
    git_repo(&work, "git@github.com:acme/app.git");
    git_repo(&private, "git@github.com:me/notes.git");
    let mut team_target = target("team", &team_url);
    team_target.include_remotes = vec!["acme/*".into()];
    e.cfg.targets = vec![target("local", &local_url), team_target];

    let line_in = |cwd: &Path, n: u32| {
        format!(
            r#"{{"type":"user","sessionId":"s{n}","cwd":"{}","n":{n}}}"#,
            cwd.display()
        )
    };
    append(
        &e.claude.join("projects/-Users-me-app/s1.jsonl"),
        &format!(
            "{}\n{}\n{}\n",
            line_in(&work, 1),
            line_in(&private, 2),
            line(3)
        ),
    );

    let summaries = {
        let mut out = Vec::new();
        for t in &e.cfg.targets {
            let shipper = Shipper::new(&t.url, &t.api_key, &e.cfg.host).unwrap();
            let mut state = load_target_state(&e.cfg, t).unwrap();
            let srcs = sources::enabled_sources(&e.cfg);
            out.push(
                Collector::new(&e.cfg, t, &shipper)
                    .pass(
                        &srcs,
                        &mut state,
                        &PassOptions {
                            since: None,
                            dry_run: false,
                        },
                    )
                    .await
                    .unwrap(),
            );
        }
        out
    };

    let ns = |stub: &Shared| -> Vec<u64> {
        sent_events(stub)
            .iter()
            .map(|ev| {
                serde_json::from_str::<Value>(ev["line"].as_str().unwrap()).unwrap()["n"]
                    .as_u64()
                    .unwrap()
            })
            .collect()
    };
    assert_eq!(ns(&local), [1, 2, 3]);
    // Only the acme repository; the private repo and the line with no repo stay local.
    assert_eq!(ns(&team), [1]);
    assert_eq!(summaries[1].lines_filtered, 2);
    assert_eq!(sent_events(&team)[0]["project"]["git_remote"], "acme/app");

    // Filtered lines are not retried on the next pass.
    let t = &e.cfg.targets[1];
    let shipper = Shipper::new(&t.url, &t.api_key, &e.cfg.host).unwrap();
    let mut state = load_target_state(&e.cfg, t).unwrap();
    let again = Collector::new(&e.cfg, t, &shipper)
        .pass(
            &sources::enabled_sources(&e.cfg),
            &mut state,
            &PassOptions {
                since: None,
                dry_run: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(again.lines_sent + again.lines_filtered, 0);
}

#[tokio::test]
async fn single_target_cursors_move_to_the_default_target() {
    let (url, stub) = start_stub().await;
    let e = env(&url);
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    append(&main, &format!("{}\n", line(1)));
    // What an earlier single-target collector left behind.
    let legacy = e.cfg.husk_home.join("collector-state.json");
    fs::create_dir_all(&e.cfg.husk_home).unwrap();
    fs::write(
        &legacy,
        format!(
            r#"{{"streams":{{"claude-code:projects/-Users-me-app/s1.jsonl":{{"offset":{}}}}}}}"#,
            line(1).len() + 1
        ),
    )
    .unwrap();

    run_pass(&e.cfg).await.unwrap();
    assert!(
        sent_events(&stub).is_empty(),
        "already-shipped line was resent"
    );
    assert!(!legacy.exists());
    assert!(e.cfg.targets[0].state_path(&e.cfg.husk_home).exists());
}

#[tokio::test]
async fn codex_lines_inherit_the_project_named_once_per_file() {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.sources = vec!["codex".into()];
    let day = e.cfg.codex_dir.join("sessions/2026/12/01");
    fs::create_dir_all(&day).unwrap();
    let rollout =
        day.join("rollout-2026-12-01T19-33-12-01a232e1-da49-73d1-bc22-cef8857c70fc.jsonl");
    append(
        &rollout,
        concat!(
            r#"{"timestamp":"2026-12-01T19:33:12Z","type":"session_meta","payload":{"cwd":"/nonexistent/app","git":{"branch":"main","repository_url":"https://github.com/acme/app.git"}}}"#,
            "\n",
            r#"{"timestamp":"2026-12-01T19:33:12Z","type":"turn_context","payload":{"cwd":"/nonexistent/app"}}"#,
            "\n",
            r#"{"timestamp":"2026-12-01T19:33:13Z","type":"response_item","payload":{"type":"message","role":"user"}}"#,
            "\n"
        ),
    );
    run_pass(&e.cfg).await.unwrap();

    // A later pass starts mid-file, after the session_meta line.
    append(
        &rollout,
        concat!(
            r#"{"timestamp":"2026-12-01T19:33:20Z","type":"token_usage_record","payload":{"response_id":"r1"}}"#,
            "\n"
        ),
    );
    run_pass(&e.cfg).await.unwrap();

    let events = sent_events(&stub);
    assert_eq!(events.len(), 4);
    for ev in &events {
        assert_eq!(ev["source"], "codex");
        assert_eq!(ev["project"]["git_remote"], "acme/app", "{ev}");
        assert_eq!(ev["project"]["git_branch"], "main");
        assert_eq!(ev["project"]["cwd"], "/nonexistent/app");
    }
    assert_eq!(
        events[0]["file"],
        "sessions/2026/12/01/rollout-2026-12-01T19-33-12-01a232e1-da49-73d1-bc22-cef8857c70fc.jsonl"
    );
}

#[tokio::test]
async fn opencode_sessions_ship_once_and_wait_for_unfinished_replies() {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.sources = vec!["opencode".into()];
    let db = rusqlite::Connection::open(&e.cfg.opencode_db).unwrap();
    db.execute_batch(
        "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL);
         CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
           seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
         INSERT INTO session_v2 VALUES ('ses_1', '/nonexistent/app', 1);",
    )
    .unwrap();
    let now = i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap();
    db.execute(
        "INSERT INTO session_message VALUES ('m1','ses_1','user',0,1,?1,'{\"text\":\"hi\"}'),
         ('m2','ses_1','assistant',1,2,?1,'{\"time\":{\"created\":2}}')",
        [now],
    )
    .unwrap();

    run_pass(&e.cfg).await.unwrap();
    let events = sent_events(&stub);
    assert_eq!(events.len(), 1, "the unfinished reply must wait");
    assert_eq!(events[0]["source"], "opencode");
    assert_eq!(events[0]["file"], "opencode.db#ses_1");
    assert_eq!(events[0]["offset"], 0);
    assert_eq!(events[0]["project"]["cwd"], "/nonexistent/app");

    db.execute(
        "UPDATE session_message SET data = '{\"time\":{\"created\":2,\"completed\":9}}' WHERE id = 'm2'",
        [],
    )
    .unwrap();
    run_pass(&e.cfg).await.unwrap();
    run_pass(&e.cfg).await.unwrap();
    let events = sent_events(&stub);
    assert_eq!(events.len(), 2);
    assert_eq!(events[1]["offset"], 1);
    let line: Value = serde_json::from_str(events[1]["line"].as_str().unwrap()).unwrap();
    assert_eq!(line["data"]["time"]["completed"], 9);
}

const OVERSIZED: usize = husk_collector::collect::MAX_LINE_BYTES + 1;

fn session(claude: &Path, id: &str, cwd: &Path) {
    let big = format!(
        r#"{{"cwd":"{}","big":"{}"}}"#,
        cwd.display(),
        "x".repeat(OVERSIZED)
    );
    let dir = claude.join("projects/-p");
    fs::create_dir_all(dir.join(id).join("tool-results")).unwrap();
    append(
        &dir.join(format!("{id}.jsonl")),
        &format!(
            "{{\"type\":\"title\",\"id\":\"{id}\"}}\n{{\"cwd\":\"{}\",\"id\":\"{id}\"}}\n{big}\n",
            cwd.display()
        ),
    );
    fs::write(dir.join(id).join("tool-results/out.txt"), id).unwrap();
}

fn sent_from(stub: &Shared, id: &str) -> (usize, usize, usize) {
    let lines = sent_events(stub)
        .iter()
        .filter(|e| e["file"].as_str().unwrap().contains(id))
        .count();
    let uploads = stub.lock().unwrap().blob_uploads.clone();
    let of = |kind: &str| {
        uploads
            .iter()
            .filter(|(q, _)| q.contains(&format!("source={kind}")) && q.contains(id))
            .count()
    };
    (
        lines,
        of("claude-code-line"),
        of("claude-code-tool-results"),
    )
}

#[tokio::test]
async fn every_filter_covers_lines_oversized_lines_and_side_files() {
    type Filter = fn(&mut Config, &Path);
    let filters: [(&str, Filter, usize); 4] = [
        (
            "global path",
            |c, secret| c.exclude_paths = vec![secret.into()],
            1,
        ),
        (
            "target path",
            |c, secret| c.targets[0].exclude_paths = vec![secret.into()],
            1,
        ),
        (
            "excluded remote",
            |c, _| c.targets[0].exclude_remotes = vec!["acme/*".into()],
            0,
        ),
        (
            "included remote",
            |c, _| c.targets[0].include_remotes = vec!["me/*".into()],
            0,
        ),
    ];
    for (name, apply, side_files_of_open) in filters {
        let (url, stub) = start_stub().await;
        let mut e = env(&url);
        let repos = e.cfg.husk_home.parent().unwrap().join("repos");
        let (secret, open) = (repos.join("secret"), repos.join("open"));
        git_repo(&secret, "git@github.com:acme/secret.git");
        git_repo(&open, "git@github.com:me/open.git");
        session(&e.claude, "sess-secret", &secret);
        session(&e.claude, "sess-open", &open);
        fs::create_dir_all(e.claude.join("plans")).unwrap();
        fs::write(e.claude.join("plans/sess-unknown.md"), "plan").unwrap();
        apply(&mut e.cfg, &secret);

        run_pass(&e.cfg).await.unwrap();
        assert_eq!(sent_from(&stub, "sess-secret"), (0, 0, 0), "{name}");
        assert_eq!(
            sent_from(&stub, "sess-open"),
            (2, 1, side_files_of_open),
            "{name}"
        );
        let uploads = stub.lock().unwrap().blob_uploads.clone();
        assert!(!uploads.iter().any(|(q, _)| q.contains("plans")), "{name}");
    }
}

#[tokio::test]
async fn a_log_that_names_no_folder_yet_waits_for_one_when_paths_are_excluded() {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.exclude_paths = vec!["/secret".into()];
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    append(&main, "{\"type\":\"title\"}\n");
    run_pass(&e.cfg).await.unwrap();
    assert!(sent_events(&stub).is_empty());
    append(&main, &format!("{}\n", line(1)));
    run_pass(&e.cfg).await.unwrap();
    assert_eq!(sent_events(&stub).len(), 2);
}

#[tokio::test]
async fn a_folder_that_is_gone_could_be_an_excluded_repository() {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.targets[0].exclude_remotes = vec!["acme/*".into()];
    append(
        &e.claude.join("projects/-Users-me-app/s1.jsonl"),
        &format!("{}\n", line(1)),
    );
    let summary = run_pass(&e.cfg).await.unwrap();
    assert_eq!(summary.lines_filtered, 1);
    assert!(sent_events(&stub).is_empty());
}

#[tokio::test]
async fn an_unreadable_file_does_not_hold_back_the_others() {
    use std::os::unix::fs::PermissionsExt;
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.sources.push("opencode".into());
    fs::write(
        &e.cfg.opencode_db,
        "not a database, but long enough to look at",
    )
    .unwrap();
    let dir = e.claude.join("projects/-Users-me-app");
    append(&dir.join("a.jsonl"), &format!("{}\n", line(1)));
    fs::set_permissions(dir.join("a.jsonl"), fs::Permissions::from_mode(0o000)).unwrap();
    append(&dir.join("b.jsonl"), &format!("{}\n", line(2)));
    fs::create_dir_all(dir.join("b/tool-results")).unwrap();
    fs::write(dir.join("b/tool-results/out.txt"), "x").unwrap();

    let summary = run_pass(&e.cfg).await.unwrap();
    assert_eq!(summary.unreadable, 2);
    assert_eq!(sent_events(&stub).len(), 1);
    assert_eq!(summary.blobs_uploaded, 1);
}

#[tokio::test]
async fn a_file_rewritten_to_the_same_or_a_larger_size_is_read_from_the_start() {
    for lines_after in [1, 3] {
        let (url, stub) = start_stub().await;
        let e = env(&url);
        let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
        append(&main, &format!("{}\n", line(1)));
        run_pass(&e.cfg).await.unwrap();
        std::thread::sleep(Duration::from_millis(20));
        let text: String = (5..5 + lines_after).map(|n| line(n) + "\n").collect();
        fs::write(&main, text).unwrap();
        run_pass(&e.cfg).await.unwrap();
        run_pass(&e.cfg).await.unwrap();
        let events = sent_events(&stub);
        assert_eq!(events.len(), 1 + lines_after as usize);
        assert_eq!(events[1]["line"], line(5));
        assert_eq!(events[1]["file"], "projects/-Users-me-app/s1.jsonl#1");
    }
}

#[tokio::test]
async fn cursors_without_a_fingerprint_or_server_resume_where_they_were() {
    let (url, stub) = start_stub().await;
    let e = env(&url);
    let main = e.claude.join("projects/-Users-me-app/s1.jsonl");
    append(&main, &format!("{}\n", line(1)));
    let state = e.cfg.husk_home.join("targets/default/state.json");
    fs::create_dir_all(state.parent().unwrap()).unwrap();
    fs::write(
        &state,
        format!(
            r#"{{"streams":{{"claude-code:projects/-Users-me-app/s1.jsonl":{{"offset":{}}}}}}}"#,
            line(1).len() + 1
        ),
    )
    .unwrap();
    e.cfg.targets[0].claim_dir(&e.cfg.husk_home).unwrap();
    append(&main, &format!("{}\n", line(2)));
    run_pass(&e.cfg).await.unwrap();
    let events = sent_events(&stub);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["line"], line(2));
    assert_eq!(events[0]["file"], "projects/-Users-me-app/s1.jsonl");
}

#[tokio::test]
async fn another_server_under_the_same_name_gets_the_whole_history() {
    let (old_url, _old) = start_stub().await;
    let (new_url, new) = start_stub().await;
    let mut e = env(&old_url);
    append(
        &e.claude.join("projects/-Users-me-app/s1.jsonl"),
        &format!("{}\n", line(1)),
    );
    e.cfg.targets[0].claim_dir(&e.cfg.husk_home).unwrap();
    run_pass(&e.cfg).await.unwrap();
    e.cfg.targets = vec![target("default", &new_url)];
    run_pass(&e.cfg).await.unwrap();
    run_pass(&e.cfg).await.unwrap();
    assert_eq!(sent_events(&new).len(), 1);
}

#[tokio::test]
async fn logs_ship_while_the_relay_port_is_taken_and_the_relay_starts_once_it_is_free() {
    let (url, stub) = start_stub().await;
    let e = env(&url);
    append(
        &e.claude.join("projects/-Users-me-app/s1.jsonl"),
        &format!("{}\n", line(1)),
    );
    let taken = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = taken.local_addr().unwrap();
    let cfg = e.cfg.clone();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let opts = husk_collector::daemon::RunOptions {
            interval: Duration::from_millis(50),
            relay_addr: Some(addr),
            since: None,
        };
        husk_collector::daemon::run(&cfg, opts, async {
            let _ = stopped.await;
        })
        .await
    });
    assert!(wait_until(|| sent_events(&stub).len() == 1).await);
    drop(taken);
    let mut is_relaying = false;
    for _ in 0..100 {
        is_relaying = tokio::net::TcpStream::connect(addr).await.is_ok();
        if is_relaying {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(is_relaying);
    stop.send(()).unwrap();
    handle.await.unwrap().unwrap();
}

fn git(dir: &Path, args: &[&str]) {
    fs::create_dir_all(dir).unwrap();
    let status = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .status()
        .unwrap();
    assert!(status.success(), "git {args:?}");
}

async fn lines_sent_from(cwd: &Path, filter: impl Fn(&mut Config)) -> usize {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    filter(&mut e.cfg);
    fs::create_dir_all(e.claude.join("projects/-p")).unwrap();
    append(
        &e.claude.join("projects/-p/s.jsonl"),
        &format!("{{\"cwd\":\"{}\"}}\n", cwd.display()),
    );
    run_pass(&e.cfg).await.unwrap();
    sent_events(&stub).len()
}

#[tokio::test]
async fn exclude_remotes_looks_at_every_remote_and_withholds_when_git_cannot_say() {
    let dir = tempfile::tempdir().unwrap();
    let exclude = |c: &mut Config| c.targets[0].exclude_remotes = vec!["ACME/*".into()];
    let at = |name: &str| dir.path().join(name);

    git(&at("no-origin"), &["init", "-q"]);
    git(
        &at("no-origin"),
        &["remote", "add", "upstream", "git@github.com:acme/x.git"],
    );
    git_repo(&at("fork"), "git@github.com:me/x.git");
    git(
        &at("fork"),
        &["remote", "add", "upstream", "git@github.com:acme/x.git"],
    );
    git_repo(&at("other-case"), "git@github.com:Acme/x.git");
    fs::create_dir_all(at("broken/.git")).unwrap();
    git_repo(&at("mine"), "git@github.com:me/x.git");
    git(&at("no-remotes"), &["init", "-q"]);
    fs::create_dir_all(at("plain")).unwrap();

    for (name, expected) in [
        ("no-origin", 0),
        ("fork", 0),
        ("other-case", 0),
        ("broken", 0),
        ("gone", 0),
        ("mine", 1),
        ("no-remotes", 1),
        ("plain", 1),
    ] {
        assert_eq!(
            lines_sent_from(&at(name), exclude).await,
            expected,
            "{name}"
        );
    }
}

#[tokio::test]
async fn include_remotes_ignores_case() {
    let dir = tempfile::tempdir().unwrap();
    git_repo(dir.path(), "git@github.com:Acme/App.git");
    let include = |c: &mut Config| c.targets[0].include_remotes = vec!["acme/app".into()];
    assert_eq!(lines_sent_from(dir.path(), include).await, 1);
}

#[tokio::test]
async fn exclude_paths_covers_folders_that_are_gone_linked_or_unreadable() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    fs::create_dir_all(root.join("disk/secret")).unwrap();
    fs::create_dir_all(root.join("locked")).unwrap();
    fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o000)).unwrap();
    symlink(root.join("disk"), root.join("link")).unwrap();
    symlink(root.join("gone-disk/secret"), root.join("dangling")).unwrap();
    let exclude = |c: &mut Config| {
        c.exclude_paths = vec![root.join("disk/secret"), root.join("gone-disk/secret")];
    };

    for (cwd, expected) in [
        ("link/secret/gone", 0),
        ("dangling/app", 0),
        ("locked/app", 0),
        ("disk/secret-other/gone", 1),
        ("link/open", 1),
    ] {
        assert_eq!(
            lines_sent_from(&root.join(cwd), exclude).await,
            expected,
            "{cwd}"
        );
    }
    if cfg!(target_os = "macos") {
        let sent = lines_sent_from(&root.join("disk/SECRET/gone"), exclude).await;
        assert_eq!(sent, 0);
    }
    fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o700)).unwrap();
}

#[tokio::test]
async fn cursors_from_the_first_version_are_not_given_to_a_new_server() {
    let mut e = env("https://old");
    let home = e.cfg.husk_home.clone();
    fs::create_dir_all(&home).unwrap();
    fs::write(home.join("collector-state.json"), r#"{"streams":{}}"#).unwrap();
    fs::write(home.join("credentials.json"), r#"{"url":"https://old"}"#).unwrap();
    husk_collector::config_file::point_server(&home, "https://new").unwrap();
    e.cfg.targets = vec![target("default", "https://new")];
    load_target_state(&e.cfg, &e.cfg.targets[0]).unwrap();
    assert!(home.join("collector-state.json").exists());
    e.cfg.targets = vec![target("default", "https://old")];
    load_target_state(&e.cfg, &e.cfg.targets[0]).unwrap();
    assert!(home.join("targets/default/state.json").exists());
}

#[tokio::test]
async fn an_exclusion_that_appears_after_startup_is_honoured() {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    let root = e.cfg.husk_home.parent().unwrap().canonicalize().unwrap();
    fs::create_dir_all(root.join("disk/app")).unwrap();
    e.cfg.exclude_paths = vec![root.join("mounted")];
    let srcs = sources::enabled_sources(&e.cfg);
    let shipper = Shipper::new(&url, "husk_test", "h").unwrap();
    let mut collector = Collector::new(&e.cfg, &e.cfg.targets[0], &shipper);
    let mut state = State::default();
    let opts = PassOptions {
        since: None,
        dry_run: false,
    };
    let log = e.claude.join("projects/-p/s.jsonl");
    fs::create_dir_all(log.parent().unwrap()).unwrap();
    let line = format!("{{\"cwd\":\"{}\"}}\n", root.join("disk/app").display());

    append(&log, &line);
    collector.pass(&srcs, &mut state, &opts).await.unwrap();
    assert_eq!(sent_events(&stub).len(), 1);
    std::os::unix::fs::symlink(root.join("disk"), root.join("mounted")).unwrap();
    append(&log, &line);
    collector.pass(&srcs, &mut state, &opts).await.unwrap();
    assert_eq!(sent_events(&stub).len(), 1);
}

#[tokio::test]
async fn an_unreadable_folder_does_not_hold_back_its_neighbours() {
    use std::os::unix::fs::PermissionsExt;
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.sources = vec!["claude-code".into(), "codex".into(), "pi".into()];
    let root = e.cfg.husk_home.parent().unwrap().to_path_buf();
    let mut locked = Vec::new();
    for (folder, file) in [
        ("claude/projects", "s.jsonl"),
        ("codex/sessions/2026/12", "rollout-s.jsonl"),
        ("pi", "s.jsonl"),
    ] {
        let blocked = root.join(folder).join("01");
        fs::create_dir_all(&blocked).unwrap();
        fs::set_permissions(&blocked, fs::Permissions::from_mode(0o000)).unwrap();
        locked.push(blocked);
        let open = root.join(folder).join("02");
        fs::create_dir_all(&open).unwrap();
        append(&open.join(file), &format!("{}\n", line(1)));
    }
    let results = root.join("claude/projects/02/s/tool-results");
    fs::create_dir_all(&results).unwrap();
    fs::write(results.join("out.txt"), "x").unwrap();

    let summary = run_pass(&e.cfg).await.unwrap();
    for blocked in locked {
        fs::set_permissions(&blocked, fs::Permissions::from_mode(0o700)).unwrap();
    }
    assert_eq!(sent_events(&stub).len(), 3);
    assert_eq!(summary.blobs_uploaded, 1);
    assert!(summary.unreadable >= 3);
}

#[tokio::test]
async fn a_remote_recorded_by_codex_does_not_vouch_for_the_ones_git_cannot_list() {
    type Filter = fn(&mut Config);
    let cases: [(&str, Filter, usize); 4] = [
        (
            "other excluded",
            |c| c.targets[0].exclude_remotes = vec!["acme/*".into()],
            0,
        ),
        (
            "recorded excluded",
            |c| c.targets[0].exclude_remotes = vec!["me/*".into()],
            0,
        ),
        (
            "recorded included",
            |c| c.targets[0].include_remotes = vec!["me/*".into()],
            2,
        ),
        (
            "included with exclusions",
            |c| {
                c.targets[0].include_remotes = vec!["me/*".into()];
                c.targets[0].exclude_remotes = vec!["acme/*".into()];
            },
            0,
        ),
    ];
    for (name, filter, expected) in cases {
        let (url, stub) = start_stub().await;
        let mut e = env(&url);
        e.cfg.sources = vec!["codex".into()];
        filter(&mut e.cfg);
        let day = e.cfg.codex_dir.join("sessions/2026/12/01");
        fs::create_dir_all(&day).unwrap();
        append(
            &day.join("rollout-a.jsonl"),
            "{\"type\":\"session_meta\",\"payload\":{\"cwd\":\"/nonexistent/app\",\"git\":{\"repository_url\":\"https://github.com/me/app.git\"}}}\n{\"type\":\"turn_context\",\"payload\":{\"cwd\":\"/nonexistent/app\"}}\n",
        );
        run_pass(&e.cfg).await.unwrap();
        assert_eq!(sent_events(&stub).len(), expected, "{name}");
    }
}

#[tokio::test]
async fn codex_turns_stay_excluded_after_the_folder_stopped_being_that_repository() {
    let (url, stub) = start_stub().await;
    let mut e = env(&url);
    e.cfg.sources = vec!["codex".into()];
    e.cfg.targets[0].exclude_remotes = vec!["acme/*".into()];
    let day = e.cfg.codex_dir.join("sessions/2026/12/01");
    fs::create_dir_all(&day).unwrap();
    let folder = tempfile::tempdir().unwrap();
    let cwd = folder.path().to_str().unwrap();
    append(
        &day.join("rollout-a.jsonl"),
        &[
            serde_json::json!({"type": "session_meta", "payload": {"cwd": cwd, "git": {"repository_url": "https://github.com/acme/secret.git"}}}),
            serde_json::json!({"type": "turn_context", "payload": {"cwd": cwd}}),
            serde_json::json!({"type": "response_item", "payload": {"type": "message"}}),
        ]
        .map(|line| format!("{line}\n"))
        .concat(),
    );
    run_pass(&e.cfg).await.unwrap();
    assert_eq!(sent_events(&stub).len(), 0);
}
