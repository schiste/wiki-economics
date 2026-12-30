//! Turns role changes into stints: from when until when an account had a role.

use super::role_dates::Ends;
use super::role_log::{Change, RoleLog};
use crate::article_themes::month_index;
use std::collections::{BTreeMap, HashMap, HashSet};

/// The log of roles starts here, so nobody is known to hold one before.
pub(super) const LOG_START: usize = 4 * 12;

/// Roles that global volunteers take for minutes and give back on another wiki.
const VISITED: [&str; 2] = ["checkuser", "suppress"];

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(super) struct Stint {
    pub(super) role: String,
    pub(super) account: u32,
    pub(super) from: usize,
    /// The month in which the role ended, or none if the account still has it.
    pub(super) to: Option<usize>,
    /// Whether the log tells when it started, or this is only assumed.
    pub(super) logged: bool,
}

impl Stint {
    /// Whether the account had the role at the end of a month.
    pub(super) fn covers(&self, month: usize) -> bool {
        self.from <= month && self.to.is_none_or(|to| month < to)
    }
}

/// The month of a time such as 20050905233916.
fn month(time: &str) -> usize {
    let month = time.get(..4).zip(time.get(4..6));
    let month = month.and_then(|(year, month)| month_index(&format!("{year}-{month}")));
    month.unwrap_or(0)
}

/// The stints of one account, from its changes in the order of time.
fn of_account(changes: &[Change], ends: &Ends, last: usize) -> Vec<Stint> {
    let mut stints = Vec::new();
    // The start of each role that the account has, and the time it runs out.
    let mut open: BTreeMap<&str, (usize, Option<&String>)> = BTreeMap::new();
    for change in changes {
        let limited = ends.get(&change.event);
        let limit = |role: &str| limited.and_then(|ends| ends.get(role));
        let mut kept = BTreeMap::new();
        for (role, (from, end)) in open {
            let ran_out = end.filter(|end| **end <= change.time);
            if ran_out.is_none() && change.roles.contains(role) {
                kept.insert(role, (from, limit(role)));
            } else {
                let to = Some(month(ran_out.unwrap_or(&change.time)));
                stints.push((role, from, to));
            }
        }
        for role in &change.roles {
            let new = (month(&change.time), limit(role));
            kept.entry(role).or_insert(new);
        }
        open = kept;
    }
    let still = open.into_iter().map(|(role, (from, end))| {
        let to = end.map(|end| month(end)).filter(|end| *end <= last);
        (role, from, to)
    });
    stints.extend(still);
    let account = changes.first().map_or(0, |change| change.account);
    let stint = |(role, from, to): (&str, usize, Option<usize>)| Stint {
        role: role.to_string(),
        account,
        from,
        to,
        logged: true,
    };
    stints.into_iter().map(stint).collect()
}

/// End what the log leaves open but the list of today does not have. When it
/// ended is unknown, so it counts until the newest month. A visit is left out.
fn close(stints: &mut Vec<Stint>, listed: &HashMap<u32, HashSet<String>>, last: usize) {
    // Every edition has an account of the software with a role.
    if listed.is_empty() {
        return;
    }
    let gone = |stint: &Stint| {
        let roles = listed.get(&stint.account);
        stint.to.is_none() && !roles.is_some_and(|roles| roles.contains(&stint.role))
    };
    stints.retain(|stint| !gone(stint) || !VISITED.contains(&stint.role.as_str()));
    let ended = stints.iter_mut().filter(|stint| gone(stint));
    ended.for_each(|stint| stint.to = Some(last.max(stint.from)));
}

/// All stints of an edition.
///
/// `first_edit` is the month in which an account started, if it ever edited. A
/// role that the log does not know counts from then on. An account that never
/// edited and is not in the log belongs to the software.
pub(super) fn all(
    log: &RoleLog,
    ends: &Ends,
    listed: &HashMap<u32, HashSet<String>>,
    first_edit: impl Fn(u32) -> Option<usize>,
    last: usize,
) -> Vec<Stint> {
    let mut changes = log.changes.clone();
    changes.retain(|change| month(&change.time) <= last);
    let accounts = changes.chunk_by(|one, other| one.account == other.account);
    let mut stints: Vec<_> = accounts
        .flat_map(|changes| of_account(changes, ends, last))
        .collect();
    close(&mut stints, listed, last);
    let logged: HashSet<u32> = changes.iter().map(|change| change.account).collect();
    for (account, roles) in listed {
        let from = first_edit(*account).filter(|_| !logged.contains(account));
        let Some(from) = from else { continue };
        let known = super::role_log::lasting(roles);
        stints.extend(known.map(|role| Stint {
            role: role.to_string(),
            account: *account,
            from: from.max(LOG_START),
            to: None,
            logged: false,
        }));
    }
    stints.retain(|stint| stint.from <= last);
    stints.sort();
    stints
}
