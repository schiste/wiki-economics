//! Finds the themes of every page in the weekly search dump.

use crate::bz2_blocks::Bz2Reader;
use crate::read_ahead::ReadAhead;
use anyhow::{Context, Result, ensure};
use rayon::prelude::*;
use regex::bytes::Regex;
use std::fs;
use std::io::BufRead;
use std::path::{Path, PathBuf};

/// Themes indexed by page number, those already known first, and the date of the search dump they come from.
pub(super) fn page_themes(
    dumps: &Path,
    wiki: &str,
    known: &[(u32, u8)],
    themes: impl Fn(&[u8]) -> Option<u8> + Sync,
) -> Result<(String, Vec<u8>)> {
    let content = format!("index_name={wiki}_content");
    let mut weeks = Vec::new();
    for week in fs::read_dir(dumps)? {
        let week = week?;
        if week.path().join(&content).join("_SUCCESS").is_file() {
            weeks.push(week.file_name().to_string_lossy().into_owned());
        }
    }
    let week = weeks.into_iter().max().context("no complete search dump")?;
    let files = crate::storage::paths_with_extension(&dumps.join(&week).join(content), "bz2")?;
    let scan = |file: &PathBuf| scan(file, &themes).with_context(|| format!("reading {file:?}"));
    let found = files.par_iter().map(scan).collect::<Result<Vec<_>>>()?;
    let mut pages = Vec::new();
    for (page, mask) in known.iter().chain(found.iter().flatten()) {
        let page = *page as usize;
        pages.resize(pages.len().max(page + 1), 0);
        pages[page] = *mask;
    }
    Ok((week, pages))
}

fn scan(file: &Path, themes: &impl Fn(&[u8]) -> Option<u8>) -> Result<Vec<(u32, u8)>> {
    let page_number = Regex::new(r#"^\{"index":.*"_id": "?(\d+)"#)?;
    let mut reader = Bz2Reader::new(ReadAhead::open(file)?);
    let mut pages = Vec::new();
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line)? > 0 {
        let page = number(&page_number, &line).context("unexpected search dump row")?;
        line.clear();
        reader.read_until(b'\n', &mut line)?;
        ensure!(
            line.ends_with(b"\n"),
            "search dump ends in the middle of a line"
        );
        pages.extend(themes(&line).map(|mask| (page, mask)));
        line.clear();
    }
    Ok(pages)
}

pub(super) fn number(pattern: &Regex, line: &[u8]) -> Option<u32> {
    let digits = pattern.captures(line)?.get(1)?.as_bytes();
    std::str::from_utf8(digits).ok()?.parse().ok()
}
