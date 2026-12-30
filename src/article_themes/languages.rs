//! Which language families the words on a Wiktionary page belong to.
//!
//! Every edition names languages in its own way: in section headings, in
//! templates like "Template:-fr-", or in categories. The names it uses are
//! collected in config/wiktionary-languages.json.

use anyhow::{Context, Result};
use regex::bytes::Regex;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::LazyLock;

/// The first field that names a language decides, because it says so most directly.
const FIELDS: [&str; 3] = ["heading", "template", "category"];

/// The first direction is the language of the dictionary itself.
const OWN: u8 = 1;

#[derive(Debug, Deserialize)]
struct Config {
    directions: Vec<String>,
    /// The labels of each direction, per edition.
    editions: BTreeMap<String, BTreeMap<String, Vec<String>>>,
    /// Editions that name a language only when it is not their own.
    own_if_unnamed: BTreeSet<String>,
}

static CONFIG: LazyLock<Config> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../config/wiktionary-languages.json"))
        .expect("the checked-in language names are valid")
});

pub(super) fn directions() -> Vec<String> {
    CONFIG.directions.clone()
}

/// Reads the language families of a page from its row in the search dump.
pub(super) fn page_themes(wiki: &str) -> Result<impl Fn(&[u8]) -> Option<u8> + Sync> {
    let labels = CONFIG.editions.get(wiki);
    let labels = labels.with_context(|| format!("the language names of {wiki} are not listed"))?;
    let mut masks = HashMap::new();
    for (bit, direction) in CONFIG.directions.iter().enumerate() {
        let names = labels.get(direction).into_iter().flatten();
        masks.extend(names.map(|name| (name.as_str(), 1_u8 << bit)));
    }
    let unnamed = CONFIG.own_if_unnamed.contains(wiki).then_some(OWN);
    // Quotes inside article text are escaped, so a quoted key can only be a real field.
    let fields = FIELDS.map(|field| Regex::new(&format!(r#""{field}": \["#)));
    let fields = fields.into_iter().collect::<Result<Vec<_>, _>>()?;
    Ok(move |line: &[u8]| {
        let mask = |field: &Regex| {
            let start = field.find(line)?.end() - 1;
            let mut list = serde_json::Deserializer::from_slice(&line[start..]);
            let names = Vec::<String>::deserialize(&mut list).ok()?;
            let named = names.iter().filter_map(|name| language(name, &masks));
            Some(named.fold(0, |all, one| all | one)).filter(|mask| *mask != 0)
        };
        fields.iter().find_map(mask).or(unnamed)
    })
}

/// "Kot (polski)" names its language in brackets, "polski (indeks)" before them.
fn language(name: &str, masks: &HashMap<&str, u8>) -> Option<u8> {
    let known = |name: &str| masks.get(name.trim()).copied();
    known(name).or_else(|| {
        let (before, inside) = name.trim_end().strip_suffix(')')?.rsplit_once('(')?;
        known(inside).or_else(|| known(before))
    })
}
