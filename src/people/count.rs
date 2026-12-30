//! Turns the history of each edition into its private file.

use super::role_log::RoleLog;
use super::{Run, dump, file, role_dates, roles};
use crate::in_parallel::map_in_order;
use crate::snapshot_plan::WikiId;
use anyhow::{Result, ensure};
use std::fs::{self, DirBuilder};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::time::Instant;
use tracing::info;

/// Count several editions side by side, or the files of a single one.
///
/// An edition that already has its file is skipped, so a stopped run can go on.
pub(super) fn editions(wikis: &[String], run: &Run, private: &Path) -> Result<()> {
    let months = run.months()?;
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(private)?;
    let alone = wikis.len() == 1;
    let (outer, inner) = if alone {
        (1, run.workers)
    } else {
        (run.workers, 1)
    };
    let count = |wiki: &String| {
        WikiId::new(wiki)?;
        let target = private.join(format!("{wiki}.bin"));
        let log = roles::log_file(private, wiki);
        if target.try_exists()? && log.try_exists()? {
            return Ok(());
        }
        let started = Instant::now();
        let parts = dump_files(wiki, run)?;
        let listed = role_dates::listed(&roles::dump_folder(wiki, run)?)?;
        let listed = listed.into_keys().collect();
        let counted = map_in_order(&parts, inner, |path| dump::count(path, months, &listed));
        let (mut rows, mut unlinked, mut changes) = (Vec::new(), 0, Vec::new());
        for part in counted {
            let part = part?;
            rows.extend(part.rows);
            unlinked += part.unlinked;
            changes.push(part.roles);
        }
        let (people_months, seconds) = (rows.len(), started.elapsed().as_secs());
        file::write(&target, rows, unlinked)?;
        let changes = RoleLog::together(changes);
        file::replace(&log, |file| Ok(serde_json::to_writer(file, &changes)?))?;
        info!(wiki, people_months, unlinked, seconds, "counted accounts");
        Ok(())
    };
    map_in_order(wikis, outer, count).into_iter().collect()
}

/// The files of an edition: one in all, or one per year or month.
fn dump_files(wiki: &str, run: &Run) -> Result<Vec<PathBuf>> {
    let version = &run.version;
    let folder = run.dumps_dir.join("mediawiki_history").join(version);
    let mut files = Vec::new();
    for entry in fs::read_dir(folder.join(wiki))? {
        let path = entry?.path();
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        if name.starts_with(&format!("{version}.{wiki}.")) && name.ends_with(".tsv.bz2") {
            files.push(path);
        }
    }
    ensure!(!files.is_empty(), "{wiki} has no history of {version}");
    files.sort();
    Ok(files)
}
