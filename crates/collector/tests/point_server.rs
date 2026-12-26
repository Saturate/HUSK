use std::fs;
use std::path::Path;
use std::process::{Command, Output};

const OLD: &str = "https://old.example.com";
const NEW: &str = "https://new.example.com";

fn point_server(home: &Path, url: &str) -> Output {
    Command::new(env!("CARGO_BIN_EXE_husk-collector"))
        .args(["point-server", url])
        .env("HUSK_HOME", home)
        .output()
        .unwrap()
}

fn home_with(config: Option<&str>) -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    fs::write(
        home.path().join("credentials.json"),
        format!(r#"{{"url":"{OLD}","apiKey":"husk_old"}}"#),
    )
    .unwrap();
    if let Some(text) = config {
        fs::write(home.path().join("husk.toml"), text).unwrap();
    }
    home
}

fn owner(home: &Path, target: &str) -> String {
    fs::read_to_string(home.join("targets").join(target).join("server-url")).unwrap()
}

#[test]
fn only_the_default_servers_url_changes_and_cursors_stay_with_the_old_one() {
    for config in [
        "# mine\n[collector]\n# where it goes\nserver_url = \"https://old.example.com\" # note\nhost = \"mac\"\n",
        "[[collector.targets]] # a\nname = \"default\"\nurl = \"https://old.example.com\" # b\n\n# c\n[[collector.targets]]\nname = \"team\"\nurl = \"https://team.example.com\"\n",
        "[collector]\ntargets = [\n  { name = \"default\", url = \"https://old.example.com\" }, # a\n  { name = \"team\", url = \"https://team.example.com\" },\n]\n",
    ] {
        let home = home_with(Some(config));
        let out = point_server(home.path(), NEW);
        assert!(out.status.success(), "{out:?}");
        assert_eq!(
            fs::read_to_string(home.path().join("husk.toml")).unwrap(),
            config.replace(OLD, NEW)
        );
        assert_eq!(owner(home.path(), "default"), OLD);
        if config.contains("team") {
            assert_eq!(owner(home.path(), "team"), "https://team.example.com");
        }
    }
}

#[test]
fn nothing_to_change_is_a_success_that_writes_no_config() {
    let home = home_with(None);
    assert!(point_server(home.path(), NEW).status.success());
    assert!(!home.path().join("husk.toml").exists());
    assert_eq!(owner(home.path(), "default"), OLD);

    let same = "[collector]\nserver_url = \"https://old.example.com/\"\n";
    let home = home_with(Some(same));
    assert!(point_server(home.path(), OLD).status.success());
    assert_eq!(
        fs::read_to_string(home.path().join("husk.toml")).unwrap(),
        same
    );
}

#[test]
fn anything_but_an_http_url_is_refused_before_a_file_changes() {
    let config = "[collector]\nserver_url = \"https://old.example.com\"\n";
    for url in ["", "new.example.com", "ftp://new.example.com", "http://"] {
        let home = home_with(Some(config));
        let out = point_server(home.path(), url);
        assert!(!out.status.success(), "{url}");
        assert!(
            String::from_utf8_lossy(&out.stderr).contains("http"),
            "{url}: {out:?}"
        );
        assert_eq!(
            fs::read_to_string(home.path().join("husk.toml")).unwrap(),
            config
        );
        assert!(!home.path().join("targets").exists());
    }
}
