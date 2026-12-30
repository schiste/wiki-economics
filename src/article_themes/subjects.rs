//! Themes of every Wikidata subject, voted across languages in July 2024.

use super::search::number;
use super::topics::theme_mask;
use crate::storage::SequentialParquetReader;
use anyhow::{Context, Result, ensure};
use polars::prelude::DataFrame;
use regex::bytes::Regex;
use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

const TAG: &str = "classification.prediction.articletopic/";
/// Written every month by scripts/match_quote_pages.py.
const MATCHED: &str = "matched-quote-pages.tsv";
const BATCH_ROWS: usize = 1 << 20;

#[derive(Debug, Deserialize)]
struct TopicNames {
    bits: Vec<String>,
}

pub(super) struct Subjects {
    items: Vec<u32>,
    masks: Vec<u8>,
    /// This wiki's pages without a Wikidata item: articles when the table was made, and quote
    /// pages with the title of a Wikipedia article.
    pub(super) unlinked: HashMap<u32, u8>,
}

impl Subjects {
    pub(super) fn load(directory: &Path, wiki: &str) -> Result<Self> {
        let names: TopicNames = serde_json::from_slice(&fs::read(directory.join("topics.json"))?)?;
        let mut known = HashMap::new();
        let mut mask = |topics: u64| {
            *known.entry(topics).or_insert_with(|| {
                let set = names
                    .bits
                    .iter()
                    .enumerate()
                    .filter(|(bit, _)| topics >> bit & 1 == 1);
                theme_mask(&set.map(|(_, name)| name.as_str()).collect::<Vec<_>>())
            })
        };
        let (mut items, mut masks, mut unlinked) = (Vec::new(), Vec::new(), HashMap::new());
        each_batch(&directory.join("subjects.parquet"), |batch| {
            let nonarticle = batch.column("nonarticle")?.u8()?;
            let topics = batch.column("topics")?.u64()?;
            items.extend(batch.column("q")?.u32()?.into_no_null_iter());
            let rows = topics
                .into_no_null_iter()
                .zip(nonarticle.into_no_null_iter());
            masks.extend(rows.map(|(topics, skip)| if skip == 0 { mask(topics) } else { 0 }));
            Ok(())
        })?;
        each_batch(&directory.join("unlinked-articles.parquet"), |batch| {
            let pages = batch.column("page_id")?.u32()?.into_no_null_iter();
            let topics = batch.column("topics")?.u64()?.into_no_null_iter();
            let rows = batch.column("wiki")?.str()?.iter().zip(pages.zip(topics));
            let own = rows.filter(|(name, _)| *name == Some(wiki));
            unlinked.extend(own.map(|(_, (page, topics))| (page, mask(topics))));
            Ok(())
        })?;
        ensure!(items.is_sorted(), "subjects are not sorted");
        let mut subjects = Self {
            items,
            masks,
            unlinked,
        };
        let matched = directory.join(MATCHED);
        if matched.is_file() {
            // One line per page: edition, page number, Wikidata item.
            for line in fs::read_to_string(matched)?.lines() {
                let Some(page) = line
                    .strip_prefix(wiki)
                    .and_then(|line| line.strip_prefix('\t'))
                else {
                    continue;
                };
                let (page, item) = page.split_once('\t').context("no item in matched page")?;
                let page = page.parse()?;
                let themes = subjects.themes(item.parse()?);
                subjects.unlinked.extend(themes.map(|mask| (page, mask)));
            }
        }
        Ok(subjects)
    }

    /// Themes of a known subject; a known subject without themes is "other".
    pub(super) fn themes(&self, item: u32) -> Option<u8> {
        let row = self.items.binary_search(&item).ok()?;
        Some(self.masks[row])
    }
}

/// The subject's themes come first, then the ones Wikimedia predicts for the page itself.
pub(super) fn page_themes(subjects: &Subjects) -> Result<impl Fn(&[u8]) -> Option<u8> + Sync> {
    // Quotes inside article text are escaped, so a quoted key can only be a real field.
    let item_number = Regex::new(r#""wikibase_item": "Q(\d+)""#)?;
    let own_tags = Regex::new(r#"(?s-u)"weighted_tags": \["(.*?)"\]"#)?;
    Ok(move |line: &[u8]| {
        let subject = number(&item_number, line).and_then(|item| subjects.themes(item));
        let own = || {
            let tags = own_tags.captures(line).map(|found| found[1].to_vec());
            let tags = String::from_utf8(tags.unwrap_or_default()).unwrap_or_default();
            let topics = tags.split('"').filter_map(|tag| tag.strip_prefix(TAG));
            let topics = topics.filter_map(|topic| Some(topic.rsplit_once('|')?.0));
            Some(theme_mask(&topics.collect::<Vec<_>>())).filter(|mask| *mask != 0)
        };
        subject.or_else(own)
    })
}

pub(super) fn each_batch(
    path: &Path,
    mut visit: impl FnMut(&DataFrame) -> Result<()>,
) -> Result<()> {
    let mut reader = SequentialParquetReader::new(path, None, BATCH_ROWS)?;
    while let Some(batch) = reader.next_batch()? {
        visit(&batch).with_context(|| format!("reading {}", path.display()))?;
    }
    Ok(())
}
