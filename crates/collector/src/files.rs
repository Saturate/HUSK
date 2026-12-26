use std::fs;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

use anyhow::{Context, Result};

pub const OWNER_ONLY: u32 = 0o600;

/// Replace a file through a temp file and rename. A symlink keeps pointing at
/// its target, which gets the new content; an existing file keeps its mode.
pub fn replace(path: &Path, bytes: &[u8]) -> Result<()> {
    let is_symlink = path.symlink_metadata().is_ok_and(|m| m.is_symlink());
    let real = if is_symlink {
        path.canonicalize()
            .with_context(|| format!("{} is a broken symlink", path.display()))?
    } else {
        path.to_path_buf()
    };
    let mode = fs::metadata(&real).map_or(OWNER_ONLY, |m| m.permissions().mode() & 0o777);
    if let Some(dir) = real.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut tmp = real.clone().into_os_string();
    tmp.push(format!(".husk-tmp-{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    let written = (|| -> std::io::Result<()> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(OWNER_ONLY)
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.set_permissions(fs::Permissions::from_mode(mode))?;
        f.sync_all()?;
        fs::rename(&tmp, &real)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written.with_context(|| format!("writing {}", real.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn a_symlinked_private_file_stays_a_symlink_and_private() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("dotfiles.json");
        let link = dir.path().join("settings.json");
        fs::write(&real, "old").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o600)).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        replace(&link, b"new").unwrap();
        assert!(link.symlink_metadata().unwrap().is_symlink());
        assert_eq!(fs::read_to_string(&real).unwrap(), "new");
        assert_eq!(mode(&real), 0o600);
    }

    #[test]
    fn modes_are_kept_and_new_files_are_owner_only() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old");
        fs::write(&old, "x").unwrap();
        fs::set_permissions(&old, fs::Permissions::from_mode(0o644)).unwrap();
        replace(&old, b"y").unwrap();
        assert_eq!(mode(&old), 0o644);
        let new = dir.path().join("sub/new");
        replace(&new, b"z").unwrap();
        assert_eq!(mode(&new), 0o600);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
