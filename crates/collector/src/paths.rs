use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const MAX_DANGLING_LINKS: u8 = 16;

/// Where `path` really is. For a folder that is gone, the nearest parent still
/// there is resolved and the rest kept. None when that can't be determined.
pub fn real_path(path: &Path) -> Option<PathBuf> {
    resolve(path, MAX_DANGLING_LINKS)
}

fn resolve(path: &Path, links_left: u8) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    match path.canonicalize() {
        Ok(real) => return Some(real),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
        Err(_) => return None,
    }
    let name = path.file_name()?;
    let parent = resolve(path.parent()?, links_left)?;
    let joined = parent.join(name);
    match joined.read_link() {
        Ok(target) => resolve(&parent.join(target), links_left.checked_sub(1)?),
        Err(_) => Some(joined),
    }
}

fn comparable(path: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path.to_path_buf()
    }
}

/// Excluded path prefixes, matched as written and by where they really are.
/// Links and mounts are looked up when this is built, so build it anew to see
/// changes to them.
#[derive(Debug, Default)]
pub struct PathFilter {
    excluded: Vec<PathBuf>,
}

impl PathFilter {
    pub fn new<'a>(excluded: impl IntoIterator<Item = &'a PathBuf>) -> Self {
        let mut all = Vec::new();
        for path in excluded {
            all.push(comparable(path));
            all.extend(real_path(path).map(|real| comparable(&real)));
        }
        all.dedup();
        Self { excluded: all }
    }

    pub fn is_empty(&self) -> bool {
        self.excluded.is_empty()
    }

    /// False as well when it can't be determined where `path` is.
    pub fn allows(&self, path: &Path) -> bool {
        self.is_empty() || real_path(path).is_some_and(|real| self.allows_at(path, &real))
    }

    /// `allows` for a path whose `real_path` is already known.
    pub fn allows_at(&self, path: &Path, real: &Path) -> bool {
        [path, real]
            .into_iter()
            .map(comparable)
            .all(|p| !self.excluded.iter().any(|excluded| p.starts_with(excluded)))
    }
}
