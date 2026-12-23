//! Counts article edits by month, people or bots, and combination of themes.

use super::ThemeRequest;
use super::topics::{MASKS, month_index};
use crate::storage::{GenerationLayer, PartitionSpec, SequentialParquetReader};
use anyhow::{Context, Result};
use rayon::prelude::*;
use std::collections::{BTreeMap, BTreeSet};

const BATCH_ROWS: usize = 250_000;

/// Edits as `counts[month][people or bots][mask]`, and the themes of pages that surged.
pub(super) struct Counts {
    pub(super) months: Vec<[Vec<u64>; 2]>,
    pub(super) surges: BTreeMap<String, u8>,
}

/// The edition's edits, one partition per published month.
pub(super) fn published_partitions(
    request: ThemeRequest<'_>,
    months: usize,
) -> Result<Vec<(usize, PartitionSpec)>> {
    let ThemeRequest { wiki, snapshot, .. } = request;
    let layer = GenerationLayer::MetricInput;
    let all = crate::storage::snapshot_partition_specs(request.data_dir, wiki, snapshot, layer)?;
    // The history can run into the unfinished month after the snapshot, which is not published.
    let numbered = all.into_iter().filter_map(|partition| {
        let month = month_index(&partition.year_month).filter(|month| *month < months)?;
        Some((month, partition))
    });
    Ok(numbered.collect())
}

pub(super) fn count(
    partitions: &[(usize, PartitionSpec)],
    pages: &[u8],
    surges: &[(String, String)],
    months: usize,
) -> Result<Counts> {
    // A week can start in one month and be edited mostly in the next.
    let mut titles: BTreeMap<usize, BTreeSet<&str>> = BTreeMap::new();
    for (week, title) in surges {
        let month = month_index(week).context("invalid surge week")?;
        titles.entry(month).or_default().insert(title);
        titles.entry(month + 1).or_default().insert(title);
    }
    let count = |(month, partition): &(usize, PartitionSpec)| {
        Ok((*month, count_month(partition, pages, titles.get(month))?))
    };
    let counted = partitions.par_iter().map(count);
    let counted = counted.collect::<Result<Vec<_>>>()?;
    let mut total = Counts {
        months: vec![[vec![0; MASKS], vec![0; MASKS]]; months],
        surges: BTreeMap::new(),
    };
    for (month, (counts, surges)) in counted {
        for (sum, edits) in total.months[month]
            .iter_mut()
            .flatten()
            .zip(counts.iter().flatten())
        {
            *sum += edits;
        }
        total.surges.extend(surges);
    }
    Ok(total)
}

type MonthCounts = ([Vec<u64>; 2], BTreeMap<String, u8>);

fn count_month(
    partition: &PartitionSpec,
    pages: &[u8],
    wanted: Option<&BTreeSet<&str>>,
) -> Result<MonthCounts> {
    let mut counts = [vec![0; MASKS], vec![0; MASKS]];
    let mut surges = BTreeMap::new();
    // Titles are the largest column, so they are read only for months that need them.
    let mut columns = vec!["page_namespace", "page_id", "event_user_is_bot_by"];
    columns.extend(wanted.map(|_| "page_title"));
    for file in &partition.files {
        let columns = columns.iter().map(ToString::to_string).collect();
        let mut reader = SequentialParquetReader::new(file, Some(columns), BATCH_ROWS)?;
        while let Some(batch) = reader.next_batch()? {
            let namespaces = batch.column("page_namespace")?.i32()?.iter();
            let ids = batch.column("page_id")?.i64()?.iter();
            let bots = batch.column("event_user_is_bot_by")?.str()?.iter();
            let titles = wanted
                .map(|_| batch.column("page_title")?.str())
                .transpose()?;
            for (row, ((namespace, id), bot)) in namespaces.zip(ids).zip(bots).enumerate() {
                if namespace != Some(0) {
                    continue;
                }
                let page = id.and_then(|id| usize::try_from(id).ok());
                let mask = page.and_then(|page| pages.get(page)).copied().unwrap_or(0);
                counts[usize::from(bot.is_some_and(|bot| !bot.is_empty()))][usize::from(mask)] += 1;
                let title = titles.and_then(|titles| titles.get(row));
                let surge = title.filter(|title| wanted.is_some_and(|names| names.contains(title)));
                surges.extend(surge.map(|title| (title.to_string(), mask)));
            }
        }
    }
    Ok((counts, surges))
}
