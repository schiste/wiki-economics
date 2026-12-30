//! What happens to admins, over all editions together.

use super::privacy::{FEWEST, Known, show};
use super::role_series::Admin;
use serde_json::{Value, json};
use std::collections::HashMap;

/// The admins of a group of editions, each edition by itself.
pub(super) fn report(editions: &[&[Admin]], months: usize) -> Value {
    let (last, years) = (months - 1, months.div_ceil(12));
    let mut people: HashMap<u32, (usize, Vec<usize>)> = HashMap::new();
    let mut waits = vec![Vec::new(); years];
    let mut kept = vec![vec![0_u32; years]; years];
    for admin in editions.iter().copied().flatten() {
        let holds = |month| admin.stints.iter().any(|stint| stint.covers(month));
        let own = (admin.first_edit, vec![0; months]);
        let person = people.entry(admin.person).or_insert(own);
        person.0 = person.0.min(admin.first_edit);
        let held = (0..months).filter(|month| holds(*month));
        held.for_each(|month| person.1[month] += 1);
        if !admin.stints[0].logged {
            continue;
        }
        let start = admin.stints[0].from;
        waits[start / 12].push(start.saturating_sub(admin.first_edit));
        for (after, still) in kept[start / 12].iter_mut().enumerate() {
            *still += u32::from(after == 0 || holds(start + after * 12));
        }
    }
    let mut once = vec![[0; 2]; months];
    let mut generations = vec![0_u32; years];
    for (first_edit, held) in people.values() {
        for (month, editions) in held.iter().enumerate() {
            once[month][0] += u32::from(*editions > 0);
            once[month][1] += u32::from(*editions > 1);
        }
        generations[first_edit / 12] += u32::from(held[last] > 0);
    }
    let few = |people: u32| (1..FEWEST).contains(&people);
    // The admins of each edition are public. Together with the number of people they
    // would show how many are in several editions, so both are withheld.
    let shown = |people: [u32; 2]| (!few(people[1])).then_some(people);
    let once: Vec<_> = once.into_iter().map(shown).collect();
    let enough = |people: usize| people >= FEWEST as usize;
    let quartiles = |mut waits: Vec<usize>| {
        waits.sort_unstable();
        let at = |quarter: usize| waits[(waits.len() - 1) * quarter / 4];
        enough(waits.len()).then(|| [waits.len(), at(1), at(2), at(3)])
    };
    // A year counts once everyone who started in it can have stayed that long.
    let seen = |year: usize| (months / 12).saturating_sub(year);
    let kept = kept.into_iter().enumerate().map(|(year, mut still)| {
        still.truncate(seen(year));
        let first = still.first().copied().unwrap_or(0);
        // Whole percentages, and none where only a few stayed or only a few left.
        let percent = |still: u32| {
            let shown = !few(still) && !few(first - still);
            shown.then(|| (100 * still + first / 2) / first)
        };
        let percent = || still.into_iter().map(percent).collect::<Vec<_>>();
        enough(first as usize).then(percent)
    });
    let sums = [generations.iter().copied().map(u64::from).collect()];
    json!({
        "people": once,
        "months_before": waits.into_iter().map(quartiles).collect::<Vec<_>>(),
        "kept": kept.collect::<Vec<_>>(),
        "first_edit_years": show(&sums, &[generations], Known::Rows)[0],
    })
}
