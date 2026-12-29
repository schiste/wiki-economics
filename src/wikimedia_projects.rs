//! Which Wikimedia project an edition belongs to, and what that changes.
//!
//! The browser and the server read the same file, config/wikimedia-projects.json.

use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::LazyLock;

#[derive(Debug, Deserialize)]
pub(crate) struct Project {
    id: String,
    pub(crate) suffix: String,
    pub(crate) domain: String,
    /// What the directions of its tree trunks stand for, if it has any.
    pub(crate) themes: Option<Themes>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Themes {
    /// What an article is about.
    Topics,
    /// Which part of a library is edited: scans, texts, authors and so on.
    Sections,
    /// The languages of the words on a page.
    Languages,
}

#[derive(Debug, Deserialize)]
struct Config {
    projects: Vec<Project>,
    databases: BTreeMap<String, Vec<String>>,
    content_namespaces: BTreeMap<String, Vec<i64>>,
}

static CONFIG: LazyLock<Config> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../config/wikimedia-projects.json"))
        .expect("the checked-in projects are valid")
});

/// "enwiktionary" belongs to Wiktionary; anything ending in "wiki" to Wikipedia.
pub(crate) fn project(wiki: &str) -> Option<&'static Project> {
    let named = |project: &&Project| {
        wiki.len() > project.suffix.len() && wiki.ends_with(project.suffix.as_str())
    };
    CONFIG.projects.iter().find(named)
}

/// The figures for "all" are published as "All Wikipedias": no other project counts.
pub(crate) fn counts_in_all_wikipedias(wiki: &str) -> bool {
    project(wiki).is_none_or(|project| project.id == "wikipedia")
}

/// An edition of a project other than Wikipedia that is in the reviewed list.
pub(crate) fn is_listed_edition(wiki: &str) -> bool {
    let mut listed = CONFIG.databases.values().flatten();
    listed.any(|name| name == wiki)
}

/// Namespaces that hold articles, entries or proofread pages.
pub(crate) fn content_namespaces(wiki: &str) -> &'static [i64] {
    let spaces = CONFIG.content_namespaces.get(wiki);
    spaces.map_or(&[0], Vec::as_slice)
}

#[cfg(test)]
mod tests;
