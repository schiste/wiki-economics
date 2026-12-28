//! Which editions the checked-in capacity measurements allow to run in production.

use super::{WorkloadProfile, WorkloadProfileName};
use serde::Deserialize;
use std::collections::BTreeMap;

const fn one_source_fetch() -> usize {
    1
}

const fn eligible() -> bool {
    true
}

#[derive(Deserialize)]
pub(super) struct CapacityPolicy {
    wikis: BTreeMap<String, WikiCapacityPolicy>,
    smaller_editions: SmallerEditions,
}

#[derive(Deserialize)]
pub(super) struct WikiCapacityPolicy {
    pub(super) qualified_workload_profiles: Vec<WorkloadProfileName>,
    pub(super) qualified_workload_bucket_counts: Vec<usize>,
    pub(super) maximum_source_workers: usize,
    #[serde(default = "one_source_fetch")]
    pub(super) maximum_source_fetches: usize,
    #[serde(default = "eligible")]
    pub(super) publication_eligible: bool,
}

/// One edition's production measurement, standing for editions with less to process.
#[derive(Deserialize)]
struct SmallerEditions {
    measured_wiki: String,
    measured_compressed_bytes: u64,
    measured_source_count: usize,
}

impl CapacityPolicy {
    /// The edition's own entry, or that of the larger edition measured for it.
    ///
    /// Only listed editions of the other projects can borrow one, and only while
    /// their source is no bigger than what was measured.
    pub(super) fn for_profile(&self, profile: &WorkloadProfile) -> Option<&WikiCapacityPolicy> {
        let own = self.wikis.get(&profile.wiki);
        let measured = &self.smaller_editions;
        let covered = crate::wikimedia_projects::is_listed_edition(&profile.wiki)
            && profile.signals.total_compressed_bytes <= measured.measured_compressed_bytes
            && profile.signals.source_count <= measured.measured_source_count;
        own.or_else(|| self.wikis.get(&measured.measured_wiki).filter(|_| covered))
    }
}
