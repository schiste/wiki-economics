//! Reads who edited, and when, straight from a history dump.

use super::file::Row;
use super::role_log::RoleLog;
use crate::article_themes::month_index;
use crate::bz2_blocks::Bz2Reader;
use crate::read_ahead::ReadAhead;
use anyhow::{Context, Result};
use std::collections::{HashMap, HashSet};
use std::io::BufRead;
use std::path::Path;

/// What one dump file tells.
pub(super) struct Counted {
    pub(super) rows: Vec<Row>,
    /// Edits of accounts without a shared number.
    pub(super) unlinked: u64,
    pub(super) roles: RoleLog,
}

struct Edit {
    /// The account number shared by all editions, if it is known.
    person: Option<u32>,
    month: usize,
    article: bool,
}

/// An edit by a registered person. Bots, visitors and temporary accounts are left out.
///
/// Edits on pages that were deleted since are left out too. With these rules
/// the activity levels are the same as those that Wikimedia publishes.
///
/// The columns are those of `schema::COLUMNS`. A line has 78 of them, and most
/// lines can be dropped after a few, so the rest is not even split.
fn edit(line: &[u8]) -> Option<Edit> {
    let mut columns = line.split(|byte| *byte == b'\t');
    if columns.nth(2)? != b"revision" || columns.next()? != b"create" {
        return None;
    }
    let month = month_index(std::str::from_utf8(columns.next()?).ok()?)?;
    let person = columns.nth(2)?; // 7: event_user_central_id
    let bot = columns.nth(7)?; // 15: event_user_is_bot_by
    let visitor = columns.nth(3)?; // 19: event_user_is_anonymous
    let temporary = columns.next()?; // 20: event_user_is_temporary
    let article = columns.nth(13)?; // 34: page_namespace_is_content
    if !bot.is_empty() || visitor == b"true" || temporary == b"true" {
        return None;
    }
    let deleted = columns.nth(35)?; // 70: revision_is_deleted_by_page_deletion
    (deleted != b"true").then(|| Edit {
        person: std::str::from_utf8(person)
            .ok()
            .and_then(|id| id.parse().ok()),
        month,
        article: article == b"true",
    })
}

/// Add up the edits of a dump file. Edits after the last month are left out.
///
/// `listed` has the accounts that have a role now.
pub(super) fn count(path: &Path, months: usize, listed: &HashSet<u32>) -> Result<Counted> {
    let mut lines = Bz2Reader::new(ReadAhead::open(path)?);
    let mut line = Vec::new();
    let mut unlinked = 0;
    let mut roles = RoleLog::default();
    let mut people: HashMap<(u32, usize), (u32, u32)> = HashMap::new();
    let failed = || format!("{} could not be read", path.display());
    while lines.read_until(b'\n', &mut line).with_context(failed)? > 0 {
        roles.add(&line, listed);
        let edit = edit(&line).filter(|edit| edit.month < months);
        line.clear();
        let Some(edit) = edit else { continue };
        let Some(person) = edit.person else {
            unlinked += 1;
            continue;
        };
        let sum = people.entry((person, edit.month)).or_default();
        sum.0 += 1;
        sum.1 += u32::from(edit.article);
    }
    let row = |((person, month), (edits, articles))| Row {
        person,
        month: month as u16,
        edits,
        articles,
    };
    Ok(Counted {
        rows: people.into_iter().map(row).collect(),
        unlinked,
        roles: RoleLog::together([roles]),
    })
}
