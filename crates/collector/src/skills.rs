use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::Serialize;
use serde_json::Value;

use crate::config::{Config, Target};
use crate::paths::PathFilter;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Skill {
    pub name: String,
    pub plugin: Option<String>,
    pub description: String,
    pub lines: usize,
    pub broken_links: Vec<String>,
}

/// The Claude Code skills on this machine that `target` may hear about,
/// described without their text.
pub fn installed(cfg: &Config, target: &Target) -> Result<Vec<Skill>> {
    if !cfg.source_enabled("claude-code") || !target.accepts_project(None) {
        return Ok(vec![]);
    }
    let filter = PathFilter::new(cfg.exclude_paths.iter().chain(&target.exclude_paths));
    let mut roots = vec![(None, cfg.claude_dir.clone())];
    roots.extend(
        enabled_plugins(&cfg.claude_dir)
            .into_iter()
            .map(|(name, dir)| (Some(name), dir)),
    );

    let mut out = Vec::new();
    for (plugin, root) in roots {
        let skills = root.join("skills");
        let dirs = skill_dirs(&skills).unwrap_or_else(|e| {
            tracing::warn!("skipping {}: {e:#}", skills.display());
            vec![]
        });
        for dir in dirs {
            if !filter.allows(&dir) || !filter.allows(&dir.join("SKILL.md")) {
                continue;
            }
            let real = dir.canonicalize().unwrap_or_else(|_| dir.clone());
            let Some(folder) = dir.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let Ok(text) = std::fs::read_to_string(dir.join("SKILL.md")) else {
                continue;
            };
            let name = match &plugin {
                Some(p) => format!("{p}:{folder}"),
                None => folder.to_string(),
            };
            out.push(Skill {
                name,
                plugin: plugin.clone(),
                description: description(&text),
                lines: text.lines().count(),
                broken_links: broken_links(&text, &real),
            });
        }
    }
    Ok(out)
}

/// Skill folders are often symlinks into a repository, so links are followed.
fn skill_dirs(root: &Path) -> Result<Vec<PathBuf>> {
    let entries = match std::fs::read_dir(root) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.into()),
    };
    let mut out: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.join("SKILL.md").is_file())
        .collect();
    out.sort();
    Ok(out)
}

fn enabled_plugins(claude_dir: &Path) -> Vec<(String, PathBuf)> {
    let read = |path: PathBuf| -> Option<Value> {
        serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
    };
    let (Some(settings), Some(installed)) = (
        read(claude_dir.join("settings.json")),
        read(claude_dir.join("plugins/installed_plugins.json")),
    ) else {
        return vec![];
    };
    let Some(enabled) = settings["enabledPlugins"].as_object() else {
        return vec![];
    };
    enabled
        .iter()
        .filter(|(_, on)| on.as_bool() == Some(true))
        .filter_map(|(id, _)| {
            let path = installed["plugins"][id][0]["installPath"].as_str()?;
            let name = id.split('@').next()?;
            Some((name.to_string(), PathBuf::from(path)))
        })
        .collect()
}

fn frontmatter(text: &str) -> &str {
    text.strip_prefix("---")
        .and_then(|rest| rest.split_once("\n---"))
        .map_or("", |(head, _)| head)
}

/// Claude Code shows agents `when_to_use` appended to the description.
fn description(text: &str) -> String {
    [field(text, "description:"), field(text, "when_to_use:")]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" - ")
}

fn field(text: &str, key: &str) -> String {
    let mut lines = frontmatter(text)
        .lines()
        .skip_while(|l| !l.starts_with(key));
    let Some(first) = lines.next() else {
        return String::new();
    };
    let first = first[key.len()..].trim();
    let is_block_marker = matches!(first, "|" | ">" | "|-" | ">-" | "|+" | ">+");
    let mut parts = if is_block_marker { vec![] } else { vec![first] };
    parts.extend(
        lines
            .take_while(|l| l.is_empty() || l.starts_with([' ', '\t']))
            .map(str::trim)
            .filter(|l| !l.is_empty()),
    );
    let joined = parts.join(" ");
    for quote in ['"', '\''] {
        if let Some(inner) = joined
            .strip_prefix(quote)
            .and_then(|s| s.strip_suffix(quote))
        {
            return inner.to_string();
        }
    }
    joined
}

fn broken_links(text: &str, dir: &Path) -> Vec<String> {
    let mut broken = BTreeSet::new();
    let mut in_code = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        let prose: String = line.split('`').step_by(2).collect::<Vec<_>>().join("`");
        for rest in prose.split("](").skip(1) {
            let Some((link, _)) = rest.split_once(')') else {
                continue;
            };
            let file = link.split(['#', ' ']).next().unwrap_or_default();
            let is_local = !file.is_empty()
                && !file.contains(':')
                && !file.contains(['<', '{', '$', '*'])
                && !file.starts_with('/');
            if is_local && !dir.join(file).exists() {
                broken.insert(file.to_string());
            }
        }
    }
    broken.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn descriptions_are_read_from_plain_quoted_and_block_yaml() {
        for head in [
            "description: Does it. Use when asked.",
            "description: \"Does it. Use when asked.\"",
            "description: >-\n  Does it.\n  Use when asked.",
            "description: Does it.\n  Use when asked.",
        ] {
            let text = format!("---\nname: x\n{head}\nlicense: MIT\n---\n\n# X\n");
            assert_eq!(description(&text), "Does it. Use when asked.", "{head}");
        }
        assert_eq!(
            description("---\ndescription: Does it.\nwhen_to_use: \"When asked.\"\n---\n"),
            "Does it. - When asked."
        );
        assert_eq!(description("# No frontmatter\ndescription: body"), "");
    }

    #[test]
    fn only_local_links_to_missing_files_are_broken() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("there.md"), "").unwrap();
        let text = "[a](there.md#part) [b](gone.md) [c](https://x.dev/y.md) [d](#here) `[e](code.md)`\n```\n[f](fenced.md)\n```\n[g](sub/gone.md \"title\")";
        assert_eq!(broken_links(text, dir.path()), ["gone.md", "sub/gone.md"]);
    }
}
