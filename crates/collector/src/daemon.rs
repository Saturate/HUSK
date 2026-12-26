use std::future::Future;
use std::net::SocketAddr;
use std::time::Duration;

use anyhow::Result;
use tokio::net::TcpListener;
use tokio::sync::watch;

use crate::collect::{Collector, PassOptions, load_target_state};
use crate::config::{Config, Target};
use crate::relay::{Relay, RelayConfig, RelayTarget};
use crate::ship::Shipper;
use crate::skills;
use crate::sources;

const FIRST_BIND_RETRY: Duration = Duration::from_secs(1);
const MAX_BIND_RETRY: Duration = Duration::from_secs(60);
const SKILL_SCAN_INTERVAL: Duration = Duration::from_secs(300);

pub struct RunOptions {
    /// How often to rescan session logs. Stat-ing a few thousand files takes
    /// milliseconds, so polling beats file watchers here: no missed events,
    /// no platform differences.
    pub interval: Duration,
    /// None disables the OTLP relay.
    pub relay_addr: Option<SocketAddr>,
    /// Ignore session logs not modified since this time (limits the first backfill).
    pub since: Option<std::time::SystemTime>,
}

/// Ship session logs to every target and serve the OTLP relay until
/// `shutdown` resolves. Each target runs on its own, so one that is down or
/// slow never holds back the others; outages are logged and retried.
pub async fn run(cfg: &Config, opts: RunOptions, shutdown: impl Future<Output = ()>) -> Result<()> {
    for target in &cfg.targets {
        target.claim_dir(&cfg.husk_home)?;
    }
    let relay = Relay::new(RelayConfig {
        targets: cfg
            .targets
            .iter()
            .filter(|t| t.relay_otlp)
            .map(|t| RelayTarget {
                name: t.name.clone(),
                upstream: t.url.clone(),
                api_key: t.api_key.clone(),
                spool_dir: t.spool_dir(&cfg.husk_home),
            })
            .collect(),
        spool_max_bytes: cfg.spool_max_bytes,
    })?;

    let mut background = match opts.relay_addr {
        Some(addr) => {
            let router = relay.router();
            vec![tokio::spawn(async move {
                let listener = bind_when_free(addr).await;
                tracing::info!("OTLP relay listening on http://{addr}");
                if let Err(e) = axum::serve(listener, router).await {
                    tracing::error!("OTLP relay stopped: {e}");
                }
            })]
        }
        None => vec![],
    };
    // Also with --no-relay: requests spooled on an earlier run still go out.
    background.push(tokio::spawn(
        relay.clone().run_drain(Duration::from_secs(5)),
    ));

    let (stop_tx, stop_rx) = watch::channel(false);
    let mut workers = Vec::new();
    for target in cfg.targets.clone() {
        let cfg = cfg.clone();
        let stop = stop_rx.clone();
        let (interval, since) = (opts.interval, opts.since);
        workers.push(tokio::spawn(async move {
            if let Err(e) = run_target(&cfg, &target, interval, since, stop).await {
                tracing::error!("target {} stopped: {e:#}", target.name);
            }
        }));
    }

    shutdown.await;
    let _ = stop_tx.send(true);
    for worker in workers {
        let _ = worker.await;
    }
    for task in background {
        task.abort();
    }
    Ok(())
}

async fn bind_when_free(addr: SocketAddr) -> TcpListener {
    let mut wait = FIRST_BIND_RETRY;
    loop {
        match TcpListener::bind(addr).await {
            Ok(listener) => return listener,
            Err(e) => tracing::error!(
                "OTLP relay can't listen on {addr} ({e}); session logs still ship, retrying in {wait:?}"
            ),
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(MAX_BIND_RETRY);
    }
}

async fn sync_skills(cfg: &Config, target: &Target, shipper: &Shipper) {
    let mut ticker = tokio::time::interval(SKILL_SCAN_INTERVAL);
    let mut sent = None;
    loop {
        ticker.tick().await;
        let result = match skills::installed(cfg, target) {
            Ok(found) if sent.as_ref() == Some(&found) => continue,
            Ok(found) => shipper.send_skills(&found).await.map(|()| found),
            Err(e) => Err(e),
        };
        match result {
            Ok(found) => {
                tracing::info!("{}: sent {} skills", target.name, found.len());
                sent = Some(found);
            }
            Err(e) => tracing::warn!("{}: skills not sent, will retry: {e:#}", target.name),
        }
    }
}

async fn run_target(
    cfg: &Config,
    target: &Target,
    interval: Duration,
    since: Option<std::time::SystemTime>,
    mut stop: watch::Receiver<bool>,
) -> Result<()> {
    let shipper = Shipper::new(&target.url, &target.api_key, &cfg.host)?;
    let sync_skills = sync_skills(cfg, target, &shipper);
    tokio::pin!(sync_skills);
    let srcs = sources::enabled_sources(cfg);
    let mut collector = Collector::new(cfg, target, &shipper);
    let mut state = load_target_state(cfg, target)?;
    let pass_opts = PassOptions {
        since,
        dry_run: false,
    };

    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = stop.changed() => break,
            () = &mut sync_skills => {}
            _ = ticker.tick() => {}
        }
        // A pass can sit in retry backoff for a minute while the server is
        // down; stop promptly. Abandoning it is safe: cursors only move after
        // the server accepted a batch, and are saved atomically.
        let result = tokio::select! {
            _ = stop.changed() => break,
            r = collector.pass(&srcs, &mut state, &pass_opts) => r,
        };
        match result {
            Ok(s) if s.lines_sent > 0 => tracing::info!(
                "{}: shipped {} lines from {} files",
                target.name,
                s.lines_sent,
                s.files_with_new_data
            ),
            Ok(_) => {}
            Err(e) => {
                tracing::warn!("{}: collection pass failed, will retry: {e:#}", target.name);
                // Cursors on disk are the source of truth after a failure.
                state = load_target_state(cfg, target)?;
            }
        }
    }
    Ok(())
}
