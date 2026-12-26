use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Project {
    pub cwd: Option<String>,
    pub git_remote: Option<String>,
    pub git_branch: Option<String>,
    #[serde(skip)]
    pub remotes: Remotes,
}

/// The remotes of a repository.
#[derive(Debug, Clone, PartialEq)]
pub enum Remotes {
    /// Listed by git; empty when it confirmed there are none.
    All(Vec<String>),
    /// Git couldn't list them, so there may be more than these.
    Some(Vec<String>),
}

impl Remotes {
    pub fn known(&self) -> &[String] {
        let (Self::All(remotes) | Self::Some(remotes)) = self;
        remotes
    }

    pub fn is_complete(&self) -> bool {
        matches!(self, Self::All(_))
    }
}

#[derive(Clone)]
struct GitRemotes {
    origin: Option<String>,
    all: Vec<String>,
}

const REMOTES_MAX_AGE: Duration = Duration::from_secs(60);

/// Resolves a working directory to its git remotes. Asks `git` at most once a
/// minute per directory; the server can't do this in remote mode because it
/// can't see the developer's disk.
pub struct ProjectResolver {
    asked: HashMap<String, (Instant, Option<GitRemotes>)>,
    max_age: Duration,
}

impl Default for ProjectResolver {
    fn default() -> Self {
        Self {
            asked: HashMap::new(),
            max_age: REMOTES_MAX_AGE,
        }
    }
}

impl ProjectResolver {
    pub fn resolve(
        &mut self,
        cwd: Option<&str>,
        branch: Option<String>,
        remote_url: Option<&str>,
    ) -> Option<Project> {
        let cwd = cwd?;
        let recorded = remote_url.and_then(normalize_remote);
        let from_git = self.ask_git(cwd);
        let remotes = match &from_git {
            Some(git) => Remotes::All(git.all.iter().chain(&recorded).cloned().collect()),
            None => Remotes::Some(recorded.iter().cloned().collect()),
        };
        Some(Project {
            cwd: Some(cwd.to_string()),
            git_remote: recorded.or_else(|| from_git.and_then(|g| g.origin)),
            git_branch: branch,
            remotes,
        })
    }

    fn ask_git(&mut self, cwd: &str) -> Option<GitRemotes> {
        if let Some((at, answer)) = self.asked.get(cwd)
            && at.elapsed() < self.max_age
        {
            return answer.clone();
        }
        let answer = git_remotes(Path::new(cwd));
        self.asked
            .insert(cwd.to_string(), (Instant::now(), answer.clone()));
        answer
    }
}

fn git_remotes(cwd: &Path) -> Option<GitRemotes> {
    let real = cwd.canonicalize().ok()?;
    let out = Command::new("git")
        .arg("-C")
        .arg(&real)
        .args(["remote", "-v"])
        .env("LC_ALL", "C")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .output()
        .ok()?;
    if !out.status.success() {
        let says_no_repository =
            String::from_utf8_lossy(&out.stderr).contains("not a git repository (or any");
        return (says_no_repository && !has_git_entry(&real)).then_some(GitRemotes {
            origin: None,
            all: vec![],
        });
    }
    parse_remotes(&String::from_utf8_lossy(&out.stdout))
}

