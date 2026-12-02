use std::future::Future;
use std::net::SocketAddr;
use std::time::Duration;

use anyhow::{Context, Result};

use crate::collect::{Collector, PassOptions};
use crate::config::Config;
use crate::cursor::State;
use crate::relay::{Relay, RelayConfig};
use crate::ship::Shipper;
use crate::sources;

pub struct RunOptions {
    /// How often to rescan session logs. Stat-ing a few thousand files takes
    /// milliseconds, so polling beats file watchers here: no missed events,
    /// no platform differences.
    pub interval: Duration,
    /// None disables the OTLP relay.
    pub relay_addr: Option<SocketAddr>,
}

/// Rescan and ship session logs every `interval`, and serve the OTLP relay,
/// until `shutdown` resolves. Server outages are logged and retried; they
/// never stop the loop.
pub async fn run(
    cfg: &Config,
    shipper: &Shipper,
    opts: RunOptions,
    shutdown: impl Future<Output = ()>,
) -> Result<()> {
    let relay = Relay::new(RelayConfig {
        upstream: cfg.server_url.clone(),
        api_key: cfg.api_key.clone(),
        spool_dir: cfg.husk_home.join("otlp-spool"),
        spool_max_bytes: cfg.spool_max_bytes,
    })?;

    let relay_tasks = match opts.relay_addr {
        Some(addr) => {
            let listener = tokio::net::TcpListener::bind(addr)
                .await
                .with_context(|| format!("binding OTLP relay on {addr}"))?;
            tracing::info!("OTLP relay listening on http://{addr}");
            let router = relay.router();
            let server = tokio::spawn(async move {
                if let Err(e) = axum::serve(listener, router).await {
                    tracing::error!("OTLP relay stopped: {e}");
                }
            });
            vec![server]
        }
        None => vec![],
    };
    // Also with --no-relay: requests spooled on an earlier run still go out.
    let mut relay_tasks = relay_tasks;
    relay_tasks.push(tokio::spawn(
        relay.clone().run_drain(Duration::from_secs(5)),
    ));

    let srcs = sources::enabled_sources(cfg);
    let mut collector = Collector::new(cfg, shipper);
    let mut state = State::load(&cfg.state_path())?;
    let pass_opts = PassOptions {
        since: None,
        dry_run: false,
    };

    tokio::pin!(shutdown);
    let mut ticker = tokio::time::interval(opts.interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            () = &mut shutdown => break,
            _ = ticker.tick() => {}
        }
        match collector.pass(&srcs, &mut state, &pass_opts).await {
            Ok(s) if s.lines_sent > 0 => {
                tracing::info!(
                    "shipped {} lines from {} files",
                    s.lines_sent,
                    s.files_with_new_data
                )
            }
            Ok(_) => {}
            Err(e) => {
                tracing::warn!("collection pass failed, will retry: {e:#}");
                // Cursors on disk are the source of truth after a failure.
                state = State::load(&cfg.state_path())?;
            }
        }
    }

    for task in relay_tasks {
        task.abort();
    }
    Ok(())
}
