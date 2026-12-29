//! Moves the edit-review files of a candidate to the data that the publisher checks it against.

use super::generation::{
    exists, generation_dir, load, publish_current_pointer, remove_directory_tree,
};
use anyhow::{Context, Result};
use std::fs;
use std::path::Path;

/// Production's own files for the month are replaced: the newest candidate was computed from
/// these, and the publisher accepts it only with the same ones. Both folders must be on one
/// file system, because the files are recognised by their times too.
pub(crate) fn hand_over_sources(from: &Path, to: &Path, wiki: &str, snapshot: &str) -> Result<()> {
    if !exists(from, wiki, snapshot) {
        return Ok(());
    }
    load(from, wiki, snapshot)?;
    let source = generation_dir(from, wiki, snapshot)?;
    let target = generation_dir(to, wiki, snapshot)?;
    if target.exists() {
        remove_directory_tree(&target)?;
    }
    fs::create_dir_all(target.parent().context("review files have no folder")?)?;
    fs::rename(&source, &target)
        .with_context(|| format!("could not move review files to {}", target.display()))?;
    publish_current_pointer(to, wiki, &load(to, wiki, snapshot)?)
}
