//! Which themes a set of article topics belongs to, and how edits are shared.

use serde::Deserialize;
use std::sync::LazyLock;

/// Every combination of the seven real themes; 0 means "other".
pub(super) const MASKS: usize = 128;

/// Seven real themes, and "other" as the last one.
pub(super) const DIRECTIONS: usize = 8;

#[derive(Debug, Deserialize)]
pub(super) struct Theme {
    pub(super) id: String,
    topics: Vec<String>,
    #[serde(default)]
    otherwise: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct Config {
    themes: Vec<Theme>,
}

pub(super) static THEMES: LazyLock<Vec<Theme>> = LazyLock::new(|| {
    let config: Config = serde_json::from_str(include_str!("../../config/article-themes.json"))
        .expect("the checked-in themes are valid");
    config.themes
});

pub(super) fn directions() -> Vec<String> {
    THEMES.iter().map(|theme| theme.id.clone()).collect()
}

/// Months since January 2001, the month Wikipedia started.
pub(super) fn month_index(month: &str) -> Option<usize> {
    let (year, month) = month.get(..7)?.split_once('-')?;
    let year = year.parse::<usize>().ok()?.checked_sub(2001)?;
    Some(year * 12 + month.parse::<usize>().ok()?.checked_sub(1)?)
}

/// One bit per theme an article belongs to.
pub(super) fn theme_mask(topics: &[&str]) -> u8 {
    // "Media.Media*" is a catch-all: ignore it when a more precise Media topic is present.
    let precise = |topic: &&&str| {
        let group = &topic[..topic.rfind('.').map_or(0, |dot| dot + 1)];
        let mut others = topics.iter().filter(|other| other != topic);
        !topic.ends_with('*') || !others.any(|other| other.starts_with(group))
    };
    let precise: Vec<&str> = topics.iter().filter(precise).copied().collect();
    let matches = |name: &String| {
        let same = |topic: &&str| *topic == name || name.ends_with('.') && topic.starts_with(name);
        precise.iter().any(same)
    };
    let mask = |names: fn(&Theme) -> &Vec<String>| {
        let themes = THEMES.iter().enumerate();
        themes.fold(0, |mask, (bit, theme)| {
            mask | u8::from(names(theme).iter().any(matches)) << bit
        })
    };
    // Nearly every article has a region, so a region alone decides only when nothing else does.
    match mask(|theme| &theme.topics) {
        0 => mask(|theme| &theme.otherwise),
        found => found,
    }
}

/// Share edits equally between an article's themes, in whole edits that keep the exact total.
pub(super) fn share_edits(counts: &[u64]) -> Vec<u64> {
    let mut exact = vec![0.0; DIRECTIONS];
    for (mask, &edits) in counts.iter().enumerate() {
        let mut members: Vec<usize> = (0..DIRECTIONS).filter(|bit| mask >> bit & 1 == 1).collect();
        if members.is_empty() {
            members.push(DIRECTIONS - 1);
        }
        for &theme in &members {
            exact[theme] += edits as f64 / members.len() as f64;
        }
    }
    let mut whole: Vec<u64> = exact.iter().map(|value| (value + 1e-6) as u64).collect();
    let missing = counts.iter().sum::<u64>() - whole.iter().sum::<u64>();
    let mut order: Vec<usize> = (0..exact.len()).collect();
    let rest: Vec<f64> = (0..exact.len())
        .map(|theme| exact[theme] - whole[theme] as f64)
        .collect();
    order.sort_by(|&a, &b| rest[b].total_cmp(&rest[a]));
    for theme in order.into_iter().take(missing as usize) {
        whole[theme] += 1;
    }
    whole
}
