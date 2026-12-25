use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::paths::PathFilter;
use crate::project::Project;

/// Server body cap is 16 MB; staying well under leaves room for JSON escaping.
pub const DEFAULT_MAX_BATCH_BYTES: usize = 4 * 1024 * 1024;
/// Bounds disk use while the server is down for a long time.
pub const DEFAULT_SPOOL_MAX_BYTES: u64 = 512 * 1024 * 1024;
/// The standard OTLP/HTTP port, so tools' default endpoint works.
pub const DEFAULT_RELAY_LISTEN: &str = "127.0.0.1:4318";
/// Name of the target built from the single-server settings.
pub const DEFAULT_TARGET: &str = "default";

/// One HUSK server the collector ships to. A thick install has a local
/// target and maybe remote ones; each keeps its own cursors, spool and key.
#[derive(Debug, Clone)]
pub struct Target {
    pub name: String,
    pub url: String,
    pub api_key: String,
    /// Path prefixes never sent to this target (on top of the global ones).
    pub exclude_paths: Vec<PathBuf>,
    /// When set, only lines whose git remote matches one of these globs.
    pub include_remotes: Vec<String>,
    pub exclude_remotes: Vec<String>,
    /// OTel exports carry no repository or folder, so filters can't apply to
    /// them; a filtered target doesn't get them unless this is set.
    pub relay_otlp: bool,
}

impl Target {
    /// Cursors and spool belong to one server. The first server a target name
    /// had keeps `targets/<name>`; any later one gets a folder inside it.
    pub fn dir(&self, husk_home: &Path) -> PathBuf {
        let base = base_dir(husk_home, &self.name);
        let id = server_id(&self.url);
        match recorded_server(&base) {
            Ok(Some(owner)) if server_id(&owner) != id => {
                base.join(format!("server-{}", short_hash(&id)))
            }
            _ => base,
        }
    }

    /// Whether this server is the one `targets/<name>` belongs to.
    pub fn owns_base_dir(&self, husk_home: &Path) -> bool {
        self.dir(husk_home) == base_dir(husk_home, &self.name)
    }

    /// Record which server `targets/<name>` belongs to, if nothing has yet.
    pub fn claim_dir(&self, husk_home: &Path) -> Result<()> {
        claim(husk_home, &self.name, &self.url)
    }

    pub fn state_path(&self, husk_home: &Path) -> PathBuf {
        self.dir(husk_home).join("state.json")
    }

    pub fn spool_dir(&self, husk_home: &Path) -> PathBuf {
        self.dir(husk_home).join("otlp-spool")
    }

    pub fn accepts_path(&self, path: &Path) -> bool {
        PathFilter::new(&self.exclude_paths).allows(path)
    }

    pub fn filters_remotes(&self) -> bool {
        !self.include_remotes.is_empty() || !self.exclude_remotes.is_empty()
    }

    /// `include_remotes` looks at origin, or at every remote when there is no
    /// origin. `exclude_remotes` looks at every remote, and lets nothing
    /// through unless git listed them all. Case is ignored.
    pub fn accepts_project(&self, project: Option<&Project>) -> bool {
        if !self.filters_remotes() {
            return true;
        }
        let Some(project) = project else {
            return false;
        };
        let remotes = project.remotes.known();
        let matches = |globs: &[String], remote: &String| {
            let remote = remote.to_lowercase();
            globs.iter().any(|g| glob_match(&g.to_lowercase(), &remote))
        };
        let is_included = self.include_remotes.is_empty()
            || match &project.git_remote {
                Some(origin) => matches(&self.include_remotes, origin),
                None => remotes.iter().any(|r| matches(&self.include_remotes, r)),
            };
        let is_cleared = self.exclude_remotes.is_empty()
            || (project.remotes.is_complete()
                && !remotes.iter().any(|r| matches(&self.exclude_remotes, r)));
        is_included && is_cleared
    }
}

const SERVER_FILE: &str = "server-url";

fn base_dir(husk_home: &Path, target: &str) -> PathBuf {
    husk_home.join("targets").join(target)
}

fn recorded_server(base: &Path) -> Result<Option<String>> {
    let text = read_optional(&base.join(SERVER_FILE))?.unwrap_or_default();
    let url = text.trim();
    Ok((!url.is_empty()).then(|| url.to_string()))
}

