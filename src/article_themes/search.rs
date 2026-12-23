//! Reads which subject each article is about from the weekly search dump.

use super::subjects::Subjects;
use super::topics::theme_mask;
use anyhow::{Context, Result, ensure};
use bzip2::read::MultiBzDecoder;
use rayon::prelude::*;
use regex::bytes::Regex;
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

const TAG: &str = "classification.prediction.articletopic/";
const READ_BYTES: usize = 1 << 20;

/// Themes indexed by page number, and the date of the search dump they come from.
pub(super) fn page_themes(
    dumps: &Path,
    wiki: &str,
    subjects: Subjects,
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
    let scan = |file: &PathBuf| scan(file, &subjects).with_context(|| format!("reading {file:?}"));
    let found = files.par_iter().map(scan).collect::<Result<Vec<_>>>()?;
    let mut pages = Vec::new();
    for (page, mask) in subjects.unlinked.iter().chain(found.iter().flatten()) {
        let page = *page as usize;
        pages.resize(pages.len().max(page + 1), 0);
        pages[page] = *mask;
    }
    Ok((week, pages))
}

/// The subject's themes come first, then the ones Wikipedia predicts for the article itself.
fn scan(file: &Path, subjects: &Subjects) -> Result<Vec<(u32, u8)>> {
    // Quotes inside article text are escaped, so a quoted key can only be a real field.
    let page_number = Regex::new(r#"^\{"index":.*"_id": "?(\d+)"#)?;
    let item_number = Regex::new(r#""wikibase_item": "Q(\d+)""#)?;
    let own_tags = Regex::new(r#"(?s-u)"weighted_tags": \["(.*?)"\]"#)?;
    let number = |pattern: &Regex, line: &[u8]| -> Option<u32> {
        let digits = pattern.captures(line)?.get(1)?.as_bytes();
        std::str::from_utf8(digits).ok()?.parse().ok()
    };
    let decoder = MultiBzDecoder::new(BufReader::with_capacity(READ_BYTES, File::open(file)?));
    let mut reader = BufReader::with_capacity(READ_BYTES, decoder);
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
        let subject = number(&item_number, &line).and_then(|item| subjects.themes(item));
        let own = || {
            let tags = own_tags.captures(&line).map(|found| found[1].to_vec());
            let tags = String::from_utf8(tags.unwrap_or_default()).unwrap_or_default();
            let topics = tags.split('"').filter_map(|tag| tag.strip_prefix(TAG));
            let topics = topics.filter_map(|topic| Some(topic.rsplit_once('|')?.0));
            Some(theme_mask(&topics.collect::<Vec<_>>())).filter(|mask| *mask != 0)
        };
        pages.extend(subject.or_else(own).map(|mask| (page, mask)));
        line.clear();
    }
    Ok(pages)
}
