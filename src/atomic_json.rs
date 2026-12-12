//! Durable replacement of pretty-printed reports and receipts.
use anyhow::{Context, Result};
use serde::Serialize;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) fn write(path: &Path, value: &impl Serialize) -> Result<()> {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let parent = path
        .parent()
        .context("missing JSON destination directory")?;
    let parent = Some(parent)
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let timestamp = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temporary = parent.join(format!(
        ".report-{}-{timestamp}-{sequence}.tmp",
        std::process::id()
    ));
    // Only clean up a file we successfully created. Other processes may
    // share both the directory and the same PID on a mounted volume.
    let mut output = BufWriter::new(File::create_new(&temporary)?);
    let result = (|| -> Result<()> {
        serde_json::to_writer_pretty(&mut output, value)?;
        output.write_all(b"\n")?;
        output.flush()?;
        output.get_ref().sync_all()?;
        drop(output);
        fs::rename(&temporary, path)?;
        File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDir;

    #[test]
    fn concurrent_reports_are_complete_and_do_not_share_staging_paths() -> Result<()> {
        let directory = TestDir::new()?;
        let path = directory.path().join("report.json");
        std::thread::scope(|scope| {
            let writers = (0..10)
                .map(|id| {
                    let path = &path;
                    scope.spawn(move || write(path, &vec![id; 1024]))
                })
                .collect::<Vec<_>>();
            for writer in writers {
                writer.join().expect("writer thread")?;
            }
            Ok::<_, anyhow::Error>(())
        })?;
        let bytes = fs::read(&path)?;
        assert!(bytes.ends_with(b"\n"));
        let result: Vec<usize> = serde_json::from_slice(&bytes)?;
        assert_eq!(result, vec![result[0]; 1024]);
        assert!(write(directory.path(), &0).is_err());
        assert_eq!(fs::read_dir(directory.path())?.count(), 1);
        Ok(())
    }
}
