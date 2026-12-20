//! Numeric account IDs are locally dense, with gaps and occasional high IDs.
//! Allocate only touched pages. Keep the first known names in page-local
//! buffers so the log pass doesn't retain millions of string allocations.
use super::{AccountBlockTransition, block_transition_for_name, normalize_account_name};
use anyhow::{Context, Result};
use std::collections::HashMap;

const WIDTH: usize = 1024;
const SPAN: i64 = WIDTH as i64;

#[derive(Clone, Copy)]
struct Slot {
    month: [u8; 7],
    edited: bool,
    named: bool,
}

struct Page {
    slots: Box<[Option<Slot>]>,
    names: String,
    // Offsets always point to UTF-8 boundaries in the append-only names buffer.
    ends: Vec<(u16, u32)>,
}

impl Default for Page {
    fn default() -> Self {
        Self {
            slots: vec![None; WIDTH].into_boxed_slice(),
            names: String::new(),
            ends: Vec::new(),
        }
    }
}

#[derive(Default)]
pub(super) struct AccountIndex {
    pages: HashMap<i64, Page>,
}

impl AccountIndex {
    pub(super) fn is_empty(&self) -> bool {
        self.pages.is_empty()
    }

    /// The caller validates YYYY-MM. Duplicate events retain the earliest
    /// registration month and the first known target name independently.
    pub(super) fn record(&mut self, id: i64, month: &str, name: Option<&str>) -> Result<bool> {
        let month: [u8; 7] = month
            .as_bytes()
            .try_into()
            .context("invalid registration month")?;
        let page = self.pages.entry(id.div_euclid(SPAN)).or_default();
        let offset = id.rem_euclid(SPAN) as usize;
        let slot = page.slots[offset].get_or_insert(Slot {
            month,
            edited: false,
            named: false,
        });
        let conflict = slot.month != month;
        slot.month = slot.month.min(month);
        if !slot.named
            && let Some(name) = name
        {
            page.names.push_str(&normalize_account_name(name));
            page.ends
                .push((u16::try_from(offset)?, u32::try_from(page.names.len())?));
            slot.named = true;
        }
        Ok(conflict)
    }

    pub(super) fn resolve_names(
        &mut self,
        transitions: &HashMap<String, AccountBlockTransition>,
    ) -> HashMap<i64, AccountBlockTransition> {
        let mut matched = HashMap::new();
        for (&page_id, page) in &mut self.pages {
            let names = std::mem::take(&mut page.names);
            let mut start = 0;
            for (offset, end) in std::mem::take(&mut page.ends) {
                let name = &names[start..end as usize];
                if let Some(transition) = block_transition_for_name(transitions, name) {
                    matched.insert(page_id * SPAN + i64::from(offset), transition.clone());
                }
                start = end as usize;
            }
        }
        matched
    }

    pub(super) fn mark_edited(&mut self, id: i64) -> bool {
        let Some(page) = self.pages.get_mut(&id.div_euclid(SPAN)) else {
            return false;
        };
        let Some(slot) = &mut page.slots[id.rem_euclid(SPAN) as usize] else {
            return false;
        };
        slot.edited = true;
        true
    }

    pub(super) fn entries(self) -> impl Iterator<Item = (i64, [u8; 7], bool)> {
        self.pages.into_iter().flat_map(|(page_id, page)| {
            page.slots
                .into_vec()
                .into_iter()
                .enumerate()
                .filter_map(move |(offset, slot)| {
                    slot.map(|s| (page_id * SPAN + offset as i64, s.month, s.edited))
                })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::patrol::AccountBlockState;

    #[test]
    fn sparse_ids_keep_first_name_and_earliest_month() -> Result<()> {
        let mut accounts = AccountIndex::default();
        assert!(accounts.is_empty());
        assert!(!accounts.mark_edited(42));
        assert!(accounts.record(1, "bad", None).is_err());
        let target = SPAN - 1;
        assert!(!accounts.record(target, "2024-06", None)?);
        assert!(accounts.record(target, "2024-03", Some("Éditeur_中文"))?);
        assert!(!accounts.record(target, "2024-03", Some("Later"))?);
        assert!(accounts.record(target, "2025-01", None)?);
        assert!(accounts.mark_edited(target));
        assert!(!accounts.mark_edited(1));
        for id in [0, SPAN, i64::MAX, i64::MIN] {
            accounts.record(id, "2024-05", Some("Other"))?;
        }
        assert_eq!(accounts.pages.len(), 4);
        let transition = AccountBlockTransition {
            timestamp: "2025-01-03T00:00:00Z".into(),
            log_id: 1,
            state: AccountBlockState::Indefinite,
        };
        let matched = accounts.resolve_names(&HashMap::from([(
            "Éditeur 中文".into(),
            transition.clone(),
        )]));
        assert_eq!(matched, HashMap::from([(target, transition)]));
        assert!(
            accounts
                .pages
                .values()
                .all(|p| p.names.capacity() == 0 && p.ends.capacity() == 0)
        );
        let mut entries: Vec<_> = accounts.entries().collect();
        entries.sort();
        assert_eq!(entries.len(), 5);
        assert_eq!(entries[2], (target, *b"2024-03", true));
        assert_eq!(entries[4], (i64::MAX, *b"2024-05", false));
        Ok(())
    }
}
