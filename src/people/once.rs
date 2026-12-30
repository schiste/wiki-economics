//! Active people of all editions together, where each person counts once.

use super::edition::SCOPES;
use super::file::Row;

/// Edits a month that a person needs in at least one edition.
pub(super) const LEAST: [u32; 4] = [1, 5, 25, 100];

/// How often people are counted if every edition is added up, how many people
/// that really is, and how many of them reach the level in several editions.
pub(super) type People = [u64; 3];

#[derive(Clone, Debug)]
pub(super) struct Once {
    pub(super) months: usize,
    /// People as `[group][scope][month][level]`. A group is a project, or everything.
    pub(super) people: Vec<People>,
}

impl Once {
    pub(super) fn new(groups: usize, months: usize) -> Self {
        Self {
            months,
            people: vec![[0; 3]; groups * SCOPES * months * LEAST.len()],
        }
    }

    /// Add one person. `groups` tells to which groups an edition belongs.
    pub(super) fn add(&mut self, rows: &[(usize, Row)], groups: &[[usize; 2]]) {
        for scope in 0..SCOPES {
            let mut active = Vec::with_capacity(rows.len() * 2);
            for (edition, row) in rows {
                let edits = [row.edits, row.articles][scope];
                let month = usize::from(row.month);
                active.extend(groups[*edition].map(|group| (group, month, edits)));
            }
            active.sort_unstable();
            for month in active.chunk_by(|one, other| (one.0, one.1) == (other.0, other.1)) {
                let (group, number, _) = month[0];
                let first = ((group * SCOPES + scope) * self.months + number) * LEAST.len();
                for (people, least) in self.people[first..].iter_mut().zip(LEAST) {
                    let editions = month.iter().filter(|(_, _, edits)| *edits >= least).count();
                    people[0] += editions as u64;
                    people[1] += u64::from(editions > 0);
                    people[2] += u64::from(editions > 1);
                }
            }
        }
    }

    pub(super) fn merge(&mut self, other: &Self) {
        let people = self.people.iter_mut().flatten();
        let more = other.people.iter().flatten();
        people.zip(more).for_each(|(sum, more)| *sum += more);
    }
}
