//! Themes of every Wikidata subject, voted across languages in July 2024.

use super::topics::theme_mask;
use crate::storage::SequentialParquetReader;
use anyhow::{Context, Result, ensure};
use polars::prelude::DataFrame;
use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

const BATCH_ROWS: usize = 1 << 20;

#[derive(Debug, Deserialize)]
struct TopicNames {
    bits: Vec<String>,
}

pub(super) struct Subjects {
    items: Vec<u32>,
    masks: Vec<u8>,
    /// This wiki's articles that had no Wikidata item when the table was made.
    pub(super) unlinked: Vec<(u32, u8)>,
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
        let (mut items, mut masks, mut unlinked) = (Vec::new(), Vec::new(), Vec::new());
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
        Ok(Self {
            items,
            masks,
            unlinked,
        })
    }

    /// Themes of a known subject; a known subject without themes is "other".
    pub(super) fn themes(&self, item: u32) -> Option<u8> {
        let row = self.items.binary_search(&item).ok()?;
        Some(self.masks[row])
    }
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
