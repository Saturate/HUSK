use anyhow::Result;

use crate::config::Config;
use crate::cursor::State;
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
}

pub fn source_status(source: &dyn FileSource, cfg: &Config, state: &State) -> Result<SourceStatus> {
    let mut st = SourceStatus {
        name: source.name(),
        ..Default::default()
    };
    for path in source.discover()? {
        if is_never_collect(&path) || cfg.is_excluded(&path) {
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
    Ok(st)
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

pub async fn print(cfg: &Config, shipper: &Shipper, sources: &[Box<dyn FileSource>]) -> Result<()> {
    let state = State::load(&cfg.state_path())?;
    println!(
        "server   {}  ({})",
        cfg.server_url,
        if shipper.healthy().await {
            "reachable"
        } else {
            "UNREACHABLE"
        }
    );
    println!("host     {}", cfg.host);
    println!("state    {}", cfg.state_path().display());
    println!();
    println!(
        "{:<12} {:>7} {:>10} {:>10} {:>8} {:>8}",
        "source", "files", "on disk", "shipped", "pending", "skipped"
    );
    for source in sources {
        let s = source_status(source.as_ref(), cfg, &state)?;
        println!(
            "{:<12} {:>7} {:>10} {:>10} {:>8} {:>8}",
            s.name,
            s.files,
            human(s.bytes_total),
            human(s.bytes_shipped),
            s.files_pending,
            s.skipped_lines
        );
    }
    Ok(())
}