fn claim(husk_home: &Path, target: &str, url: &str) -> Result<()> {
    let base = base_dir(husk_home, target);
    if recorded_server(&base)?.is_some() {
        return Ok(());
    }
    crate::files::replace(&base.join(SERVER_FILE), url.as_bytes())
}

pub(crate) fn claim_current_servers(husk_home: &Path) -> Result<()> {
    let section = read_section(husk_home)?;
    if section.targets.is_empty() {
        let url = match section.server_url {
            Some(url) => Some(url),
            None => read_credentials(husk_home)?.url,
        };
        return url.map_or(Ok(()), |url| claim(husk_home, DEFAULT_TARGET, &url));
    }
    section
        .targets
        .iter()
        .filter(|t| is_target_name(&t.name))
        .try_for_each(|t| claim(husk_home, &t.name, &t.url))
}

fn server_id(url: &str) -> String {
    url.trim_end_matches('/')
        .to_ascii_lowercase()
        .replacen("://localhost", "://127.0.0.1", 1)
}

pub(crate) fn is_same_server(a: &str, b: &str) -> bool {
    server_id(a.trim()) == server_id(b.trim())
}

fn short_hash(text: &str) -> String {
    Sha256::digest(text)
        .iter()
        .take(6)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// `*` matches any run of characters, including `/`; everything else is literal.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == text;
    }
    let (first, rest) = (parts[0], &parts[1..]);
    let Some(mut remaining) = text.strip_prefix(first) else {
        return false;
    };
    let last = rest[rest.len() - 1];
    for part in &rest[..rest.len() - 1] {
        match remaining.find(part) {
            Some(i) => remaining = &remaining[i + part.len()..],
            None => return false,
        }
    }
    remaining.len() >= last.len() && remaining.ends_with(last)
}

#[derive(Debug, Clone)]
pub struct Config {
    pub targets: Vec<Target>,
    pub host: String,
    /// `~/.husk`: credentials, husk.toml, per-target state.
    pub husk_home: PathBuf,
    /// `~/.claude`
    pub claude_dir: PathBuf,
    /// `~/.codex`
    pub codex_dir: PathBuf,
    /// pi's session store (`locations::pi_store`).
    pub pi_store: crate::locations::PiStore,
    /// opencode's SQLite database (`locations::opencode_db`).
    pub opencode_db: PathBuf,
    pub sources: Vec<String>,
    /// Never sent to any target.
    pub exclude_paths: Vec<PathBuf>,
    pub max_batch_bytes: usize,
    pub spool_max_bytes: u64,
    pub relay_listen: std::net::SocketAddr,
}

impl Config {
    pub fn source_enabled(&self, name: &str) -> bool {
        self.sources.iter().any(|s| s == name)
    }

    pub fn is_excluded(&self, path: &Path) -> bool {
        !PathFilter::new(&self.exclude_paths).allows(path)
    }
}

#[derive(Deserialize, Default)]
struct FileConfig {
    collector: Option<CollectorSection>,
}