fn has_git_entry(dir: &Path) -> bool {
    dir.ancestors().any(|d| {
        !matches!(d.join(".git").symlink_metadata(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    })
}

fn parse_remotes(listing: &str) -> Option<GitRemotes> {
    let mut remotes = GitRemotes {
        origin: None,
        all: vec![],
    };
    for line in listing.lines() {
        let (name, rest) = line.split_once('\t')?;
        let is_fetch = rest.contains(" (fetch)");
        let end = rest.rfind(" (fetch)").or_else(|| rest.rfind(" (push)"))?;
        let remote = normalize_remote(&rest[..end])?;
        if name == "origin" && is_fetch && remotes.origin.is_none() {
            remotes.origin = Some(remote.clone());
        }
        if !remotes.all.contains(&remote) {
            remotes.all.push(remote);
        }
    }
    Some(remotes)
}

/// `git@github.com:Saturate/HUSK.git`, `https://github.com/Saturate/HUSK`
/// → `Saturate/HUSK`. Host is dropped so SSH and HTTPS clones match.
pub fn normalize_remote(url: &str) -> Option<String> {
    let url = url.trim();
    if url.is_empty() {
        return None;
    }
    let path = if let Some((_, rest)) = url.split_once("://") {
        // scheme://[user@]host[:port]/path
        rest.split_once('/').map(|(_, p)| p)?
    } else if let Some((_, rest)) = url.split_once(':') {
        // scp-like: user@host:path (also ssh.dev.azure.com:v3/org/project/repo)
        rest.strip_prefix("v3/").unwrap_or(rest)
    } else {
        url
    };
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    (!path.is_empty()).then(|| percent_decode(path))
}

/// Azure DevOps remotes encode spaces in project names (`Integration%20Platform`).
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(hex) = s.get(i + 1..i + 3)
            && let Ok(b) = u8::from_str_radix(hex, 16)
        {
            out.push(b);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_common_remote_forms() {
        let cases = [
            ("git@github.com:Saturate/HUSK.git", "Saturate/HUSK"),
            ("https://github.com/Saturate/HUSK", "Saturate/HUSK"),
            ("https://github.com/Saturate/HUSK.git/", "Saturate/HUSK"),
            ("ssh://git@github.com:22/Saturate/HUSK.git", "Saturate/HUSK"),
            (
                "https://acme@dev.azure.com/acme/Proj/_git/repo",
                "acme/Proj/_git/repo",
            ),
            ("git@ssh.dev.azure.com:v3/acme/Proj/repo", "acme/Proj/repo"),
            (
                "https://dev.azure.com/org/Integration%20Platform/_git/App",
                "org/Integration Platform/_git/App",
            ),
            ("https://example.com/a/100%25done", "a/100%done"),
            ("https://example.com/a/bad%zz", "a/bad%zz"),
        ];
        for (input, expected) in cases {
            assert_eq!(
                normalize_remote(input).as_deref(),
                Some(expected),
                "{input}"
            );
        }
        assert_eq!(normalize_remote(""), None);
    }

    #[test]
    fn missing_cwd_yields_no_project() {
        assert_eq!(ProjectResolver::default().resolve(None, None, None), None);
    }

    #[test]
    fn every_remote_is_listed_and_origin_named() {
        let listing = "fork\tgit@github.com:me/x.git (fetch)\nfork\tgit@github.com:me/x.git (push)\norigin\thttps://github.com/acme/x (fetch) [blob:none]\norigin\tgit@github.com:acme/pushed.git (push)\n";
        let remotes = parse_remotes(listing).unwrap();
        assert_eq!(remotes.origin.as_deref(), Some("acme/x"));
        assert_eq!(remotes.all, ["me/x", "acme/x", "acme/pushed"]);
        assert!(parse_remotes("").unwrap().all.is_empty());
        assert!(parse_remotes("origin\thttps://example.com (fetch)\n").is_none());
    }

    #[test]
    fn a_remote_added_later_is_noticed() {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let status = Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(args)
                .status()
                .unwrap();
            assert!(status.success());
        };
        let mut resolver = ProjectResolver {
            max_age: Duration::ZERO,
            ..ProjectResolver::default()
        };
        let mut remotes = || {
            let project = resolver.resolve(dir.path().to_str(), None, None);
            project.unwrap().remotes
        };
        git(&["init", "-q"]);
        assert_eq!(remotes(), Remotes::All(vec![]));
        git(&["remote", "add", "origin", "git@github.com:acme/x.git"]);
        assert_eq!(remotes(), Remotes::All(vec!["acme/x".into()]));
    }
}
