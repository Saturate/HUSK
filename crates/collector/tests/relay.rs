use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;

use husk_collector::relay::{Relay, RelayConfig};

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Up,
    Down,
    Reject,
}

struct Upstream {
    mode: Mode,
    /// (signal, authorization, content-type, body)
    received: Vec<(String, String, String, Vec<u8>)>,
}

type Shared = Arc<Mutex<Upstream>>;

async fn upstream_handler(
    State(up): State<Shared>,
    Path(signal): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let mut u = up.lock().unwrap();
    match u.mode {
        Mode::Down => StatusCode::SERVICE_UNAVAILABLE,
        Mode::Reject => StatusCode::BAD_REQUEST,
        Mode::Up => {
            let h = |k: &str| {
                headers
                    .get(k)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string()
            };
            u.received
                .push((signal, h("authorization"), h("content-type"), body.to_vec()));
            StatusCode::OK
        }
    }
}

async fn serve(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{addr}")
}

struct Setup {
    _dir: tempfile::TempDir,
    relay: Arc<Relay>,
    relay_url: String,
    upstream: Shared,
}

async fn setup(spool_max_bytes: u64) -> Setup {
    let upstream: Shared = Arc::new(Mutex::new(Upstream {
        mode: Mode::Up,
        received: vec![],
    }));
    let upstream_url = serve(
        Router::new()
            .route("/v1/{signal}", post(upstream_handler))
            .with_state(upstream.clone()),
    )
    .await;
    let dir = tempfile::tempdir().unwrap();
    let relay = Relay::new(RelayConfig {
        upstream: upstream_url,
        api_key: "husk_relaykey".into(),
        spool_dir: dir.path().join("spool"),
        spool_max_bytes,
    })
    .unwrap();
    let relay_url = serve(relay.router()).await;
    Setup {
        _dir: dir,
        relay,
        relay_url,
        upstream,
    }
}

async fn export(url: &str, signal: &str, body: &[u8]) -> StatusCode {
    reqwest::Client::new()
        .post(format!("{url}/v1/{signal}"))
        .header("Content-Type", "application/x-protobuf")
        .body(body.to_vec())
        .send()
        .await
        .unwrap()
        .status()
}

#[tokio::test]
async fn forwards_with_the_api_key_and_original_body() {
    let s = setup(1 << 20).await;
    assert_eq!(
        export(&s.relay_url, "logs", b"\x0a\x01x").await,
        StatusCode::OK
    );
    let up = s.upstream.lock().unwrap();
    assert_eq!(up.received.len(), 1);
    let (signal, auth, ct, body) = &up.received[0];
    assert_eq!(signal, "logs");
    assert_eq!(auth, "Bearer husk_relaykey");
    assert_eq!(ct, "application/x-protobuf");
    assert_eq!(body, b"\x0a\x01x");
}

#[tokio::test]
async fn spools_while_down_and_drains_in_order() {
    let s = setup(1 << 20).await;
    s.upstream.lock().unwrap().mode = Mode::Down;
    for i in 0..3u8 {
        // The exporter is told OK: the relay now owns the data.
        assert_eq!(export(&s.relay_url, "logs", &[i]).await, StatusCode::OK);
    }
    assert_eq!(s.relay.spooled(), 3);

    s.upstream.lock().unwrap().mode = Mode::Up;
    // New data while a backlog exists queues behind it.
    assert_eq!(export(&s.relay_url, "metrics", &[9]).await, StatusCode::OK);
    assert_eq!(s.relay.drain().await.unwrap(), 4);
    assert_eq!(s.relay.spooled(), 0);

    let up = s.upstream.lock().unwrap();
    let bodies: Vec<_> = up.received.iter().map(|r| (r.0.as_str(), r.3[0])).collect();
    assert_eq!(
        bodies,
        [("logs", 0), ("logs", 1), ("logs", 2), ("metrics", 9)]
    );
}

#[tokio::test]
async fn passes_rejections_back_without_spooling() {
    let s = setup(1 << 20).await;
    s.upstream.lock().unwrap().mode = Mode::Reject;
    assert_eq!(
        export(&s.relay_url, "logs", b"garbage").await,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(s.relay.spooled(), 0);
}

#[tokio::test]
async fn drops_the_oldest_spooled_requests_over_the_cap() {
    let s = setup(250).await;
    s.upstream.lock().unwrap().mode = Mode::Down;
    for i in 0..5u8 {
        export(&s.relay_url, "logs", &[i; 100]).await;
    }
    assert_eq!(s.relay.spooled(), 2);
    assert_eq!(
        s.relay.dropped.load(std::sync::atomic::Ordering::Relaxed),
        3
    );

    s.upstream.lock().unwrap().mode = Mode::Up;
    s.relay.drain().await.unwrap();
    let firsts: Vec<_> = s
        .upstream
        .lock()
        .unwrap()
        .received
        .iter()
        .map(|r| r.3[0])
        .collect();
    assert_eq!(firsts, [3, 4]);
}

#[tokio::test]
async fn unknown_signals_are_not_relayed() {
    let s = setup(1 << 20).await;
    assert_eq!(
        export(&s.relay_url, "profiles", b"x").await,
        StatusCode::NOT_FOUND
    );
    assert!(s.upstream.lock().unwrap().received.is_empty());
}
