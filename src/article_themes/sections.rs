//! Which part of a Wikisource edition a namespace belongs to.

use anyhow::{Context, Result};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;

#[derive(Debug, Deserialize)]
struct Config {
    directions: Vec<String>,
    /// Namespaces with the same number in every edition.
    shared: BTreeMap<String, Vec<i32>>,
    editions: BTreeMap<String, BTreeMap<String, Vec<i32>>>,
}

static CONFIG: LazyLock<Config> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../config/wikisource-sections.json"))
        .expect("the checked-in sections are valid")
});

pub(super) struct Sections {
    masks: HashMap<i32, u8>,
    discussion: u8,
}

impl Sections {
    pub(super) fn load(wiki: &str) -> Result<Self> {
        let own = CONFIG.editions.get(wiki);
        let own = own.with_context(|| format!("the sections of {wiki} are not listed"))?;
        let mut masks = HashMap::new();
        for (name, spaces) in CONFIG.shared.iter().chain(own) {
            masks.extend(spaces.iter().map(|space| (*space, bit(name))));
        }
        let discussion = bit("discussion");
        Ok(Self { masks, discussion })
    }

    /// Every talk page is discussion; a namespace without a section is "other".
    pub(super) fn mask(&self, namespace: Option<i32>) -> u8 {
        let known = |space| self.masks.get(&space).copied().unwrap_or(0);
        match namespace {
            Some(space) if space % 2 == 1 => self.discussion,
            space => space.map_or(0, known),
        }
    }
}

fn bit(name: &str) -> u8 {
    let place = CONFIG.directions.iter().position(|known| known == name);
    1 << place.expect("a checked-in section is one of the directions")
}

pub(super) fn directions() -> Vec<String> {
    CONFIG.directions.clone()
}
