//! Wikimedia's dump files, as Toolforge mounts them read-only on every job.
//!
//! Reading a mounted file avoids a slow download. Callers still compare the
//! file with what the web server or dump inventory announces.

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};

/// Mounted copy of `https://dumps.wikimedia.org/`.
pub(crate) const ROOT: &str = "/public/dumps/public";
const URL_PREFIX: &str = "https://dumps.wikimedia.org/";

/// The mounted copy of `url`, if it is complete: exactly `bytes` long.
pub(crate) fn local_copy(root: &Path, url: &str, bytes: u64) -> Option<PathBuf> {
    let relative = Path::new(url.strip_prefix(URL_PREFIX)?);
    let plain = |part: Component<'_>| matches!(part, Component::Normal(_));
    let path = root.join(relative);
    let complete = fs::metadata(&path).is_ok_and(|file| file.is_file() && file.len() == bytes);
    (relative.components().all(plain) && complete).then_some(path)
}

/// Read a mounted copy of `url` from byte `start`.
pub(crate) fn open(root: &Path, url: &str, bytes: u64, start: u64) -> Option<impl Read + use<>> {
    let mut file = File::open(local_copy(root, url, bytes)?).ok()?;
    file.seek(SeekFrom::Start(start)).ok()?;
    Some(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDir;
    use anyhow::Result;

    #[test]
    fn only_a_complete_file_of_the_dump_site_is_used() -> Result<()> {
        let root = TestDir::new()?;
        fs::create_dir_all(root.path().join("other"))?;
        fs::write(root.path().join("other/a.bz2"), b"abcdef")?;
        let url = "https://dumps.wikimedia.org/other/a.bz2";
        assert_eq!(
            local_copy(root.path(), url, 6),
            Some(root.path().join("other/a.bz2"))
        );
        for (url, bytes) in [
            (url, 7),
            ("https://dumps.wikimedia.org/other/missing.bz2", 6),
            ("https://dumps.wikimedia.org/other/../other/a.bz2", 6),
            ("https://example.org/other/a.bz2", 6),
        ] {
            assert_eq!(local_copy(root.path(), url, bytes), None, "{url} {bytes}");
        }
        let mut rest = String::new();
        open(root.path(), url, 6, 4)
            .expect("complete file")
            .read_to_string(&mut rest)?;
        assert_eq!(rest, "ef");
        Ok(())
    }
}
