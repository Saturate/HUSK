use std::collections::HashMap;
use std::process::Command;

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Project {
    pub cwd: Option<String>,
    pub git_remote: Option<String>,
    pub git_branch: Option<String>,
}

/// Resolves a working directory to its git remote. Runs `git` once per
/// directory; the server can't do this in remote mode because it can't see
/// the developer's disk.
#[derive(Default)]
pub struct ProjectResolver {
    remotes: HashMap<String, Option<String>>,
}

impl ProjectResolver {
    pub fn resolve(
        &mut self,
        cwd: Option<&str>,
        branch: Option<String>,
        remote_url: Option<&str>,
    ) -> Option<Project> {
        let cwd = cwd?;
        let remote = match remote_url.and_then(normalize_remote) {
            Some(r) => Some(r),
            None => self
                .remotes
                .entry(cwd.to_string())
                .or_insert_with(|| git_remote(cwd))
                .clone(),
        };
        Some(Project {
            cwd: Some(cwd.to_string()),
            git_remote: remote,
            git_branch: branch,
        })
    }
}

fn git_remote(cwd: &str) -> Option<String> {
    let out = Command::new("git")
        .args(["-C", cwd, "remote", "get-url", "origin"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    normalize_remote(String::from_utf8_lossy(&out.stdout).trim())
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
                "https://norriq@dev.azure.com/norriq/Proj/_git/repo",
                "norriq/Proj/_git/repo",
            ),
            (
                "git@ssh.dev.azure.com:v3/norriq/Proj/repo",
                "norriq/Proj/repo",
            ),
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
}
