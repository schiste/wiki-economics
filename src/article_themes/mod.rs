//! Article edits by theme, counted from the metric input every other figure uses.
//!
//! Themes only feed one drawing, so a failure keeps the previous report and
//! never holds back an edition's main figures.

mod edits;
mod report;
mod search;
mod subjects;
#[cfg(test)]
mod tests;
mod topics;

use crate::atomic_json;
use anyhow::{Context, Result};
use report::Report;
use std::env;
use std::path::{Path, PathBuf};
use tracing::{info, warn};

pub(crate) const REPORT_FILE: &str = "article_themes.json";
const STAGE: &str = "article_themes";

/// One edition's candidate, and where the inputs for its themes are kept.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ThemeRequest<'a> {
    pub(crate) wiki: &'a str,
    pub(crate) snapshot: &'a str,
    pub(crate) data_dir: &'a Path,
    pub(crate) output_dir: &'a Path,
    pub(crate) candidate_dir: &'a Path,
}

/// Weekly search dumps and the subject table, if this machine has both.
#[derive(Debug)]
struct ThemeSources {
    dumps: PathBuf,
    subjects: PathBuf,
}

impl ThemeSources {
    fn configured(data_dir: &Path) -> Option<Self> {
        let setting = |name: &str, default: PathBuf| env::var_os(name).map_or(default, Into::into);
        let dumps = setting("WIKI_ECON_DUMPS_DIR", "/public/dumps/public/other".into());
        let subjects = data_dir.join("article-topics/2024-07");
        let sources = Self {
            dumps: dumps.join("cirrus_search_index"),
            subjects: setting("WIKI_ECON_ARTICLE_TOPICS_DIR", subjects),
        };
        (sources.dumps.is_dir() && sources.subjects.is_dir()).then_some(sources)
    }
}

/// Add a theme report to a candidate, so that both are published together.
pub(crate) fn prepare(request: ThemeRequest<'_>) {
    prepare_from(request, ThemeSources::configured(request.data_dir));
}

fn prepare_from(request: ThemeRequest<'_>, sources: Option<ThemeSources>) {
    let project = crate::wikimedia_projects::project(request.wiki);
    let themed = project.is_none_or(|project| project.themes);
    let Some(sources) = sources.filter(|_| themed) else {
        return crate::orchestration::record_skipped_stage(STAGE, Some(request.wiki));
    };
    let ThemeRequest { wiki, snapshot, .. } = request;
    let target = request.candidate_dir.join(wiki).join(REPORT_FILE);
    let previous = Report::read(&request.output_dir.join(wiki).join(REPORT_FILE)).ok();
    let counted = crate::orchestration::timed_stage(STAGE, Some(wiki), || {
        let report = count(request, &sources)?;
        atomic_json::write(&target, &report)
    });
    let Err(error) = counted else {
        return;
    };
    warn!(wiki, snapshot, "article themes were not counted: {error:#}");
    let kept = previous.map(|report| atomic_json::write(&target, &report));
    info!(wiki, kept = ?kept, "kept the previous article themes");
}

fn count(request: ThemeRequest<'_>, sources: &ThemeSources) -> Result<Report> {
    let ThemeRequest { wiki, snapshot, .. } = request;
    let months = topics::month_index(snapshot).context("snapshot is not a month")? + 1;
    // Check the quick inputs first: the search dump of a large edition takes an hour to read.
    let partitions = edits::published_partitions(request, months)?;
    let published = report::published_edits(request.candidate_dir, wiki, months)?;
    let subjects = subjects::Subjects::load(&sources.subjects, wiki)?;
    let (search_dump, pages) = search::page_themes(&sources.dumps, wiki, subjects)?;
    let surges = crate::dashboard::surge_titles(request.candidate_dir, wiki)?;
    let counts = edits::count(&partitions, &pages, &surges, months)?;
    Report::new(request, search_dump, &counts, &published)
}
