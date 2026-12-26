use anyhow::Result;

use crate::collect::load_target_state;
use crate::config::{Config, Target};
use crate::cursor::State;
use crate::paths::PathFilter;
use crate::ship::Shipper;
use crate::sources::{FileSource, is_never_collect};

#[derive(Debug, Default, PartialEq)]
pub struct SourceStatus {
    pub name: &'static str,
    pub files: u64,
    pub bytes_total: u64,
    pub bytes_shipped: u64,
    pub files_pending: u64,
    pub skipped_lines: u64,
    pub unreadable_folders: usize,
}

pub fn source_status(
    source: &dyn FileSource,
    cfg: &Config,
    target: &Target,
    state: &State,
) -> SourceStatus {
    let found = source.discover();
    let filter = PathFilter::new(cfg.exclude_paths.iter().chain(&target.exclude_paths));
    let mut st = SourceStatus {
        name: source.name(),
        unreadable_folders: found.unreadable.len(),
        ..Default::default()
    };
    for path in found.files {
        if is_never_collect(&path) || !filter.allows(&path) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let rel = path
            .strip_prefix(source.root())
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let stream = state.streams.get(&format!("{}:{rel}", source.name()));
        let shipped = stream.map(|s| s.offset.min(meta.len())).unwrap_or(0);
        st.files += 1;
        st.bytes_total += meta.len();
        st.bytes_shipped += shipped;
        st.skipped_lines += stream.map(|s| s.skipped_lines).unwrap_or(0);
        if shipped < meta.len() {
            st.files_pending += 1;
        }
    }
    st
}

fn human(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["B", "KB", "MB", "GB"];
    let mut v = bytes as f64;
    let mut unit = 0;
    while v >= 1024.0 && unit < UNITS.len() - 1 {
        v /= 1024.0;
        unit += 1;
    }
    format!("{v:.1} {}", UNITS[unit])
}

pub async fn print(cfg: &Config, sources: &[Box<dyn FileSource>]) -> Result<()> {
    println!("host     {}", cfg.host);
    println!("home     {}", cfg.husk_home.display());
    for target in &cfg.targets {
        let shipper = Shipper::new(&target.url, &target.api_key, &cfg.host)?;
        let state = load_target_state(cfg, target)?;
        let reachable = if shipper.healthy().await {
            "reachable"
        } else {
            "UNREACHABLE"
        };
        println!();
        println!("target   {}  {}  ({reachable})", target.name, target.url);
        if !target.include_remotes.is_empty() {
            println!("only     {}", target.include_remotes.join(", "));
        }
        if !target.exclude_remotes.is_empty() {
            println!("never    {}", target.exclude_remotes.join(", "));
        }
        println!(
            "otel     {}",
            if target.relay_otlp {
                "relayed"
            } else {
                "not relayed"
            }
        );
        println!(
            "{:<12} {:>7} {:>10} {:>10} {:>8} {:>8}",
            "source", "files", "on disk", "read", "pending", "skipped"
        );
        for source in sources {
            let s = source_status(source.as_ref(), cfg, target, &state);
            println!(
                "{:<12} {:>7} {:>10} {:>10} {:>8} {:>8}",
                s.name,
                s.files,
                human(s.bytes_total),
                human(s.bytes_shipped),
                s.files_pending,
                s.skipped_lines
            );
            if s.unreadable_folders > 0 {
                println!("{:<12} {} folders can't be read", "", s.unreadable_folders);
            }
        }
    }
    Ok(())
}
