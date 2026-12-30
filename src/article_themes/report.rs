//! The published report, checked month by month against the edition's own totals.

use super::ThemeRequest;
use super::edits::{Counts, GONE, Placement};
use super::subjects::each_batch;
use super::topics::{MASKS, month_index, share_edits};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

/// Edits of people and of bots, per month.
type Published = Vec<[u64; 2]>;

#[derive(Debug, Deserialize, Serialize)]
pub(super) struct Report {
    schema_version: u32,
    wiki: String,
    snapshot: String,
    search_dump: String,
    start: String,
    themes: Vec<String>,
    people: Vec<Vec<u64>>,
    bots: Vec<Vec<u64>>,
    /// Edits of people and of bots on pages that were deleted since, per month. No theme has them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    gone: Published,
    surges: BTreeMap<String, Vec<String>>,
}

impl Report {
    pub(super) fn read(path: &Path) -> Result<Self> {
        Ok(serde_json::from_slice(&fs::read(path)?)?)
    }

    pub(super) fn new(
        request: ThemeRequest<'_>,
        search_dump: String,
        directions: &[String],
        counts: &Counts,
        published: &Published,
    ) -> Result<Self> {
        for (month, (counted, published)) in counts.months.iter().zip(published).enumerate() {
            let counted = counted.each_ref().map(|masks| masks.iter().sum::<u64>());
            ensure!(
                counted == *published,
                "month {month}: {counted:?} is not {published:?}"
            );
        }
        let shared = |who: usize| {
            counts
                .months
                .iter()
                .map(|month| share_edits(&month[who][..MASKS]))
                .collect()
        };
        let names = |mask: u8| {
            let named = directions.iter().enumerate();
            let named = named.filter(|(bit, _)| mask >> bit & 1 == 1);
            named.map(|(_, id)| id.clone()).collect()
        };
        let gone = |month: &[Vec<u64>; 2]| month.each_ref().map(|edits| edits[usize::from(GONE)]);
        let mut gone: Published = counts.months.iter().map(gone).collect();
        if gone.iter().flatten().all(|edits| *edits == 0) {
            gone.clear();
        }
        let surges = counts.surges.iter();
        Ok(Self {
            schema_version: 1,
            wiki: request.wiki.to_string(),
            snapshot: request.snapshot.to_string(),
            search_dump,
            start: "2001-01".to_string(),
            themes: directions.to_vec(),
            people: shared(0),
            bots: shared(1),
            gone,
            surges: surges
                .map(|(title, mask)| (title.clone(), names(*mask)))
                .collect(),
        })
    }
}

/// The edition's own totals, for the edits that the placement counts.
pub(super) fn published_edits(
    directory: &Path,
    wiki: &str,
    months: usize,
    placement: &Placement,
) -> Result<Published> {
    let mut published = vec![[0; 2]; months];
    each_batch(&directory.join(wiki).join("gdp.parquet"), |batch| {
        let months = batch.column("year_month")?.str()?;
        let namespaces = batch.column("page_namespace")?.i32()?;
        let types = batch.column("user_type")?.str()?;
        let edits = batch
            .column("total_edits")?
            .cast(&polars::prelude::DataType::UInt64)?;
        let edits = edits.u64()?;
        let counted = |row: &usize| {
            let namespace = namespaces.get(*row);
            placement.mask(namespace, None, None).is_some()
        };
        for row in (0..batch.height()).filter(counted) {
            let month = months
                .get(row)
                .and_then(month_index)
                .context("invalid month")?;
            let month = published
                .get_mut(month)
                .context("month after the snapshot")?;
            month[usize::from(types.get(row) == Some("bot"))] += edits.get(row).unwrap_or(0);
        }
        Ok(())
    })?;
    Ok(published)
}
