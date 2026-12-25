use std::fs;
use std::path::{Path, PathBuf};

use husk_collector::config::{Config, Target};
use husk_collector::locations::PiStore;
use husk_collector::skills::installed;

fn write_skill(root: &Path, folder: &str) {
    let dir = root.join("skills").join(folder);
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("SKILL.md"),
        "---\nname: x\ndescription: Use when testing.\n---\nBody that must not leave the machine\n",
    )
    .unwrap();
}

fn config(claude_dir: &Path) -> Config {
    Config {
        targets: vec![],
        host: "h".into(),
        husk_home: PathBuf::from("/nonexistent"),
        claude_dir: claude_dir.to_path_buf(),
        codex_dir: PathBuf::from("/nonexistent"),
        pi_store: PiStore::PerProject(PathBuf::from("/nonexistent")),
        opencode_db: PathBuf::from("/nonexistent"),
        sources: vec!["claude-code".into()],
        exclude_paths: vec![],
        max_batch_bytes: 1,
        spool_max_bytes: 1,
        relay_listen: "127.0.0.1:4318".parse().unwrap(),
    }
}

fn target() -> Target {
    Target {
        name: "default".into(),
        url: "http://127.0.0.1:1".into(),
        api_key: "husk_k".into(),
        exclude_paths: vec![],
        include_remotes: vec![],
        exclude_remotes: vec![],
        relay_otlp: true,
    }
}

fn names(cfg: &Config, target: &Target) -> Vec<String> {
    let skills = installed(cfg, target).unwrap();
    assert!(!serde_json::to_string(&skills).unwrap().contains("Body"));
    skills.into_iter().map(|s| s.name).collect()
}

#[test]
fn lists_own_skills_and_those_of_enabled_plugins() {
    let dir = tempfile::tempdir().unwrap();
    let claude = dir.path().canonicalize().unwrap();
    write_skill(&claude, "mine");
    write_skill(&claude.join("cache/on"), "a");
    write_skill(&claude.join("cache/off"), "b");
    fs::create_dir_all(claude.join("plugins")).unwrap();
    fs::write(
        claude.join("settings.json"),
        r#"{"enabledPlugins":{"on@m":true,"off@m":false}}"#,
    )
    .unwrap();
    let entry = |p: &str| serde_json::json!([{ "installPath": claude.join("cache").join(p) }]);
    fs::write(
        claude.join("plugins/installed_plugins.json"),
        serde_json::json!({ "plugins": { "on@m": entry("on"), "off@m": entry("off") } })
            .to_string(),
    )
    .unwrap();
    assert_eq!(names(&config(&claude), &target()), ["mine", "on:a"]);
}

#[test]
fn an_excluded_folder_stays_out_also_through_a_symlink() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    write_skill(&root.join("private"), "secret");
    write_skill(&root.join("claude"), "open");
    std::os::unix::fs::symlink(
        root.join("private/skills/secret"),
        root.join("claude/skills/secret"),
    )
    .unwrap();
    let mut cfg = config(&root.join("claude"));
    assert_eq!(names(&cfg, &target()), ["open", "secret"]);
    cfg.exclude_paths = vec![root.join("private")];
    assert_eq!(names(&cfg, &target()), ["open"]);
}

#[test]
fn a_target_limited_to_some_repositories_gets_no_skills() {
    let dir = tempfile::tempdir().unwrap();
    write_skill(dir.path(), "mine");
    let mut included = target();
    included.include_remotes = vec!["work/*".into()];
    let mut excluded = target();
    excluded.exclude_remotes = vec!["work/*".into()];
    for limited in [included, excluded] {
        assert!(names(&config(dir.path()), &limited).is_empty());
    }
}

#[test]
fn a_skill_file_linked_from_an_excluded_folder_stays_out() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    write_skill(&root.join("private"), "secret");
    fs::create_dir_all(root.join("claude/skills/mine")).unwrap();
    std::os::unix::fs::symlink(
        root.join("private/skills/secret/SKILL.md"),
        root.join("claude/skills/mine/SKILL.md"),
    )
    .unwrap();
    let mut cfg = config(&root.join("claude"));
    assert_eq!(names(&cfg, &target()), ["mine"]);
    cfg.exclude_paths = vec![root.join("private")];
    assert!(names(&cfg, &target()).is_empty());
}
