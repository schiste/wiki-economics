//! The tables of one edition about roles, and the careers of its admins.
//!
//! These counts are shown however small they are. Every wiki publishes who holds
//! a role, what each of them did with it and all their edits, so a count of two
//! admins tells nothing new. What follows people between editions or over the
//! years is in `role_careers`, and small groups are withheld there.

use super::file::{BUCKETS, EditionFile, Row};
use super::role_dates::Ends;
use super::role_log::RoleLog;
use super::role_stints::{self, Stint};
use anyhow::Result;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

/// Below this, the middle value of a group could describe one person.
const FEWEST_FOR_MEDIAN: usize = 5;
const ADMIN: &str = "sysop";

/// Everything about roles that is known of an edition.
pub(super) struct Sources {
    pub(super) log: RoleLog,
    pub(super) ends: Ends,
    pub(super) listed: HashMap<u32, HashSet<String>>,
}

/// An admin of one edition.
#[derive(Clone, Debug)]
pub(super) struct Admin {
    pub(super) person: u32,
    pub(super) first_edit: usize,
    pub(super) stints: Vec<Stint>,
}

/// What everyone together did in each month, and the rows of people with a role.
struct Edits {
    all: Vec<u64>,
    active: Vec<u64>,
    by_person: HashMap<u32, Vec<Row>>,
}

fn edits(file: &EditionFile, wanted: &HashSet<u32>, months: usize) -> Result<Edits> {
    let mut edits = Edits {
        all: vec![0; months],
        active: vec![0; months],
        by_person: HashMap::new(),
    };
    for bucket in 0..BUCKETS {
        for row in file.rows(bucket)? {
            let month = usize::from(row.month);
            edits.all[month] += u64::from(row.edits);
            edits.active[month] += u64::from(row.edits >= 5);
            if wanted.contains(&row.person) {
                edits.by_person.entry(row.person).or_default().push(row);
            }
        }
    }
    Ok(edits)
}

/// The middle value, unless it would be about too few people.
fn median(mut values: Vec<usize>) -> Option<usize> {
    values.sort_unstable();
    let middle = values.get(values.len() / 2).copied();
    middle.filter(|_| values.len() >= FEWEST_FOR_MEDIAN)
}

/// The report of an edition, and its admins.
pub(super) fn edition(
    wiki: &str,
    version: &str,
    file: &EditionFile,
    sources: &Sources,
    months: usize,
) -> Result<(Value, Vec<Admin>)> {
    let shared = &sources.log.shared;
    let edits = edits(file, &shared.values().copied().collect(), months)?;
    let rows = |account: u32| -> &[Row] {
        let person = shared.get(&account);
        let rows = person.and_then(|person| edits.by_person.get(person));
        rows.map_or(&[], Vec::as_slice)
    };
    let first_edit = |account| rows(account).first().map(|row| usize::from(row.month));
    let (listed, ends) = (&sources.listed, &sources.ends);
    // The edits of bots are not in the file, only that they exist.
    let started = |account| {
        let edited = shared.contains_key(&account);
        first_edit(account).or_else(|| edited.then_some(role_stints::LOG_START))
    };
    let stints = role_stints::all(&sources.log, ends, listed, started, months - 1);
    let years = months.div_ceil(12);

    let mut roles = Map::new();
    for stints in stints.chunk_by(|one, other| one.role == other.role) {
        let (mut held, mut edited) = (vec![0; months], vec![0; months]);
        let (mut gained, mut lost) = (vec![0; years], vec![0; years]);
        for stint in stints {
            (stint.from..stint.to.unwrap_or(months)).for_each(|month| held[month] += 1);
            let own = rows(stint.account).iter().map(|row| usize::from(row.month));
            own.filter(|month| stint.covers(*month))
                .for_each(|month| edited[month] += 1);
            gained[stint.from / 12] += u32::from(stint.logged);
            stint.to.into_iter().for_each(|to| lost[to / 12] += 1);
        }
        let table = json!({"held": held, "edited": edited, "gained": gained, "lost": lost});
        roles.insert(stints[0].role.clone(), table);
    }

    let mut careers: BTreeMap<u32, Vec<Stint>> = BTreeMap::new();
    for stint in stints.into_iter().filter(|stint| stint.role == ADMIN) {
        careers.entry(stint.account).or_default().push(stint);
    }
    let work: HashMap<(u32, usize), u32> = sources
        .log
        .work
        .iter()
        .map(|(person, month, actions)| ((*person, *month), *actions))
        .collect();
    let (mut used, mut silent) = (vec![0; months], vec![0; months]);
    let mut by_admins = vec![0_u64; months];
    let mut waits = vec![Vec::new(); years];
    let mut experience = vec![Vec::new(); years];
    let mut admins = Vec::new();
    for (account, stints) in careers {
        let person = shared.get(&account).copied();
        let own: HashMap<usize, u32> = rows(account)
            .iter()
            .map(|row| (usize::from(row.month), row.edits))
            .collect();
        for month in (0..months).filter(|month| stints.iter().any(|one| one.covers(*month))) {
            let worked = person.is_some_and(|person| work.contains_key(&(person, month)));
            let edits = own.get(&month).copied().unwrap_or(0);
            used[month] += u32::from(worked);
            silent[month] += u32::from(!worked && edits == 0);
            by_admins[month] += u64::from(edits);
        }
        let Some((person, first_edit)) = person.zip(first_edit(account)) else {
            continue;
        };
        let start = stints[0].from;
        if stints[0].logged {
            waits[start / 12].push(start.saturating_sub(first_edit));
        }
        for (year, experience) in experience.iter_mut().enumerate() {
            let month = (year * 12 + 11).min(months - 1);
            if stints.iter().any(|stint| stint.covers(month)) {
                experience.push(month.saturating_sub(first_edit));
            }
        }
        admins.push(Admin {
            person,
            first_edit,
            stints,
        });
    }

    let mut hands: Vec<HashMap<u32, u64>> = vec![HashMap::new(); years];
    for (person, month, actions) in &sources.log.work {
        let year = hands.get_mut(month / 12);
        let sum = year.map(|year| year.entry(*person).or_default());
        sum.into_iter().for_each(|sum| *sum += u64::from(*actions));
    }
    let share_of_work = |people: HashMap<u32, u64>| {
        let mut work: Vec<u64> = people.into_values().collect();
        work.sort_unstable_by(|one, other| other.cmp(one));
        let all: u64 = work.iter().sum();
        let mut left = all.div_ceil(2);
        let half = work.iter().take_while(|actions| {
            let needed = left > 0;
            left = left.saturating_sub(**actions);
            needed
        });
        [half.count() as u64, work.len() as u64, all]
    };
    let hands: Vec<_> = hands.into_iter().map(share_of_work).collect();
    let medians = |values: Vec<Vec<usize>>| values.into_iter().map(median).collect::<Vec<_>>();
    let report = json!({
        "schema_version": 1,
        "license_spdx": "MIT",
        "wiki": wiki,
        "snapshot": version,
        "start": "2001-01",
        "roles": roles,
        "admins": {
            "used_tools": used,
            "silent": silent,
            "edits": by_admins,
            "hands": hands,
            "months_before": medians(waits),
            "months_since_first_edit": medians(experience),
        },
        "everyone": {"active": edits.active, "edits": edits.all},
    });
    Ok((report, admins))
}
