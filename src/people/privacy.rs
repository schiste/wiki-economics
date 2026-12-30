//! Withholds counts that could point to a few people.

/// Below this, Wikimedia's data publication guidelines call a count of people sensitive.
pub(super) const FEWEST: u32 = 25;

/// A table to publish: `None` stands for a count that is withheld.
pub(super) type Shown = Vec<Vec<Option<u64>>>;

/// Which totals of a table can be known from other published tables.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Known {
    Rows,
    Columns,
    Both,
}

/// Withhold the cells of too few people.
///
/// A single gap in a line whose total is known could be worked out from the
/// other cells, so such a line gets a second gap.
pub(super) fn show(sums: &[Vec<u64>], people: &[Vec<u32>], known: Known) -> Shown {
    let mut shown: Shown = Vec::with_capacity(sums.len());
    for (sums, people) in sums.iter().zip(people) {
        let few = |people: u32| (1..FEWEST).contains(&people);
        let cells = sums.iter().zip(people);
        shown.push(
            cells
                .map(|(sum, people)| (!few(*people)).then_some(*sum))
                .collect(),
        );
    }
    let (rows, columns) = (shown.len(), shown.first().map_or(0, Vec::len));
    let mut lines: Vec<Vec<(usize, usize)>> = Vec::new();
    if known != Known::Columns {
        lines.extend((0..rows).map(|row| (0..columns).map(|column| (row, column)).collect()));
    }
    if known != Known::Rows {
        lines.extend((0..columns).map(|column| (0..rows).map(|row| (row, column)).collect()));
    }
    // A new gap in a row can be the only one in its column, so look again until all is well.
    while let Some((row, column)) = lines.iter().find_map(|line| second_gap(&shown, line)) {
        shown[row][column] = None;
    }
    shown
}

/// If a line has exactly one gap: the cell to withhold too, the smallest that is not zero.
fn second_gap(shown: &Shown, line: &[(usize, usize)]) -> Option<(usize, usize)> {
    let value = |cell: &(usize, usize)| shown[cell.0][cell.1];
    let gaps = line.iter().filter(|cell| value(cell).is_none()).count();
    let visible = line.iter().filter(|cell| value(cell).is_some());
    let smallest = visible.min_by_key(|cell| (value(cell) == Some(0), value(cell)));
    smallest.filter(|_| gaps == 1).copied()
}
