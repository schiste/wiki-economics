//! Reads all private files together, person by person, and writes the published tables.

use super::edition::EditionCounts;
use super::file::{BUCKETS, EditionFile, Row};
use super::movement::{Movement, Place};
use super::once::Once;
use super::{Run, report};
use crate::in_parallel::map_in_order;
use crate::{atomic_json, wikimedia_projects};
use anyhow::{Context, Result, ensure};
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::time::Instant;
use tracing::info;

/// The editions in the order of their numbers, and the projects they belong to.
pub(super) struct Editions {
    pub(super) wikis: Vec<String>,
    files: Vec<EditionFile>,
    pub(super) projects: Vec<&'static str>,
    pub(super) places: Vec<Place>,
}

#[derive(Clone)]
pub(super) struct Totals {
    pub(super) editions: Vec<EditionCounts>,
    pub(super) once: Once,
    pub(super) movement: Movement,
}

impl Editions {
    fn open(private: &Path) -> Result<Self> {
        let mut wikis = Vec::new();
        for entry in fs::read_dir(private)? {
            let name = entry?.file_name().to_string_lossy().into_owned();
            wikis.extend(name.strip_suffix(".bin").map(str::to_string));
        }
        ensure!(!wikis.is_empty(), "no edition has been counted");
        wikis.sort();
        let open = |wiki: &String| EditionFile::open(&private.join(format!("{wiki}.bin")));
        let files = map_in_order(&wikis, 8, open)
            .into_iter()
            .collect::<Result<_>>()?;
        let suffix = |wiki: &String| {
            let project = wikimedia_projects::project(wiki);
            let project = project.with_context(|| format!("{wiki} belongs to no project"))?;
            Ok(project.suffix.as_str())
        };
        let suffixes = wikis.iter().map(suffix).collect::<Result<Vec<_>>>()?;
        let projects: BTreeSet<&str> = suffixes.iter().copied().collect();
        let projects: Vec<&str> = projects.into_iter().collect();
        let place = |suffix: &&str| Place {
            project: projects.partition_point(|project| project < suffix),
            english: wikis.binary_search(&format!("en{suffix}")).ok(),
        };
        Ok(Self {
            places: suffixes.iter().map(place).collect(),
            files,
            projects,
            wikis,
        })
    }
}

/// Count the people of some buckets. Each person is in one bucket only.
fn count(editions: &Editions, buckets: &[usize], empty: &Totals) -> Result<Totals> {
    let mut totals = empty.clone();
    let all = editions.projects.len();
    let groups: Vec<_> = editions
        .places
        .iter()
        .map(|place| [place.project, all])
        .collect();
    for bucket in buckets {
        let mut rows: Vec<(usize, Row)> = Vec::new();
        for (edition, file) in editions.files.iter().enumerate() {
            rows.extend(file.rows(*bucket)?.into_iter().map(|row| (edition, row)));
        }
        rows.sort_unstable_by_key(|(edition, row)| (row.person, *edition, row.month));
        for person in rows.chunk_by(|one, other| one.1.person == other.1.person) {
            let first = person.iter().map(|(_, row)| row.month).min();
            let first = usize::from(first.unwrap_or(0)) / 12;
            for here in person.chunk_by(|one, other| one.0 == other.0) {
                let months: Vec<Row> = here.iter().map(|(_, row)| *row).collect();
                totals.editions[here[0].0].add(&months, first);
            }
            totals.once.add(person, &groups);
            totals.movement.add(person, &editions.places);
        }
    }
    Ok(totals)
}

pub(super) fn write(run: &Run, private: &Path, target: &Path) -> Result<()> {
    let started = Instant::now();
    let months = run.months()?;
    let editions = Editions::open(private)?;
    let number = editions.wikis.len();
    let empty = Totals {
        editions: vec![EditionCounts::new(months); number],
        once: Once::new(editions.projects.len() + 1, months),
        movement: Movement::new(number, months.div_ceil(12)),
    };
    let workers = run.workers.clamp(1, BUCKETS);
    let share = |worker| (worker..BUCKETS).step_by(workers).collect::<Vec<_>>();
    let shares: Vec<_> = (0..workers).map(share).collect();
    let counted = map_in_order(&shares, workers, |buckets| {
        count(&editions, buckets, &empty)
    });
    let mut totals = empty;
    for part in counted {
        let part = part?;
        let pairs = totals.editions.iter_mut().zip(&part.editions);
        pairs.for_each(|(own, more)| own.merge(more));
        totals.once.merge(&part.once);
        totals.movement.merge(&part.movement);
    }
    fs::create_dir_all(target)?;
    let numbered: Vec<_> = editions.wikis.iter().zip(&totals.editions).collect();
    let write = |(wiki, counts): &(&String, &EditionCounts)| {
        let report = report::edition(wiki, &run.version, counts);
        atomic_json::write(&target.join(format!("{wiki}.json")), &report)
    };
    map_in_order(&numbered, 8, write)
        .into_iter()
        .collect::<Result<()>>()?;
    let unlinked = editions.files.iter().map(|file| file.unlinked).sum();
    let report = report::together(&run.version, &editions, &totals, unlinked);
    atomic_json::write(&target.join("all.json"), &report)?;
    let seconds = started.elapsed().as_secs();
    info!(editions = number, seconds, "wrote the tables about people");
    Ok(())
}
