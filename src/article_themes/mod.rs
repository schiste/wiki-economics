//! Edits by theme, language or section, counted from the metric input every other figure uses.
//!
//! Themes only feed one drawing, so a failure keeps the previous report and
//! never holds back an edition's main figures.

mod edits;
mod languages;
mod report;
mod search;
mod sections;
mod subjects;
#[cfg(test)]
mod tests;
mod topics;

use crate::atomic_json;
use crate::wikimedia_projects::{self, Themes};
use anyhow::{Context, Result};
use edits::Placement;
use report::Report;
use std::collections::HashMap;
use std::env;
use std::path::{Path, PathBuf};
use tracing::{info, warn};

pub(crate) use topics::month_index;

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
    let project = wikimedia_projects::project(request.wiki);
    let themes = project.map_or(Some(Themes::Topics), |project| project.themes);
    let Some((sources, themes)) = sources.zip(themes) else {
        return crate::orchestration::record_skipped_stage(STAGE, Some(request.wiki));
    };
    let ThemeRequest { wiki, snapshot, .. } = request;
    let target = request.candidate_dir.join(wiki).join(REPORT_FILE);
    let previous = Report::read(&request.output_dir.join(wiki).join(REPORT_FILE)).ok();
    let counted = crate::orchestration::timed_stage(STAGE, Some(wiki), || {
        let report = count(request, &sources, themes)?;
        atomic_json::write(&target, &report)
    });
    let Err(error) = counted else {
        return;
    };
    warn!(wiki, snapshot, "article themes were not counted: {error:#}");
    let kept = previous.map(|report| atomic_json::write(&target, &report));
    info!(wiki, kept = ?kept, "kept the previous article themes");
}

fn count(request: ThemeRequest<'_>, sources: &ThemeSources, themes: Themes) -> Result<Report> {
    let ThemeRequest { wiki, snapshot, .. } = request;
    let months = topics::month_index(snapshot).context("snapshot is not a month")? + 1;
    // Check the quick inputs first: the search dump of a large edition takes an hour to read.
    let partitions = edits::published_partitions(request, months)?;
    let dumps = &sources.dumps;
    let (directions, search_dump, placement) = match themes {
        Themes::Topics => {
            let subjects = subjects::Subjects::load(&sources.subjects, wiki)?;
            let read = subjects::page_themes(&subjects)?;
            let (week, pages) = search::pages(dumps, wiki, &subjects.unlinked, read)?;
            (topics::directions(), week, Placement::Pages(pages))
        }
        Themes::Languages => {
            let read = languages::page_themes(wiki)?;
            let (week, pages) = search::pages(dumps, wiki, &HashMap::new(), read)?;
            (languages::directions(), week, Placement::Pages(pages))
        }
        Themes::Sections => {
            let sections = sections::Sections::load(wiki)?;
            let placement = Placement::Sections(sections);
            (sections::directions(), String::new(), placement)
        }
    };
    let published = report::published_edits(request.candidate_dir, wiki, months, &placement)?;
    let surges = crate::dashboard::surge_titles(request.candidate_dir, wiki)?;
    let content = wikimedia_projects::content_namespaces(wiki);
    let counts = edits::count(&partitions, &placement, content, &surges, months)?;
    Report::new(request, search_dump, &directions, &counts, &published)
}
