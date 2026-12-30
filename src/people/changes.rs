//! Where people stand some months after a month in which they were active, or before one.

/// From: new, returning, then the four activity levels.
/// To: stopped, paused, then the four activity levels.
pub(super) const STATES: usize = 6;

/// An active month and its activity level, from 0 to 3.
pub(super) type Active = (usize, usize);

/// Compare each month with the one `step` months later: `found(month, from, to)`.
///
/// Every pair of months with activity in at least one of them is found once.
/// Someone absent in the later month has paused if they edited in between, and
/// has stopped if not. Someone absent in the earlier month returns if they had
/// edited before, and is new if not.
pub(super) fn each(
    active: &[Active],
    step: usize,
    months: usize,
    mut found: impl FnMut(usize, usize, usize),
) {
    let level = |month: usize| {
        let place = active.binary_search_by_key(&month, |(month, _)| *month);
        place.ok().map(|place| active[place].1 + 2)
    };
    for (place, (month, now)) in active.iter().enumerate() {
        let later = month + step;
        if later < months {
            let next = active.get(place + 1);
            let paused = next.is_some_and(|(next, _)| *next < later);
            found(*month, now + 2, level(later).unwrap_or(usize::from(paused)));
        }
        let earlier = month.checked_sub(step);
        if let Some(earlier) = earlier.filter(|earlier| level(*earlier).is_none()) {
            let returning = active[0].0 < earlier;
            found(earlier, usize::from(returning), now + 2);
        }
    }
}
