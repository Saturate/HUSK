use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Json;
use axum::routing::get;
use serde_json::{Value, json};

use husk_collector::config::{Config, Target};
use husk_collector::locations::PiStore;
use husk_collector::session_context::fetch;

type Seen = Arc<Mutex<Vec<(String, String)>>>;

async fn answer(
    State((seen, status)): State<(Seen, StatusCode)>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> (StatusCode, Json<Value>) {
    let auth = headers["authorization"].to_str().unwrap().to_string();
    seen.lock().unwrap().push((query.unwrap_or_default(), auth));
    (status, Json(json!({ "context": "## Fix login" })))
}

async fn server(status: StatusCode) -> (SocketAddr, Seen) {
    let seen = Seen::default();
    let app = Router::new()
        .route("/telemetry/session-context", get(answer))
        .with_state((seen.clone(), status));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (addr, seen)
}

fn config(addr: SocketAddr, exclude: &Path, include_remotes: &[&str]) -> Config {
    Config {
        targets: vec![Target {
            name: "default".into(),
            url: format!("http://{addr}"),
            api_key: "husk_k".into(),
            exclude_paths: vec![],
            include_remotes: include_remotes.iter().map(|s| (*s).to_string()).collect(),
            exclude_remotes: vec![],
            relay_otlp: true,
        }],
        host: "h".into(),
        husk_home: PathBuf::from("/nonexistent"),
        claude_dir: PathBuf::from("/nonexistent"),
        codex_dir: PathBuf::from("/nonexistent"),
        pi_store: PiStore::PerProject(PathBuf::from("/nonexistent")),
        opencode_db: PathBuf::from("/nonexistent"),
        sources: vec![],
        exclude_paths: vec![exclude.to_path_buf()],
        max_batch_bytes: 1,
        spool_max_bytes: 1,
        relay_listen: "127.0.0.1:4318".parse().unwrap(),
    }
}

fn repo(remote: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for args in [vec!["init", "-q"], vec!["remote", "add", "origin", remote]] {
        let ok = std::process::Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(args)
            .status()
            .unwrap()
            .success();
        assert!(ok);
    }
    dir
}

#[tokio::test]
async fn asks_for_the_repository_and_leaves_out_the_asking_session() {
    let (addr, seen) = server(StatusCode::OK).await;
    let repo = repo("git@github.com:me/app.git");
    let cfg = config(addr, Path::new("/elsewhere"), &[]);
    let text = fetch(&cfg, repo.path(), Some("s1")).await.unwrap();
    assert_eq!(text, "## Fix login");
    assert_eq!(
        *seen.lock().unwrap(),
        [(
            "project=me%2Fapp&session_id=s1".to_string(),
            "Bearer husk_k".to_string()
        )]
    );
}

#[tokio::test]
async fn excluded_folders_and_filtered_repositories_are_never_named_to_the_server() {
    let (addr, seen) = server(StatusCode::OK).await;
    let repo = repo("git@github.com:me/app.git");
    let excluded = config(addr, repo.path(), &[]);
    assert_eq!(fetch(&excluded, repo.path(), None).await.unwrap(), "");
    let filtered = config(addr, Path::new("/elsewhere"), &["work/*"]);
    assert_eq!(fetch(&filtered, repo.path(), None).await.unwrap(), "");
    assert!(seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_refused_key_is_an_error() {
    let (addr, _) = server(StatusCode::FORBIDDEN).await;
    let repo = repo("git@github.com:me/app.git");
    let cfg = config(addr, Path::new("/elsewhere"), &[]);
    let err = fetch(&cfg, repo.path(), None).await.unwrap_err();
    assert!(format!("{err:#}").contains("403"), "{err:#}");
}
