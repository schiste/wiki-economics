//! Counts how often each case occurs, and for how many different people.

/// People are added one after the other, so the last person seen tells whether
/// the next one is new. No list of people is kept.
#[derive(Clone, Debug, Default)]
pub(super) struct Tally {
    pub(super) sums: Vec<u64>,
    pub(super) people: Vec<u32>,
    last: Vec<Option<u32>>,
}

impl Tally {
    pub(super) fn new(cells: usize) -> Self {
        Self {
            sums: vec![0; cells],
            people: vec![0; cells],
            last: vec![None; cells],
        }
    }

    pub(super) fn add(&mut self, cell: usize, person: u32) {
        self.sums[cell] += 1;
        if self.last[cell].replace(person) != Some(person) {
            self.people[cell] += 1;
        }
    }

    /// Add the counts of other people.
    pub(super) fn merge(&mut self, other: &Self) {
        let sums = self.sums.iter_mut().zip(&other.sums);
        sums.for_each(|(sum, more)| *sum += more);
        let people = self.people.iter_mut().zip(&other.people);
        people.for_each(|(people, more)| *people += more);
    }
}
