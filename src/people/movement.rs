//! Where people edit most, and where they do so in the following year.

use super::file::Row;
use std::collections::BTreeMap;

/// Stayed, now mostly in English, now mostly in another edition, hardly active, not active.
pub(super) const OUTCOMES: usize = 5;
/// Edits a year that make someone active; and five a month on average.
pub(super) const LEAST: [u32; 2] = [5, 60];

/// The editions of a project, by number.
#[derive(Clone, Copy, Debug)]
pub(super) struct Place {
    pub(super) project: usize,
    /// The English edition of the same project.
    pub(super) english: Option<usize>,
}

/// People who edited mostly in one edition, and what they did in English beside it:
/// all of them, those with five or more English edits, all edits, English edits.
pub(super) type Beside = [u64; 4];

#[derive(Clone, Debug)]
pub(super) struct Movement {
    pub(super) years: usize,
    /// People as `[least][year][edition][outcome]`.
    pub(super) outcomes: Vec<u32>,
    /// People by least, year, and the editions they went from and to.
    pub(super) pairs: BTreeMap<[usize; 4], u32>,
    /// As `[year][edition]`.
    pub(super) beside: Vec<Beside>,
}

/// One person's year in one project.
struct Year {
    project: usize,
    year: usize,
    /// The edition with the most edits, and how many it has.
    main: (usize, u32),
    edits: u32,
    english: u32,
}

/// Add up a person's edits, by project and year.
fn years(rows: &[(usize, Row)], places: &[Place]) -> Vec<Year> {
    let mut sums: BTreeMap<(usize, usize), BTreeMap<usize, u32>> = BTreeMap::new();
    for (edition, row) in rows {
        let year = (places[*edition].project, usize::from(row.month) / 12);
        *sums.entry(year).or_default().entry(*edition).or_default() += row.edits;
    }
    let year = |((project, year), editions): (_, BTreeMap<usize, u32>)| {
        let most = editions.iter().max_by_key(|(_, edits)| **edits)?;
        let english = places[*most.0].english.and_then(|it| editions.get(&it));
        Some(Year {
            project,
            year,
            main: (*most.0, *most.1),
            edits: editions.values().sum(),
            english: english.copied().unwrap_or(0),
        })
    };
    sums.into_iter().filter_map(year).collect()
}

impl Movement {
    pub(super) fn new(editions: usize, years: usize) -> Self {
        Self {
            years,
            outcomes: vec![0; LEAST.len() * years * editions * OUTCOMES],
            pairs: BTreeMap::new(),
            beside: vec![[0; 4]; years * editions],
        }
    }

    pub(super) fn add(&mut self, rows: &[(usize, Row)], places: &[Place]) {
        let years = years(rows, places);
        for (at, now) in years.iter().enumerate() {
            let (home, most) = now.main;
            if now.edits < LEAST[0] {
                continue;
            }
            let english = places[home].english;
            if english != Some(home) {
                let also = u64::from(now.english >= LEAST[0]);
                let more = [1, also, u64::from(now.edits), u64::from(now.english)];
                let beside = &mut self.beside[now.year * places.len() + home];
                beside
                    .iter_mut()
                    .zip(more)
                    .for_each(|(sum, more)| *sum += more);
            }
            if now.year + 1 == self.years {
                continue;
            }
            let next = years.get(at + 1);
            let next = next.filter(|next| (next.project, next.year) == (now.project, now.year + 1));
            let outcome = match next {
                None => 4,
                Some(next) if next.edits < LEAST[0] => 3,
                Some(next) if next.main.0 == home => 0,
                Some(next) if Some(next.main.0) == english => 1,
                Some(_) => 2,
            };
            for (group, _) in LEAST
                .iter()
                .enumerate()
                .filter(|(_, least)| most >= **least)
            {
                let row = (group * self.years + now.year) * places.len() + home;
                self.outcomes[row * OUTCOMES + outcome] += 1;
                if let Some(next) = next.filter(|_| outcome == 1 || outcome == 2) {
                    let pair = [group, now.year, home, next.main.0];
                    *self.pairs.entry(pair).or_default() += 1;
                }
            }
        }
    }

    pub(super) fn merge(&mut self, other: &Self) {
        let outcomes = self.outcomes.iter_mut().zip(&other.outcomes);
        outcomes.for_each(|(sum, more)| *sum += more);
        let beside = self.beside.iter_mut().flatten();
        let more = other.beside.iter().flatten();
        beside.zip(more).for_each(|(sum, more)| *sum += more);
        for (pair, more) in &other.pairs {
            *self.pairs.entry(*pair).or_default() += more;
        }
    }
}