#[derive(Deserialize, Default)]
struct CollectorSection {
    server_url: Option<String>,
    host: Option<String>,
    sources: Option<Vec<String>>,
    exclude_paths: Option<Vec<String>>,
    max_batch_bytes: Option<usize>,
    spool_max_bytes: Option<u64>,
    relay_listen: Option<String>,
    relay_otlp: Option<bool>,
    #[serde(default)]
    targets: Vec<TargetSection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TargetSection {
    name: String,
    url: String,
    #[serde(default)]
    exclude_paths: Vec<String>,
    #[serde(default)]
    include_remotes: Vec<String>,
    #[serde(default)]
    exclude_remotes: Vec<String>,
    relay_otlp: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Credentials {
    url: Option<String>,
    api_key: Option<String>,
    #[serde(default)]
    targets: BTreeMap<String, TargetCredentials>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TargetCredentials {
    api_key: String,
}

/// Values from the environment, passed in so resolution is testable.
#[derive(Default)]
struct EnvOverrides {
    url: Option<String>,
    api_key: Option<String>,
}

fn home_dir() -> Result<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .context("HOME is not set")
}

pub fn husk_home() -> Result<PathBuf> {
    match std::env::var_os("HUSK_HOME") {
        Some(dir) => Ok(PathBuf::from(dir)),
        None => Ok(home_dir()?.join(".husk")),
    }
}

fn expand_tilde(raw: &str, home: &Path) -> PathBuf {
    match raw.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => PathBuf::from(raw),
    }
}

fn expand_all(raw: &[String], home: &Path) -> Vec<PathBuf> {
    raw.iter().map(|p| expand_tilde(p, home)).collect()
}

fn is_target_name(name: &str) -> bool {
    (1..=32).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

/// Claude Code's config folder, following its own `CLAUDE_CONFIG_DIR`.
pub fn claude_dir() -> Result<PathBuf> {
    let dir = ["HUSK_CLAUDE_DIR", "CLAUDE_CONFIG_DIR"]
        .into_iter()
        .filter_map(std::env::var_os)
        .find(|v| !v.is_empty());
    match dir {
        Some(dir) => Ok(PathBuf::from(dir)),
        None => Ok(home_dir()?.join(".claude")),
    }
}

fn read_section(husk_home: &Path) -> Result<CollectorSection> {
    let path = husk_home.join("husk.toml");
    let file: FileConfig = match read_optional(&path)? {
        Some(text) => {
            toml::from_str(&text).with_context(|| format!("parsing {}", path.display()))?
        }
        None => FileConfig::default(),
    };
    Ok(file.collector.unwrap_or_default())
}

fn read_credentials(husk_home: &Path) -> Result<Credentials> {
    let path = husk_home.join("credentials.json");
    match read_optional(&path)? {
        Some(text) => {
            serde_json::from_str(&text).with_context(|| format!("parsing {}", path.display()))
        }
        None => Ok(Credentials::default()),
    }
}

fn relay_listen_of(section: &CollectorSection) -> Result<std::net::SocketAddr> {
    section
        .relay_listen
        .as_deref()
        .unwrap_or(DEFAULT_RELAY_LISTEN)
        .parse()
        .context("[collector] relay_listen must be host:port")
}

/// Where the relay listens, readable before any server is set up.
pub fn relay_listen(husk_home: &Path) -> Result<std::net::SocketAddr> {
    relay_listen_of(&read_section(husk_home)?)
}

fn system_hostname() -> String {
    std::process::Command::new("hostname")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown-host".to_string())
}

fn check_key(name: &str, key: &str) -> Result<()> {
    if !key.starts_with("husk_") {
        bail!("API key for target {name} does not look like a HUSK key (expected husk_ prefix)");
    }
    Ok(())
}

/// Targets from `[[collector.targets]]`, or one `default` target from the
/// single-server settings when none are listed. Keys come from the
/// environment or credentials.json, never from husk.toml.
fn resolve_targets(
    section: &CollectorSection,
    creds: &Credentials,
    env: &EnvOverrides,
    url_override: Option<String>,
    home: &Path,
) -> Result<Vec<Target>> {
    let excludes_paths = section
        .exclude_paths
        .as_ref()
        .is_some_and(|p| !p.is_empty());
    if section.targets.is_empty() {
        let url = url_override
            .or_else(|| env.url.clone())
            .or_else(|| section.server_url.clone())
            .or_else(|| creds.url.clone())
            .context("no server URL: set HUSK_URL, [collector] server_url, or run `husk init`")?;
        let api_key = env
            .api_key
            .clone()
            .or_else(|| creds.api_key.clone())
            .context("no API key: set HUSK_API_KEY or run `husk init`")?;
        check_key(DEFAULT_TARGET, &api_key)?;
        return Ok(vec![Target {
            name: DEFAULT_TARGET.to_string(),
            url: url.trim_end_matches('/').to_string(),
            api_key,
            exclude_paths: vec![],
            include_remotes: vec![],
            exclude_remotes: vec![],
            relay_otlp: section.relay_otlp.unwrap_or(!excludes_paths),
        }]);
    }

    let mut targets = Vec::new();
    for t in &section.targets {
        if !is_target_name(&t.name) {
            bail!(
                "target name {:?} must be 1-32 characters of a-z, 0-9, - or _",
                t.name
            );
        }
        if targets.iter().any(|x: &Target| x.name == t.name) {
            bail!("target {} is listed twice", t.name);
        }
        let api_key = match creds.targets.get(&t.name) {
            Some(c) => c.api_key.clone(),
            None if t.name == DEFAULT_TARGET => env
                .api_key
                .clone()
                .or_else(|| creds.api_key.clone())
                .with_context(|| format!("no API key for target {}", t.name))?,
            None => bail!(
                "no API key for target {}: add targets.{}.apiKey to credentials.json",
                t.name,
                t.name
            ),
        };
        check_key(&t.name, &api_key)?;
        targets.push(Target {
            name: t.name.clone(),
            url: t.url.trim_end_matches('/').to_string(),
            api_key,
            exclude_paths: expand_all(&t.exclude_paths, home),
            include_remotes: t.include_remotes.clone(),
            exclude_remotes: t.exclude_remotes.clone(),
            relay_otlp: t.relay_otlp.or(section.relay_otlp).unwrap_or(
                t.include_remotes.is_empty()
                    && t.exclude_remotes.is_empty()
                    && t.exclude_paths.is_empty()
                    && !excludes_paths,
            ),
        });
    }
    Ok(targets)
}

pub(crate) fn read_optional(path: &Path) -> Result<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
    }
}

