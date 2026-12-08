use anyhow::{Context, Result};
use clap::{Parser, Subcommand};

use husk_collector::collect::{Collector, PassOptions, load_target_state};
use husk_collector::ship::Shipper;
use husk_collector::{config, daemon, parse_date, sources, status};

#[derive(Parser)]
#[command(
    name = "husk-collector",
    version,
    about = "Ship AI coding agent session logs to HUSK"
)]
struct Cli {
    /// Override the server URL (default: HUSK_URL, husk.toml, credentials.json)
    #[arg(long, global = true)]
    server_url: Option<String>,

    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Send all existing session logs once, then exit
    Backfill {
        /// Only files modified on or after this date (YYYY-MM-DD)
        #[arg(long)]
        since: Option<String>,
        /// Count what would be sent without sending or moving cursors
        #[arg(long)]
        dry_run: bool,
    },
    /// Ship new session-log lines continuously and relay OTLP exports
    Run {
        /// Seconds between rescans of the session logs
        #[arg(long, default_value_t = 2)]
        interval: u64,
        /// Don't start the local OTLP relay
        #[arg(long)]
        no_relay: bool,
        /// Only ship session logs modified on or after this date (YYYY-MM-DD)
        #[arg(long)]
        since: Option<String>,
    },
    /// Show configuration, server reachability and per-source progress
    Status,
    /// Claude Code status line hook: records the status JSON for the
    /// daemon, then runs COMMAND (your own status line) with the same input
    Statusline {
        #[arg(last = true)]
        command: Vec<String>,
    },
    /// Show (as JSON) or apply the changes that point Claude Code's OTel
    /// export and status line at this collector
    ClaudeSettings {
        /// Write the changes (the previous settings.json is backed up)
        #[arg(long)]
        apply: bool,
        /// Replace an OTel endpoint already set to somewhere else
        #[arg(long)]
        replace_endpoint: bool,
        /// Keep transcripts for 10 years when Claude Code would delete them within one
        #[arg(long)]
        keep_transcripts: bool,
    },
}

fn main() -> Result<std::process::ExitCode> {
    let cli = Cli::parse();
    // Runs every second inside Claude Code: no config, no runtime, no network.
    if let Command::Statusline { command } = &cli.command {
        return Ok(statusline(command));
    }
    if let Command::ClaudeSettings {
        apply,
        replace_endpoint,
        keep_transcripts,
    } = cli.command
    {
        claude_settings(
            apply,
            husk_collector::claude_settings::Choices {
                replace_endpoint,
                keep_transcripts,
            },
        )?;
        return Ok(std::process::ExitCode::SUCCESS);
    }
    run(cli)?;
    Ok(std::process::ExitCode::SUCCESS)
}

fn claude_settings(apply: bool, choices: husk_collector::claude_settings::Choices) -> Result<()> {
    use husk_collector::claude_settings as cs;
    let exe = std::env::current_exe()
        .and_then(|p| p.canonicalize())
        .context("locating husk-collector")?;
    let plan = cs::plan_for_this_machine(&exe, choices)?;
    let backup = if apply && !plan.changes.is_empty() {
        cs::apply(&plan)?
    } else {
        None
    };
    let mut out = serde_json::to_value(&plan)?;
    out["applied"] = (apply && !plan.changes.is_empty()).into();
    out["backup"] = serde_json::to_value(backup)?;
    println!("{}", serde_json::to_string_pretty(&out)?);
    Ok(())
}

fn statusline(command: &[String]) -> std::process::ExitCode {
    use std::io::Read;
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0);
    // Recording is best effort: a broken status line is worse than a missed sample.
    if let Some(home) = husk_collector::statusline::husk_home() {
        let _ = husk_collector::statusline::record(&home, &input, now_ms);
    }
    husk_collector::statusline::passthrough(command, &input)
}

#[tokio::main(flavor = "current_thread")]
async fn run(cli: Cli) -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("HUSK_LOG")
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .with_writer(std::io::stderr)
        .init();

    let cfg = config::load(cli.server_url)?;
    let srcs = sources::enabled_sources(&cfg);

    match cli.command {
        Command::Backfill { since, dry_run } => {
            let since = since
                .map(|s| parse_date(&s).with_context(|| format!("invalid --since date: {s}")))
                .transpose()?;
            for target in &cfg.targets {
                let shipper = Shipper::new(&target.url, &target.api_key, &cfg.host)?;
                let mut state = load_target_state(&cfg, target)?;
                let mut collector = Collector::new(&cfg, target, &shipper);
                let summary = collector
                    .pass(&srcs, &mut state, &PassOptions { since, dry_run })
                    .await
                    .with_context(|| format!("target {}", target.name))?;
                println!(
                    "{}: {} files ({} with new data), {} lines {}, {} accepted, {} filtered, {} kept as blobs (too large to batch), {} skipped (over 32 MB), {} batches; {} side files, {} uploaded, {} too large",
                    target.name,
                    summary.files_seen,
                    summary.files_with_new_data,
                    summary.lines_sent,
                    if dry_run { "would be sent" } else { "sent" },
                    summary.lines_accepted,
                    summary.lines_filtered,
                    summary.lines_stored_as_blobs,
                    summary.lines_skipped,
                    summary.batches,
                    summary.blobs_seen,
                    summary.blobs_uploaded,
                    summary.blobs_skipped
                );
            }
        }
        Command::Run {
            interval,
            no_relay,
            since,
        } => {
            let since = since
                .map(|s| parse_date(&s).with_context(|| format!("invalid --since date: {s}")))
                .transpose()?;
            let opts = daemon::RunOptions {
                interval: std::time::Duration::from_secs(interval.max(1)),
                relay_addr: (!no_relay).then_some(cfg.relay_listen),
                since,
            };
            daemon::run(&cfg, opts, shutdown_signal()).await?;
        }
        Command::Status => status::print(&cfg, &srcs).await?,
        Command::Statusline { .. } | Command::ClaudeSettings { .. } => {
            unreachable!("handled before the runtime starts")
        }
    }
    Ok(())
}

/// launchd/systemd stop services with SIGTERM; a terminal sends SIGINT.
async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {}
        () = term => {}
    }
    tracing::info!("shutting down");
}
