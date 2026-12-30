//! Finds the themes of every page in the weekly search dump.

use crate::bz2_blocks::Bz2Reader;
use crate::read_ahead::ReadAhead;
use anyhow::{Context, Result, ensure};
use rayon::prelude::*;
use regex::bytes::Regex;
use std::collections::HashMap;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::BufRead;
use std::path::{Path, PathBuf};

/// Marks a page that still exists, so that one without themes is not taken for a deleted one.
const EXISTS: u8 = 1 << 7;

/// The themes of every page an edition has today.
#[derive(Default)]
pub(super) struct Pages {
    /// Themes by page number, with `EXISTS` set.
    masks: Vec<u8>,
    /// Sorted: the hash of a title, with the themes of its page in the last byte.
    titles: Vec<u64>,
}

impl Pages {
    /// The themes of a page, or nothing if it was deleted. A redirect has the themes of its target,
    /// and a deleted page those of the page that has its title now.
    pub(super) fn themes(&self, page: Option<usize>, title: Option<&str>) -> Option<u8> {
        let mask = page.and_then(|page| self.masks.get(page)).copied();
        let mask = mask.filter(|mask| mask & EXISTS != 0).or_else(|| {
            let name = title_hash(title?);
            let row = self.titles.partition_point(|title| *title < name);
            let found = self
                .titles
                .get(row)
                .filter(|title| **title >> 8 == name >> 8)?;
            Some(found.to_le_bytes()[0])
        });
        mask.map(|mask| mask & !EXISTS)
    }
}

/// History writes the spaces of a title as underscores. The last byte is left free for themes.
fn title_hash(title: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    title.replace('_', " ").hash(&mut hasher);
    hasher.finish() & !0xff
}

/// The date of the newest search dump and the pages in it. `known` has the themes of pages that
/// the dump says nothing about.
pub(super) fn pages(
    dumps: &Path,
    wiki: &str,
    known: &HashMap<u32, u8>,
    themes: impl Fn(&[u8]) -> Option<u8> + Sync,
) -> Result<(String, Pages)> {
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
    let themes = |page: u32, line: &[u8]| themes(line).or_else(|| known.get(&page).copied());
    let scan = |file: &PathBuf| scan(file, &themes).with_context(|| format!("reading {file:?}"));
    let found = files.par_iter().map(scan).collect::<Result<Vec<_>>>()?;
    let mut pages = Pages::default();
    let known = known.iter().map(|(page, mask)| (*page, *mask));
    let listed = found.iter().flat_map(|(masks, _)| masks.iter().copied());
    for (page, mask) in known.chain(listed) {
        let page = page as usize;
        pages.masks.resize(pages.masks.len().max(page + 1), 0);
        pages.masks[page] = mask | EXISTS;
    }
    for (_, titles) in found {
        pages.titles.extend(titles);
    }
    pages.titles.par_sort_unstable();
    Ok((week, pages))
}

type Found = (Vec<(u32, u8)>, Vec<u64>);

fn scan(file: &Path, themes: &impl Fn(u32, &[u8]) -> Option<u8>) -> Result<Found> {
    let page_number = Regex::new(r#"^\{"index":.*"_id": "?(\d+)"#)?;
    // The title of the page itself and of each redirect to it. Quotes inside text are escaped.
    let title = Regex::new(r#"(?s-u)"title": ("(?:[^"\\]|\\.)*")"#)?;
    let mut reader = Bz2Reader::new(ReadAhead::open(file)?);
    let (mut pages, mut titles) = Found::default();
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line)? > 0 {
        let page = number(&page_number, &line).context("unexpected search dump row")?;
        line.clear();
        reader.read_until(b'\n', &mut line)?;
        ensure!(
            line.ends_with(b"\n"),
            "search dump ends in the middle of a line"
        );
        let mask = themes(page, &line).unwrap_or(0);
        pages.push((page, mask));
        for found in title.captures_iter(&line) {
            let name: String = serde_json::from_slice(&found[1])?;
            titles.push(title_hash(&name) | u64::from(mask));
        }
        line.clear();
    }
    Ok((pages, titles))
}

pub(super) fn number(pattern: &Regex, line: &[u8]) -> Option<u32> {
    let digits = pattern.captures(line)?.get(1)?.as_bytes();
    std::str::from_utf8(digits).ok()?.parse().ok()
}