/// Precedence for the single-target form: CLI override, env vars,
/// `~/.husk/husk.toml` `[collector]`, then `~/.husk/credentials.json`.
pub fn load(server_url_override: Option<String>) -> Result<Config> {
    let home = home_dir()?;
    let husk_home = husk_home()?;
    let claude_dir = claude_dir()?;
    let env = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
    let codex_dir = env("HUSK_CODEX_DIR").map_or_else(
        || crate::locations::codex_home(&home, env("CODEX_HOME").as_deref()),
        PathBuf::from,
    );
    let opencode_db = env("HUSK_OPENCODE_DB").map_or_else(
        || crate::locations::opencode_db(&home, env("XDG_DATA_HOME").as_deref()),
        PathBuf::from,
    );
    let pi_store = crate::locations::pi_store(
        &home,
        env("PI_CODING_AGENT_DIR").as_deref(),
        env("PI_CODING_AGENT_SESSION_DIR").as_deref(),
    );

    let section = read_section(&husk_home)?;

    let creds = read_credentials(&husk_home)?;

    let env = EnvOverrides {
        url: std::env::var("HUSK_URL").ok(),
        api_key: std::env::var("HUSK_API_KEY").ok(),
    };
    let targets = resolve_targets(&section, &creds, &env, server_url_override, &home)?;

    let relay_listen = relay_listen_of(&section)?;

    let host = section.host.clone().unwrap_or_else(system_hostname);
    // The server refuses longer host names; fail here, not on every batch.
    // Counted in UTF-16 units, as the server's validator does.
    if host.is_empty() || host.encode_utf16().count() > 256 {
        bail!("[collector] host must be 1-256 characters");
    }
    let max_batch_bytes = section.max_batch_bytes.unwrap_or(DEFAULT_MAX_BATCH_BYTES);
    // The server caps a request at 16 MB and JSON escaping can double a line.
    if !(64 * 1024..=8 * 1024 * 1024).contains(&max_batch_bytes) {
        bail!("[collector] max_batch_bytes must be between 64 KiB and 8 MiB");
    }
    // The relay sends with the user's API key, so it only ever serves this machine.
    // Exactly the addresses the relay's Host check accepts.
    let loopback: [std::net::IpAddr; 2] = [
        std::net::Ipv4Addr::LOCALHOST.into(),
        std::net::Ipv6Addr::LOCALHOST.into(),
    ];
    if !loopback.contains(&relay_listen.ip()) {
        bail!("[collector] relay_listen must be 127.0.0.1 or [::1]");
    }

    Ok(Config {
        targets,
        host,
        husk_home,
        claude_dir,
        codex_dir,
        pi_store,
        opencode_db,
        // Every supported tool; one that isn't installed just has no files.
        sources: section.sources.clone().unwrap_or_else(|| {
            ["claude-code", "codex", "pi", "opencode"]
                .map(str::to_string)
                .to_vec()
        }),
        exclude_paths: expand_all(section.exclude_paths.as_deref().unwrap_or_default(), &home),
        max_batch_bytes,
        spool_max_bytes: section.spool_max_bytes.unwrap_or(DEFAULT_SPOOL_MAX_BYTES),
        relay_listen,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::Remotes;

    fn section(toml_text: &str) -> CollectorSection {
        let file: FileConfig = toml::from_str(toml_text).unwrap();
        file.collector.unwrap_or_default()
    }

    fn creds(json: &str) -> Credentials {
        serde_json::from_str(json).unwrap()
    }

    fn project(remote: Option<&str>) -> Project {
        Project {
            cwd: Some("/x".into()),
            git_remote: remote.map(str::to_string),
            git_branch: None,
            remotes: remote.map_or(Remotes::Some(vec![]), |r| Remotes::All(vec![r.to_string()])),
        }
    }

    #[test]
    fn tilde_expands_to_home() {
        let home = Path::new("/Users/me");
        assert_eq!(
            expand_tilde("~/code/secret", home),
            PathBuf::from("/Users/me/code/secret")
        );
        assert_eq!(expand_tilde("/abs", home), PathBuf::from("/abs"));
    }

    #[test]
    fn single_server_settings_become_the_default_target() {
        let targets = resolve_targets(
            &section("[collector]\nserver_url = \"http://local:3210/\"\n"),
            &creds(r#"{"apiKey":"husk_a"}"#),
            &EnvOverrides::default(),
            None,
            Path::new("/h"),
        )
        .unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].name, "default");
        assert_eq!(targets[0].url, "http://local:3210");
        assert!(targets[0].relay_otlp);
    }

    #[test]
    fn listed_targets_take_keys_from_credentials() {
        let s = section(
            r#"
            [[collector.targets]]
            name = "default"
            url = "http://127.0.0.1:3210"

            [[collector.targets]]
            name = "team"
            url = "https://husk.example.com"
            include_remotes = ["acme/*"]
            exclude_paths = ["~/code/private"]
            "#,
        );
        let c = creds(r#"{"apiKey":"husk_local","targets":{"team":{"apiKey":"husk_team"}}}"#);
        let targets = resolve_targets(
            &s,
            &c,
            &EnvOverrides::default(),
            None,
            Path::new("/Users/me"),
        )
        .unwrap();
        assert_eq!(targets[0].api_key, "husk_local");
        assert_eq!(targets[1].api_key, "husk_team");
        assert_eq!(
            targets[1].exclude_paths,
            [PathBuf::from("/Users/me/code/private")]
        );
        // Filtered by repository: OTel (no repository) is not relayed by default.
        assert!(!targets[1].relay_otlp);
    }

    #[test]
    fn a_target_without_a_key_is_an_error() {
        let s = section("[[collector.targets]]\nname = \"team\"\nurl = \"https://x\"\n");
        let err = resolve_targets(
            &s,
            &Credentials::default(),
            &EnvOverrides::default(),
            None,
            Path::new("/"),
        )
        .unwrap_err();
        assert!(err.to_string().contains("targets.team.apiKey"), "{err}");
    }

    #[test]
    fn target_names_are_checked() {
        for bad in ["", "Team", "a/b", "../x"] {
            let s = section(&format!(
                "[[collector.targets]]\nname = \"{bad}\"\nurl = \"https://x\"\n"
            ));
            let c = creds(&format!(
                r#"{{"targets":{{"{bad}":{{"apiKey":"husk_k"}}}}}}"#
            ));
            assert!(
                resolve_targets(&s, &c, &EnvOverrides::default(), None, Path::new("/")).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn remote_filters() {
        let t = Target {
            name: "team".into(),
            url: "https://x".into(),
            api_key: "husk_k".into(),
            exclude_paths: vec![],
            include_remotes: vec!["acme/*".into()],
            exclude_remotes: vec!["acme/Private*".into()],
            relay_otlp: false,
        };
        assert!(t.accepts_project(Some(&project(Some("acme/Infra/Repo")))));
        assert!(!t.accepts_project(Some(&project(Some("acme/PrivateStuff/x")))));
        assert!(!t.accepts_project(Some(&project(Some("Saturate/HUSK")))));
        assert!(!t.accepts_project(Some(&project(None))));
        assert!(!t.accepts_project(None));

        let open = Target {
            include_remotes: vec![],
            exclude_remotes: vec!["Saturate/private-*".into()],
            ..t
        };
        assert!(!open.accepts_project(None));
        assert!(!open.accepts_project(Some(&project(None))));
        let plain_folder = Project {
            remotes: Remotes::All(vec![]),
            ..project(None)
        };
        assert!(open.accepts_project(Some(&plain_folder)));
        assert!(open.accepts_project(Some(&project(Some("Saturate/HUSK")))));
        assert!(!open.accepts_project(Some(&project(Some("Saturate/private-notes")))));
    }

    #[test]
    fn otel_is_not_relayed_by_default_once_anything_is_excluded() {
        let relayed = |toml_text: &str| {
            resolve_targets(
                &section(toml_text),
                &creds(r#"{"url":"http://x","apiKey":"husk_a"}"#),
                &EnvOverrides::default(),
                None,
                Path::new("/h"),
            )
            .unwrap()[0]
                .relay_otlp
        };
        let listed = "[[collector.targets]]\nname = \"default\"\nurl = \"http://x\"\n";
        assert!(relayed(""));
        assert!(relayed(listed));
        for filter in ["include_remotes", "exclude_remotes", "exclude_paths"] {
            assert!(
                !relayed(&format!("{listed}{filter} = [\"a\"]\n")),
                "{filter}"
            );
        }
        let global = "[collector]\nexclude_paths = [\"/a\"]\n";
        assert!(!relayed(global));
        assert!(!relayed(&format!("{global}{listed}")));
        assert!(relayed(&format!("{global}relay_otlp = true\n")));
    }

    #[test]
    fn each_server_keeps_its_own_cursors_under_one_target_name() {
        let home = tempfile::tempdir().unwrap();
        let at = |url: &str| Target {
            name: "default".into(),
            url: url.into(),
            api_key: "husk_k".into(),
            exclude_paths: vec![],
            include_remotes: vec![],
            exclude_remotes: vec![],
            relay_otlp: true,
        };
        let (old, new) = (at("http://localhost:3000"), at("https://husk.example.com"));
        let base = home.path().join("targets/default");
        assert_eq!(old.dir(home.path()), base);
        old.claim_dir(home.path()).unwrap();
        new.claim_dir(home.path()).unwrap();
        assert_eq!(old.dir(home.path()), base);
        assert_eq!(at("http://127.0.0.1:3000").dir(home.path()), base);
        assert_ne!(new.dir(home.path()), base);
        assert_ne!(new.spool_dir(home.path()), old.spool_dir(home.path()));
    }

    #[test]
    fn an_empty_server_file_leaves_the_cursors_where_they_are() {
        let home = tempfile::tempdir().unwrap();
        let base = home.path().join("targets/default");
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join(SERVER_FILE), "").unwrap();
        let target = resolve_targets(
            &section(""),
            &creds(r#"{"url":"http://x","apiKey":"husk_a"}"#),
            &EnvOverrides::default(),
            None,
            Path::new("/h"),
        )
        .unwrap()
        .remove(0);
        assert_eq!(target.dir(home.path()), base);
        target.claim_dir(home.path()).unwrap();
        let recorded = std::fs::read_to_string(base.join(SERVER_FILE)).unwrap();
        assert_eq!(recorded, "http://x");
    }

    #[test]
    fn globs() {
        assert!(glob_match("acme/*", "acme/a/b"));
        assert!(glob_match("*/HUSK", "Saturate/HUSK"));
        assert!(glob_match("a*b*c", "aXbYc"));
        assert!(!glob_match("a*b*c", "aXcYb"));
        assert!(glob_match("exact", "exact"));
        assert!(!glob_match("exact", "exactly"));
        assert!(glob_match("*", ""));
        assert!(!glob_match("ab*ab", "ab"));
    }

    #[test]
    fn global_exclusion_matches_path_prefixes_only() {
        let cfg = Config {
            targets: vec![],
            host: "h".into(),
            husk_home: "/tmp/h".into(),
            claude_dir: "/tmp/c".into(),
            codex_dir: "/tmp/x".into(),
            pi_store: crate::locations::PiStore::PerProject("/tmp/p".into()),
            opencode_db: "/tmp/o.db".into(),
            sources: vec![],
            exclude_paths: vec!["/Users/me/code/secret".into()],
            max_batch_bytes: 1,
            spool_max_bytes: 1,
            relay_listen: DEFAULT_RELAY_LISTEN.parse().unwrap(),
        };
        assert!(cfg.is_excluded(Path::new("/Users/me/code/secret/a.jsonl")));
        assert!(!cfg.is_excluded(Path::new("/Users/me/code/secret-other/a.jsonl")));
    }
}
