//! husk-collector: ships AI coding agent session logs to a HUSK server.

pub mod claude_settings;
pub mod collect;
pub mod config;
pub mod config_file;
pub mod cursor;
pub mod daemon;
pub mod files;
pub mod locations;
pub mod paths;
pub mod project;
pub mod relay;
pub mod session_context;
pub mod ship;
pub mod skills;
pub mod sources;
pub mod status;
pub mod usage;

/// Parse `YYYY-MM-DD` (UTC midnight) without a date crate.
pub fn parse_date(s: &str) -> Option<std::time::SystemTime> {
    let mut parts = s.split('-');
    let y: i64 = parts.next()?.parse().ok()?;
    let m: i64 = parts.next()?.parse().ok()?;
    let d: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // Days since 1970-01-01 (Howard Hinnant's days_from_civil).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = u64::try_from(days * 86_400).ok()?;
    Some(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn parses_dates() {
        assert_eq!(parse_date("1970-01-01"), Some(UNIX_EPOCH));
        assert_eq!(
            parse_date("2026-12-02"),
            Some(UNIX_EPOCH + Duration::from_secs(1_796_169_600))
        );
        assert_eq!(parse_date("2026-13-01"), None);
        assert_eq!(parse_date("yesterday"), None);
    }
}
