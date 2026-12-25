use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;

use husk_collector::relay::{Relay, RelayConfig, RelayTarget};

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Up,
    Down,
    Reject,
    KeyRefused,
    /// A permanent server error, not one the OTLP spec says to retry.
    Broken,
    /// Accepts the connection and never answers.
    Hang,
}

struct Upstream {
    mode: Mode,
    /// Signal answered with 503 regardless of mode.
    down_signal: Option<&'static str>,
    /// (signal, authorization, content-type, content-encoding, body)
    received: Vec<(String, String, String, String, Vec<u8>)>,
}

type Shared = Arc<Mutex<Upstream>>;

async fn upstream_handler(
    State(up): State<Shared>,
    Path(signal): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let mode = {
        let u = up.lock().unwrap();
        if u.down_signal == Some(signal.as_str()) {
            return StatusCode::SERVICE_UNAVAILABLE;
        }
        u.mode
    };
    match mode {
        Mode::Down => StatusCode::SERVICE_UNAVAILABLE,
        Mode::Reject => StatusCode::BAD_REQUEST,
        Mode::KeyRefused => StatusCode::UNAUTHORIZED,
        Mode::Broken => StatusCode::INTERNAL_SERVER_ERROR,
        Mode::Hang => {
            tokio::time::sleep(Duration::from_secs(3600)).await;
            StatusCode::OK
        }
        Mode::Up => {
            let h = |k: &str| {
                headers
                    .get(k)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string()
            };
            up.lock().unwrap().received.push((
                signal,
                h("authorization"),
                h("content-type"),
                h("content-encoding"),
                body.to_vec(),
            ));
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
    dir: tempfile::TempDir,
    upstream_url: String,
    relay: Arc<Relay>,
    relay_url: String,
    upstream: Shared,
}

async fn setup(spool_max_bytes: u64) -> Setup {
    let upstream: Shared = Arc::new(Mutex::new(Upstream {
        mode: Mode::Up,
        down_signal: None,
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
        targets: vec![RelayTarget {
            name: "default".into(),
            upstream: upstream_url.clone(),
            api_key: "husk_relaykey".into(),
            spool_dir: dir.path().join("spool"),
        }],
        spool_max_bytes,
    })
    .unwrap();
    let relay_url = serve(relay.router()).await;
    Setup {
        dir,
        upstream_url,
        relay,
        relay_url,
        upstream,
    }
}

fn set_mode(s: &Setup, mode: Mode) {
    s.upstream.lock().unwrap().mode = mode;
}

fn received(s: &Setup) -> Vec<(String, String, String, String, Vec<u8>)> {
    s.upstream.lock().unwrap().received.clone()
}

async fn send(url: &str, signal: &str, headers: &[(&str, &str)], body: &[u8]) -> StatusCode {
    let mut req = reqwest::Client::new()
        .post(format!("{url}/v1/{signal}"))
        .body(body.to_vec());
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    req.send().await.unwrap().status()
}

async fn export(url: &str, signal: &str, body: &[u8]) -> StatusCode {
    send(
        url,
        signal,
        &[("Content-Type", "application/x-protobuf")],
        body,
    )
    .await
}

#[tokio::test]
async fn forwards_with_the_api_key_and_original_body() {
    let s = setup(1 << 20).await;
    assert_eq!(
        export(&s.relay_url, "logs", b"\x0a\x01x").await,
        StatusCode::OK
    );
    assert_eq!(s.relay.drain().await.unwrap(), 1);
    let up = received(&s);
    assert_eq!(up.len(), 1);
    let (signal, auth, ct, _, body) = &up[0];
    assert_eq!(signal, "logs");
    assert_eq!(auth, "Bearer husk_relaykey");
    assert_eq!(ct, "application/x-protobuf");
    assert_eq!(body, b"\x0a\x01x");
    assert_eq!(s.relay.spooled(), 0);
}

#[tokio::test]
async fn answers_at_once_even_when_the_server_hangs() {
    let s = setup(1 << 20).await;
    set_mode(&s, Mode::Hang);
    let started = std::time::Instant::now();
    for signal in ["logs", "metrics", "logs"] {
        assert_eq!(export(&s.relay_url, signal, b"x").await, StatusCode::OK);
    }
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "took {:?}",
        started.elapsed()
    );
    assert_eq!(s.relay.spooled(), 3);
}

#[tokio::test]
async fn keeps_requests_while_down_and_drains_in_order() {
    let s = setup(1 << 20).await;
    set_mode(&s, Mode::Down);
    for i in 0..3u8 {
        assert_eq!(export(&s.relay_url, "logs", &[i]).await, StatusCode::OK);
    }
    assert_eq!(s.relay.drain().await.unwrap(), 0);
    assert_eq!(s.relay.spooled(), 3);

    set_mode(&s, Mode::Up);
    export(&s.relay_url, "logs", &[9]).await;
    assert_eq!(s.relay.drain().await.unwrap(), 4);
    let bodies: Vec<_> = received(&s).iter().map(|r| r.4[0]).collect();
    assert_eq!(bodies, [0, 1, 2, 9]);
}

#[tokio::test]
async fn a_signal_that_is_down_does_not_hold_back_the_others() {
    let s = setup(1 << 20).await;
    s.upstream.lock().unwrap().down_signal = Some("traces");
    export(&s.relay_url, "traces", &[1]).await;
    export(&s.relay_url, "metrics", &[2]).await;
    assert_eq!(s.relay.drain().await.unwrap(), 1);
    let signals: Vec<_> = received(&s).iter().map(|r| r.0.clone()).collect();
    assert_eq!(signals, ["metrics"]);
    assert_eq!(s.relay.spooled(), 1);
}

#[tokio::test]
async fn refused_payloads_are_set_aside_not_retried() {
    for mode in [Mode::Reject, Mode::Broken] {
        let s = setup(1 << 20).await;
        set_mode(&s, mode);
        export(&s.relay_url, "logs", b"x").await;
        assert_eq!(s.relay.drain().await.unwrap(), 0);
        assert_eq!(s.relay.spooled(), 0);
        assert_eq!(s.relay.rejected(), 1);
    }
}

#[tokio::test]
async fn requests_wait_while_the_api_key_is_refused() {
    let s = setup(1 << 20).await;
    set_mode(&s, Mode::KeyRefused);
    export(&s.relay_url, "logs", b"kept").await;
    s.relay.drain().await.unwrap();
    assert_eq!((s.relay.spooled(), s.relay.rejected()), (1, 0));
    set_mode(&s, Mode::Up);
    s.relay.drain().await.unwrap();
    assert_eq!(received(&s)[0].4, b"kept");
}

#[tokio::test]
async fn the_cap_drops_the_oldest_files_including_refused_ones() {
    let s = setup(250).await;
    set_mode(&s, Mode::Reject);
    export(&s.relay_url, "logs", &[0; 100]).await;
    s.relay.drain().await.unwrap();
    assert_eq!(s.relay.rejected(), 1);

    set_mode(&s, Mode::Down);
    for i in 1..5u8 {
        export(&s.relay_url, "logs", &[i; 100]).await;
    }
    assert_eq!(s.relay.rejected(), 0);
    assert_eq!(s.relay.spooled(), 2);

    set_mode(&s, Mode::Up);
    s.relay.drain().await.unwrap();
    let firsts: Vec<_> = received(&s).iter().map(|r| r.4[0]).collect();
    assert_eq!(firsts, [3, 4]);
}

#[tokio::test]
async fn refuses_requests_a_web_page_could_send() {
    let s = setup(1 << 20).await;
    let pb = ("Content-Type", "application/x-protobuf");
    // Any Origin header means a browser; OTel SDK exporters never send one.
    assert_eq!(
        send(
            &s.relay_url,
            "logs",
            &[pb, ("Origin", "https://evil.example")],
            b"x"
        )
        .await,
        StatusCode::FORBIDDEN
    );
    // A no-preflight "simple" request uses text/plain.
    assert_eq!(
        send(
            &s.relay_url,
            "logs",
            &[("Content-Type", "text/plain")],
            b"{}"
        )
        .await,
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );
    // DNS rebinding arrives with the attacker's host name.
    assert_eq!(
        send(
            &s.relay_url,
            "logs",
            &[pb, ("Host", "evil.example:4318")],
            b"x"
        )
        .await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(s.relay.spooled(), 0);
}

#[tokio::test]
async fn forwards_content_encoding() {
    let s = setup(1 << 20).await;
    let headers = [
        ("Content-Type", "application/x-protobuf"),
        ("Content-Encoding", "gzip"),
    ];
    send(&s.relay_url, "logs", &headers, b"gz").await;
    s.relay.drain().await.unwrap();
    assert_eq!(received(&s)[0].3, "gzip");
}

#[tokio::test]
async fn unknown_signals_are_not_relayed() {
    let s = setup(1 << 20).await;
    assert_eq!(
        export(&s.relay_url, "profiles", b"x").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(s.relay.spooled(), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn spooled_requests_are_private_to_the_user() {
    use std::os::unix::fs::PermissionsExt;
    let s = setup(1 << 20).await;
    export(&s.relay_url, "logs", b"prompt text").await;
    let file = std::fs::read_dir(s.dir.path().join("spool"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let mode = std::fs::metadata(file).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
}

#[tokio::test]
async fn fans_out_to_every_target_and_a_down_one_does_not_block() {
    let up_a = setup(1 << 20).await;
    let up_b = setup(1 << 20).await;
    // Reuse the two fixtures' upstreams behind one relay.
    let dir = tempfile::tempdir().unwrap();
    let relay = Relay::new(RelayConfig {
        targets: vec![
            RelayTarget {
                name: "local".into(),
                upstream: up_a.upstream_url.clone(),
                api_key: "husk_a".into(),
                spool_dir: dir.path().join("a"),
            },
            RelayTarget {
                name: "team".into(),
                upstream: up_b.upstream_url.clone(),
                api_key: "husk_b".into(),
                spool_dir: dir.path().join("b"),
            },
        ],
        spool_max_bytes: 1 << 20,
    })
    .unwrap();
    let url = serve(relay.router()).await;
    set_mode(&up_b, Mode::Down);

    assert_eq!(export(&url, "logs", b"x").await, StatusCode::OK);
    assert_eq!(relay.spooled(), 2);
    assert_eq!(relay.drain().await.unwrap(), 1);
    assert_eq!(received(&up_a).len(), 1);
    assert_eq!(received(&up_a)[0].1, "Bearer husk_a");
    assert_eq!(relay.spooled(), 1);

    set_mode(&up_b, Mode::Up);
    assert_eq!(relay.drain().await.unwrap(), 1);
    assert_eq!(received(&up_b)[0].1, "Bearer husk_b");
    assert_eq!(received(&up_a).len(), 1);
}
