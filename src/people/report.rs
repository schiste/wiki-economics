//! The published files: counts only, with those of too few people withheld.

use super::changes::STATES;
use super::edition::{EditionCounts, LEVELS, SCOPES, STEPS};
use super::movement::{self, OUTCOMES};
use super::once::{LEAST, Once};
use super::pairs::tellable;
use super::privacy::{FEWEST, Known, show};
use super::tables::{Editions, Totals};
use super::tally::Tally;
use serde_json::{Map, Value, json};

const SCOPE_NAMES: [&str; SCOPES] = ["all_pages", "articles"];
const FIRST_YEAR: usize = 2001;

/// Build an object with one entry for each name.
fn by_name<T>(names: impl IntoIterator<Item = T>, value: impl Fn(usize) -> Value) -> Value
where
    T: ToString,
{
    let names = names.into_iter().enumerate();
    let object: Map<_, _> = names
        .map(|(at, name)| (name.to_string(), value(at)))
        .collect();
    Value::Object(object)
}

/// The tables of one edition.
pub(super) fn edition(wiki: &str, version: &str, counts: &EditionCounts) -> Value {
    let years = counts.years;
    let yearly = |tally: &Tally, rows: usize, columns: usize, known: Known| {
        let table = |number: usize| {
            let cells = number * rows * columns..(number + 1) * rows * columns;
            let sums = tally.sums[cells.clone()].chunks(columns);
            let people = tally.people[cells].chunks(columns);
            let sums: Vec<_> = sums.map(<[_]>::to_vec).collect();
            let people: Vec<_> = people.map(<[_]>::to_vec).collect();
            json!(show(&sums, &people, known))
        };
        by_name(SCOPE_NAMES, |scope| {
            by_name(FIRST_YEAR..FIRST_YEAR + years, |year| {
                table(scope * years + year)
            })
        })
    };
    // The levels tell how many people were active, but not how many started in a year.
    let starts = |tally: &Tally| yearly(tally, years, LEVELS, Known::Columns);
    let levels = by_name(SCOPE_NAMES, |scope| {
        let months = scope * counts.months * LEVELS..(scope + 1) * counts.months * LEVELS;
        json!(counts.levels[months].chunks(LEVELS).collect::<Vec<_>>())
    });
    json!({
        "schema_version": 1,
        "license_spdx": "MIT",
        "wiki": wiki,
        "snapshot": version,
        "start": "2001-01",
        "fewest_people": FEWEST,
        "levels": levels,
        "start_years": {
            "here": starts(&counts.starts[0]),
            "anywhere": starts(&counts.starts[1]),
        },
        "changes": by_name(STEPS.map(|step| format!("after_{step}_months")), |step| {
            yearly(&counts.changes[step], STATES, STATES, Known::Both)
        }),
    })
}

/// People counted once. If only a few are in several editions, the difference
/// between the sum and the number of people would show how many.
fn people_once(once: &Once, group: usize) -> Value {
    let width = LEAST.len();
    by_name(SCOPE_NAMES, |scope| {
        by_name(LEAST, |level| {
            let first = (group * SCOPES + scope) * once.months;
            let month = |month| {
                let [sum, people, several] = once.people[(first + month) * width + level];
                let few = (1..u64::from(FEWEST)).contains(&several);
                [
                    Some(sum),
                    (!few).then_some(people),
                    (!few).then_some(several),
                ]
            };
            json!((0..once.months).map(month).collect::<Vec<_>>())
        })
    })
}

/// The tables of all editions together.
pub(super) fn together(
    version: &str,
    editions: &Editions,
    totals: &Totals,
    unlinked: u64,
) -> Value {
    let (movement, number) = (&totals.movement, editions.wikis.len());
    let few = u64::from(FEWEST);
    // The editions of a project, with the sum of their people and what can be shown of the outcomes.
    let outcomes = |project: usize, group: usize, year: usize| {
        let own = |edition: &usize| editions.places[*edition].project == project;
        let numbers: Vec<_> = (0..number).filter(own).collect();
        let row = |edition: &usize| {
            let first = ((group * movement.years + year) * number + edition) * OUTCOMES;
            movement.outcomes[first..first + OUTCOMES].to_vec()
        };
        let people: Vec<Vec<u32>> = numbers.iter().map(row).collect();
        let sums: Vec<Vec<u64>> = people
            .iter()
            .map(|row| row.iter().copied().map(u64::from).collect())
            .collect();
        let shown = show(&sums, &people, Known::Rows);
        let all = sums.iter().map(|row| row.iter().sum::<u64>());
        numbers
            .into_iter()
            .zip(all)
            .zip(shown)
            .collect::<Vec<((usize, u64), Vec<Option<u64>>)>>()
    };
    let years = |last: usize| FIRST_YEAR..FIRST_YEAR + last;
    let table = |project: usize, group: usize, year: usize| {
        let rows = outcomes(project, group, year).into_iter();
        let enough = rows.filter(|((_, all), _)| *all >= few);
        let row = |((edition, all), shown): ((usize, u64), _)| {
            (editions.wikis[edition].clone(), json!([all, shown]))
        };
        Value::Object(enough.map(row).collect())
    };
    let pairs = |group: usize| {
        let mut rows = Vec::new();
        for year in 0..movement.years - 1 {
            for project in 0..editions.projects.len() {
                for ((from, _), shown) in outcomes(project, group, year) {
                    let own = [group, year, from, 0]..=[group, year, from, number];
                    let own = movement.pairs.range(own);
                    let own = own.map(|(pair, people)| (pair[3], *people));
                    for (to, people) in tellable(own, editions.places[from].english, &shown) {
                        let (from, to) = (&editions.wikis[from], &editions.wikis[to]);
                        rows.push(json!([FIRST_YEAR + year, from, to, people]));
                    }
                }
            }
        }
        json!(rows)
    };
    let beside = |year: usize| {
        let row = &movement.beside[year * number..(year + 1) * number];
        let known = editions.wikis.iter().zip(row);
        let enough = |also: u64| also == 0 || also >= few;
        let known = known.filter(|(_, counts)| counts[0] >= few && enough(counts[1]));
        json!(known.collect::<std::collections::BTreeMap<_, _>>())
    };
    let groups = editions.projects.iter().copied().chain(["all"]);
    json!({
        "schema_version": 1,
        "license_spdx": "MIT",
        "snapshot": version,
        "start": "2001-01",
        "fewest_people": FEWEST,
        "editions": editions.wikis,
        "edits_without_shared_account": unlinked,
        "people_once": by_name(groups, |group| people_once(&totals.once, group)),
        "movement": by_name(&editions.projects, |project| {
            by_name(movement::LEAST, |group| {
                by_name(years(movement.years - 1), |year| table(project, group, year))
            })
        }),
        "pairs": by_name(movement::LEAST, pairs),
        "beside_english": by_name(years(movement.years), beside),
    })
}
