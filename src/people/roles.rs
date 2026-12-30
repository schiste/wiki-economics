//! Writes how many people hold each role over time, and what admins do with theirs.

use super::file::EditionFile;
use super::role_log::RoleLog;
use super::role_series::{self, Admin, Sources};
use super::{Run, role_careers, role_dates};
use crate::in_parallel::map_in_order;
use crate::{atomic_json, wikimedia_projects};
use anyhow::{Context, Result, ensure};
use serde_json::{Map, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;
use tracing::info;

/// The folder with the tables and logs of an edition, made right after the version ended.
pub(super) fn dump_folder(wiki: &str, run: &Run) -> Result<PathBuf> {
    let next = run.months()?;
    let date = format!("{}{:02}01", 2001 + next / 12, next % 12 + 1);
    Ok(run.logs_dir.join(wiki).join(date))
}

pub(super) fn log_file(private: &Path, wiki: &str) -> PathBuf {
    private.join(format!("{wiki}.roles.json"))
}

pub(super) fn write(run: &Run, private: &Path, target: &Path) -> Result<()> {
    let started = Instant::now();
    let months = run.months()?;
    let mut wikis = Vec::new();
    for entry in fs::read_dir(private)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        wikis.extend(name.strip_suffix(".roles.json").map(str::to_string));
    }
    ensure!(!wikis.is_empty(), "no edition has been counted");
    wikis.sort();
    fs::create_dir_all(target)?;
    let count = |wiki: &String| -> Result<Vec<Admin>> {
        let folder = dump_folder(wiki, run)?;
        let log: RoleLog = serde_json::from_slice(&fs::read(log_file(private, wiki))?)?;
        let sources = Sources {
            log,
            ends: role_dates::ends(&folder, run.workers)?,
            listed: role_dates::listed(&folder)?,
        };
        let file = EditionFile::open(&private.join(format!("{wiki}.bin")))?;
        let (report, admins) = role_series::edition(wiki, &run.version, &file, &sources, months)?;
        atomic_json::write(&target.join(format!("{wiki}.json")), &report)?;
        Ok(admins)
    };
    let explain = |wiki: &String| count(wiki).with_context(|| format!("the roles of {wiki}"));
    let admins = map_in_order(&wikis, run.workers, explain);
    let admins = admins.into_iter().collect::<Result<Vec<_>>>()?;
    let mut groups = Map::new();
    for group in [
        "wiki",
        "wiktionary",
        "wikisource",
        "wikiquote",
        "wikibooks",
        "all",
    ] {
        let suffix = |wiki: &str| wikimedia_projects::project(wiki).map(|one| one.suffix.as_str());
        let of_group = wikis.iter().zip(&admins);
        let of_group = of_group.filter(|(wiki, _)| group == "all" || suffix(wiki) == Some(group));
        let admins: Vec<_> = of_group.map(|(_, admins)| admins.as_slice()).collect();
        groups.insert(group.to_string(), role_careers::report(&admins, months));
    }
    let report = json!({
        "schema_version": 1,
        "license_spdx": "MIT",
        "snapshot": run.version,
        "start": "2001-01",
        "editions": wikis,
        "admins": groups,
    });
    atomic_json::write(&target.join("all.json"), &report)?;
    let seconds = started.elapsed().as_secs();
    info!(
        editions = wikis.len(),
        seconds, "wrote the tables about roles"
    );
    Ok(())
}
