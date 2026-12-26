use std::path::Path;

use anyhow::{Context, Result, bail};
use toml_edit::{DocumentMut, Item, TableLike, Value};

use crate::config::{DEFAULT_TARGET, claim_current_servers, is_same_server, read_optional};
use crate::files;

/// Change husk.toml in place, keeping its comments and layout. The file is
/// only written when something changed.
pub fn edit(husk_home: &Path, change: impl FnOnce(&mut DocumentMut) -> Result<()>) -> Result<()> {
    let path = husk_home.join("husk.toml");
    let before = read_optional(&path)?.unwrap_or_default();
    let mut doc: DocumentMut = before
        .parse()
        .with_context(|| format!("parsing {}", path.display()))?;
    change(&mut doc)?;
    let after = doc.to_string();
    if after == before {
        return Ok(());
    }
    files::replace(&path, after.as_bytes())
}

/// Make husk.toml name `url` wherever it names the default server, after
/// recording which servers the existing cursors belong to. Call this before
/// saving the new URL and key to credentials.json, where the old URL is read.
pub fn point_server(husk_home: &Path, url: &str) -> Result<()> {
    let is_http = reqwest::Url::parse(url)
        .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host());
    if !is_http {
        bail!("{url:?} is not an http:// or https:// URL");
    }
    let url = url.trim_end_matches('/');
    claim_current_servers(husk_home)?;
    edit(husk_home, |doc| {
        let Some(collector) = doc.get_mut("collector").and_then(Item::as_table_like_mut) else {
            return Ok(());
        };
        if collector.contains_key("server_url") {
            set_url(collector, "server_url", url);
        }
        match collector.get_mut("targets") {
            Some(Item::ArrayOfTables(targets)) => {
                for target in targets.iter_mut() {
                    point_if_default(target, url);
                }
            }
            Some(Item::Value(Value::Array(targets))) => {
                for target in targets.iter_mut().filter_map(Value::as_inline_table_mut) {
                    point_if_default(target, url);
                }
            }
            _ => {}
        }
        Ok(())
    })
}

fn point_if_default(target: &mut dyn TableLike, url: &str) {
    if target.get("name").and_then(Item::as_str) == Some(DEFAULT_TARGET) {
        set_url(target, "url", url);
    }
}

fn set_url(table: &mut dyn TableLike, key: &str, url: &str) {
    let Some(old) = table.get_mut(key).and_then(Item::as_value_mut) else {
        table.insert(key, toml_edit::value(url));
        return;
    };
    if old.as_str().is_some_and(|o| is_same_server(o, url)) {
        return;
    }
    let decor = old.decor().clone();
    *old = url.into();
    *old.decor_mut() = decor;
}
