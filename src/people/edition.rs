//! The counts of one edition: activity levels, start years, and changes of level.

use super::changes::{self, STATES};
use super::file::Row;
use super::tally::Tally;

pub(super) const LEVELS: usize = 4;
/// Edits on every page, and edits in articles only.
pub(super) const SCOPES: usize = 2;
/// Changes are followed over one month and over one year.
pub(super) const STEPS: [usize; 2] = [1, 12];

#[derive(Clone, Debug)]
pub(super) struct EditionCounts {
    pub(super) months: usize,
    pub(super) years: usize,
    /// People as `[scope][month][level]`.
    pub(super) levels: Vec<u64>,
    /// Active months as `[scope][year][start year][level]`, once with the
    /// first year in this edition and once with the first year in any edition.
    pub(super) starts: [Tally; 2],
    /// Changes as `[scope][year][from][to]`, for each of the steps.
    pub(super) changes: [Tally; 2],
}

/// Wikimedia's levels: 1 to 4, 5 to 24, 25 to 99, and 100 or more edits a month.
fn level(edits: u32) -> usize {
    [5, 25, 100].iter().filter(|least| edits >= **least).count()
}

impl EditionCounts {
    pub(super) fn new(months: usize) -> Self {
        let years = months.div_ceil(12);
        let starts = Tally::new(SCOPES * years * years * LEVELS);
        let changes = Tally::new(SCOPES * years * STATES * STATES);
        Self {
            months,
            years,
            levels: vec![0; SCOPES * months * LEVELS],
            starts: [starts.clone(), starts],
            changes: [changes.clone(), changes],
        }
    }

    /// Add one person, given all their months here and the year they first edited anywhere.
    pub(super) fn add(&mut self, rows: &[Row], first_anywhere: usize) {
        let Some(first) = rows.first() else { return };
        let person = first.person;
        let first_years = [usize::from(first.month) / 12, first_anywhere];
        let (months, years) = (self.months, self.years);
        for scope in 0..SCOPES {
            let edits = |row: &Row| [row.edits, row.articles][scope];
            let active = rows.iter().filter(|row| edits(row) > 0);
            let active: Vec<_> = active
                .map(|row| (usize::from(row.month), level(edits(row))))
                .collect();
            for (month, level) in &active {
                self.levels[(scope * months + month) * LEVELS + level] += 1;
                for (starts, first) in self.starts.iter_mut().zip(first_years) {
                    let year = (scope * years + month / 12) * years + first;
                    starts.add(year * LEVELS + level, person);
                }
            }
            for (changes, step) in self.changes.iter_mut().zip(STEPS) {
                changes::each(&active, step, months, |month, from, to| {
                    let year = scope * years + month / 12;
                    changes.add((year * STATES + from) * STATES + to, person);
                });
            }
        }
    }

    pub(super) fn merge(&mut self, other: &Self) {
        let levels = self.levels.iter_mut().zip(&other.levels);
        levels.for_each(|(sum, more)| *sum += more);
        let own = self.starts.iter_mut().chain(&mut self.changes);
        let more = other.starts.iter().chain(&other.changes);
        own.zip(more).for_each(|(own, more)| own.merge(more));
    }
}
