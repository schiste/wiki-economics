//! Reads who gained or lost a role, and how much work admins did, from a history dump.

use crate::article_themes::month_index;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};

/// Roles that every account gets by itself, or that only a system account has.
const AUTOMATIC: [&str; 3] = ["confirmed", "extendedconfirmed", "flow-bot"];

/// The roles of an account from one moment on.
#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
pub(super) struct Change {
    pub(super) account: u32,
    /// Digits only, such as 20050905233916.
    pub(super) time: String,
    /// The number of the event in the public log.
    pub(super) event: u64,
    pub(super) roles: BTreeSet<String>,
}

/// What the history of an edition tells about roles.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(super) struct RoleLog {
    pub(super) changes: Vec<Change>,
    /// Pages deleted or restored, people blocked, and roles changed by an admin in a month.
    pub(super) work: Vec<(u32, usize, u32)>,
    /// The account number shared by all editions, by the number of this edition.
    pub(super) shared: HashMap<u32, u32>,
}

/// The roles that someone was given on purpose.
pub(super) fn lasting(roles: &HashSet<String>) -> impl Iterator<Item = &str> {
    let roles = roles.iter().map(String::as_str);
    roles.filter(|role| !AUTOMATIC.contains(role))
}

/// A role keeps its first name. Those of automatic accounts are only about being one.
fn role_names(names: &str, bot: bool) -> BTreeSet<String> {
    let names = names.split(',').map(|name| match name {
        "oversight" => "suppress",
        name => name,
    });
    names
        .filter(|name| !name.is_empty() && !AUTOMATIC.contains(name))
        .filter(|name| !bot || name.contains("bot"))
        .map(str::to_string)
        .collect()
}

impl RoleLog {
    /// Take what a line of the dump tells. The columns are those of `schema::COLUMNS`.
    ///
    /// `listed` has the accounts whose shared number is needed.
    pub(super) fn add(&mut self, line: &[u8], listed: &HashSet<u32>) -> Option<()> {
        let mut start = line.splitn(9, |byte| *byte == b'\t');
        let entity = start.nth(2)?;
        let number = |bytes: &[u8]| std::str::from_utf8(bytes).ok()?.parse::<u32>().ok();
        if entity == b"revision" {
            let account = number(start.nth(3)?).filter(|account| listed.contains(account))?;
            self.shared.insert(account, number(start.next()?)?);
            return Some(());
        }
        let line = std::str::from_utf8(line).ok()?;
        let columns: Vec<&str> = line.trim_end_matches('\n').split('\t').collect();
        let (event, time) = (*columns.get(3)?, *columns.get(4)?);
        let changed = entity == b"user" && event == "altergroups";
        if changed {
            let account = columns.get(41)?.parse().ok()?;
            let shared = columns.get(42)?.parse().ok();
            self.shared.extend(shared.map(|person| (account, person)));
            self.changes.push(Change {
                account,
                time: time.chars().filter(char::is_ascii_digit).take(14).collect(),
                event: columns.get(1)?.parse().unwrap_or(0),
                roles: role_names(columns.get(47)?, !columns.get(50)?.is_empty()),
            });
        }
        let deleted = entity == b"page" && matches!(event, "delete" | "restore");
        let admin = columns.get(12)?.split(',').any(|role| role == "sysop");
        let person = columns.get(7)?.parse().ok()?;
        if admin && columns.get(15)?.is_empty() && (changed || deleted || event == "alterblocks") {
            self.work.push((person, month_index(time)?, 1));
        }
        Some(())
    }

    /// Put the parts of an edition together: one row for each admin and month.
    pub(super) fn together(parts: impl IntoIterator<Item = Self>) -> Self {
        let mut all = Self::default();
        for part in parts {
            all.changes.extend(part.changes);
            all.work.extend(part.work);
            all.shared.extend(part.shared);
        }
        all.changes.sort();
        all.work.sort_unstable();
        all.work.dedup_by(|next, sum| {
            let same = (next.0, next.1) == (sum.0, sum.1);
            sum.2 += if same { next.2 } else { 0 };
            same
        });
        all
    }
}
