mod drift;
use anyhow::{Context, Result, ensure};
use drift::stable_version_value_drift_messages;
use polars::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tracing::{info, warn};

use crate::generation_lifecycle::GenerationState as GState;
use crate::{artifact_receipt, licensing, storage};

const RUN_CONTEXT_FILE: &str = ".publication-run.json";
const CANDIDATE_FILE: &str = ".publication-candidate.json";
const READY_INDEX_DIR: &str = "_ready-index";
const PUBLICATION_BACKUP_DIR: &str = "publication-backup";
const PUBLICATION_BACKUP_MANIFEST: &str = "backup.json";
const QUALIFICATION_SOURCE_RECEIPT: &str = "qualification-source.json";
/// How many `migrated_from_retained_candidate` hops a retained candidate may
/// declare. Shared by the lineage validator and by retirement, so the set of
/// candidates retirement protects is exactly the set the validator can read.
const MAX_RETAINED_MIGRATION_DEPTH: u8 = 16;
const QUALIFICATION_SOURCE_GENERATION_MANIFEST: &str =
    "qualification-source-generation-manifest.json";
pub(crate) const READY_INDEX_SCHEMA_VERSION: u8 = 2;
const PUBLICATION_CONTRACT_VERSION: &str =
    "ready-candidate-publication-v3-incremental-receipt-composition";
pub const RECEIPT_FILE: &str = "publication-gate.json";
const RETAINED_LIFECYCLE_MIGRATION_ID: &str = "retained-lifecycle-v3-to-v4-period-months-v1";
const RETAINED_LIFECYCLE_AND_ACTIVITY_MIGRATION_ID: &str =
    "retained-lifecycle-v3-to-v4-period-months-and-activity-tiers-v6-to-v7-null-revert-backfill-v1";
const RETAINED_LIFECYCLE_AND_ACTIVITY_V5_TO_V6_MIGRATION_ID: &str =
    "retained-lifecycle-v3-to-v4-period-months-and-activity-tiers-v5-to-v6-receipt-v1";
const RETAINED_LIFECYCLE_AND_PATROL_MIGRATION_ID: &str =
    "retained-lifecycle-v3-to-v4-period-months-and-patrol-v5-to-v6-coverage-rounding-v1";
const RETAINED_LIFECYCLE_ACTIVITY_AND_PATROL_MIGRATION_ID: &str = "retained-lifecycle-v3-to-v4-period-months-and-activity-tiers-v6-to-v7-null-revert-backfill-and-patrol-v5-to-v6-coverage-rounding-v1";
const RETAINED_LIFECYCLE_ACTIVITY_V5_TO_V6_AND_PATROL_MIGRATION_ID: &str = "retained-lifecycle-v3-to-v4-period-months-and-activity-tiers-v5-to-v6-receipt-and-patrol-v5-to-v6-coverage-rounding-v1";
const RETAINED_FAMILY_COMPOSITION_MIGRATION_ID: &str = "retained-candidate-family-composition-v1";

fn retained_migration_id(activity_tier: bool, patrol: bool) -> &'static str {
    match (activity_tier, patrol) {
        (false, false) => RETAINED_LIFECYCLE_MIGRATION_ID,
        (true, false) => RETAINED_LIFECYCLE_AND_ACTIVITY_MIGRATION_ID,
        (false, true) => RETAINED_LIFECYCLE_AND_PATROL_MIGRATION_ID,
        (true, true) => RETAINED_LIFECYCLE_ACTIVITY_AND_PATROL_MIGRATION_ID,
    }
}

fn supported_retained_migration_id(migration: &str) -> bool {
    migration == RETAINED_LIFECYCLE_MIGRATION_ID
        || migration == RETAINED_LIFECYCLE_AND_ACTIVITY_MIGRATION_ID
        || migration == RETAINED_LIFECYCLE_AND_ACTIVITY_V5_TO_V6_MIGRATION_ID
        || migration == RETAINED_LIFECYCLE_AND_PATROL_MIGRATION_ID
        || migration == RETAINED_LIFECYCLE_ACTIVITY_AND_PATROL_MIGRATION_ID
        || migration == RETAINED_LIFECYCLE_ACTIVITY_V5_TO_V6_AND_PATROL_MIGRATION_ID
        || migration == crate::retained_monthly_migration::MIGRATION_ID
        || migration == RETAINED_FAMILY_COMPOSITION_MIGRATION_ID
}

fn retained_migration_families(migration: &RetainedCandidateMigration) -> Result<BTreeSet<String>> {
    let families = match migration.migration.as_str() {
        RETAINED_LIFECYCLE_MIGRATION_ID => ["lifecycle".to_string()].into_iter().collect(),
        RETAINED_LIFECYCLE_AND_ACTIVITY_MIGRATION_ID
        | RETAINED_LIFECYCLE_AND_ACTIVITY_V5_TO_V6_MIGRATION_ID => {
            ["activity_tiers".to_string(), "lifecycle".to_string()]
                .into_iter()
                .collect()
        }
        RETAINED_LIFECYCLE_AND_PATROL_MIGRATION_ID => {
            ["lifecycle".to_string(), "patrol".to_string()]
                .into_iter()
                .collect()
        }
        RETAINED_LIFECYCLE_ACTIVITY_AND_PATROL_MIGRATION_ID
        | RETAINED_LIFECYCLE_ACTIVITY_V5_TO_V6_AND_PATROL_MIGRATION_ID => [
            "activity_tiers".to_string(),
            "lifecycle".to_string(),
            "patrol".to_string(),
        ]
        .into_iter()
        .collect(),
        crate::retained_monthly_migration::MIGRATION_ID => {
            ["monthly".to_string()].into_iter().collect()
        }
        RETAINED_FAMILY_COMPOSITION_MIGRATION_ID => {
            let allowed = ["activity_tiers", "lifecycle", "monthly", "patrol"];
            ensure!(
                !migration.migrated_families.is_empty()
                    && migration
                        .migrated_families
                        .iter()
                        .all(|family| allowed.contains(&family.as_str())),
                "retained candidate migration family composition is invalid"
            );
            let families = migration
                .migrated_families
                .iter()
                .cloned()
                .collect::<BTreeSet<_>>();
            ensure!(
                families.len() == migration.migrated_families.len()
                    && families.iter().cloned().collect::<Vec<_>>() == migration.migrated_families,
                "retained candidate migration families are not unique and canonical"
            );
            return Ok(families);
        }
        _ => anyhow::bail!("unsupported retained candidate migration"),
    };
    ensure!(
        migration.migrated_families.is_empty(),
        "legacy retained candidate migration unexpectedly contains composed families"
    );
    Ok(families)
}

fn retained_migration_id_for_families(families: &[String]) -> String {
    if families.len() == 1 && families[0] == "monthly" {
        return crate::retained_monthly_migration::MIGRATION_ID.to_string();
    }
    if !families.contains(&"monthly".to_string()) && families.contains(&"lifecycle".to_string()) {
        return retained_migration_id(
            families.contains(&"activity_tiers".to_string()),
            families.contains(&"patrol".to_string()),
        )
        .to_string();
    }
    RETAINED_FAMILY_COMPOSITION_MIGRATION_ID.to_string()
}

const JSON_ARTIFACTS: [&str; 14] = [
    crate::browser_data::INDEX_FILENAME,
    "defaults_business.json",
    "defaults_edit_variation.json",
    "defaults_gdp.json",
    "defaults_inequality.json",
    "defaults_labor.json",
    "defaults_patrol.json",
    "editor_identity_transitions.json",
    "meta_business.json",
    "meta_gdp.json",
    "meta_inequality.json",
    "meta_labor.json",
    "meta_patrol.json",
    "manifest.json",
];

#[cfg(test)]
use crate::metric_registry::FieldKind as Kind;
use crate::metric_registry::{
    METRIC_DEFINITIONS as METRICS, MetricDefinition as MetricSpec, MetricId, PublicationScope,
};

const SUBSTANTIAL_ANONYMOUS_EDITS: u64 = 100;
/// More anonymous edits than one address plausibly makes in a month.
const IMPLAUSIBLE_SINGLE_ADDRESS_EDITS: u64 = 1_000;

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct ArtifactRecord {
    name: String,
    bytes: u64,
    modified_secs: u64,
    modified_nanos: u32,
    license_spdx: String,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    artifact_receipt_sha256: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct RunContext {
    schema_version: u8,
    run_id: String,
    started_at_unix: u64,
    refresh_wikis: BTreeSet<String>,
    requested_snapshot_version: Option<String>,
    #[serde(default)]
    requested_snapshot_versions: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct PreparedArtifact {
    path: String,
    bytes: u64,
    rows: u64,
    sha256: String,
    #[serde(default)]
    receipt_identity: String,
    #[serde(default)]
    receipt_sha256: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct ReadyWikiCandidate {
    schema_version: u8,
    wiki: String,
    snapshot: String,
    run_id: String,
    ready_at_unix: u64,
    generating_commit: Option<String>,
    cutoff_date: String,
    #[serde(default)]
    workload_profile: Option<crate::workload_profile::WorkloadProfile>,
    #[serde(default)]
    editor_identity_coverage: Option<crate::compute::EditorIdentityCoverageReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quality_signals: Option<CandidateQualitySignals>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    promoted_from_qualification: Option<QualificationPromotion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    migrated_from_retained_candidate: Option<RetainedCandidateMigration>,
    artifacts: Vec<PreparedArtifact>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct QualificationPromotion {
    snapshot: String,
    run_id: String,
    receipt_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_generation_manifest_sha256: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct RetainedCandidateMigration {
    schema_version: u8,
    source_run_id: String,
    source_ready_sha256: String,
    migration: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    migrated_families: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct ReadyCandidateReference {
    candidate_relative: String,
    snapshot: String,
    run_id: String,
    core_family_receipt_identities: BTreeMap<String, String>,
    patrol_receipt_identity: String,
    #[serde(default)]
    workload_profile: Option<crate::workload_profile::WorkloadProfile>,
    ready_receipt_sha256: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct ReadyCandidateIndex {
    schema_version: u8,
    wiki: String,
    newest_valid_ready: ReadyCandidateReference,
    #[serde(default)]
    active_published: Option<ReadyCandidateReference>,
    updated_at_unix: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct QualificationReceipt {
    schema_version: u8,
    publication_eligible: bool,
    wiki: String,
    snapshot: String,
    run_id: String,
    qualified_at_unix: u64,
    generating_commit: Option<String>,
    cutoff_date: String,
    workload_profile: crate::workload_profile::WorkloadProfile,
    #[serde(default)]
    editor_identity_coverage: Option<crate::compute::EditorIdentityCoverageReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quality_signals: Option<CandidateQualitySignals>,
    artifacts: Vec<PreparedArtifact>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
struct CandidateQualitySignals {
    editor_period_observations: u64,
    identified_editor_edits: u64,
    excluded_editor_edits: u64,
    patrol_events: u64,
    rights_events: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account_creation_events: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    permanent_account_creation_events: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    temporary_account_creation_events: Option<u64>,
    local_account_block_events: u64,
    indefinitely_blocked_accounts: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct EditorQualitySummary {
    period_observations: u64,
    edits: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum WikiPreparationPlan {
    NoOp {
        ready_path: PathBuf,
    },
    Build {
        same_snapshot_candidate: bool,
        compute_reused: bool,
        patrol_reused: bool,
    },
}

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct SelectionEntry {
    wiki: String,
    snapshot: String,
    candidate_relative: String,
    #[serde(default)]
    previous_candidate_relative: Option<String>,
    previous_snapshot: Option<String>,
    backup_relative: Option<String>,
    #[serde(default)]
    workload_profile: Option<crate::workload_profile::WorkloadProfile>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct PublicationSelection {
    schema_version: u8,
    run_id: String,
    state: String,
    entries: Vec<SelectionEntry>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Eq, PartialEq)]
struct PublicationArtifactBackup {
    schema_version: u8,
    artifacts: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PublicationRecoveryClassification {
    Committed,
    RolledBack,
    NoOp,
    Reconciled,
    NeedsCommit,
    IncorporatedByLaterPublication,
    NeedsResume,
    NeedsRollback,
    Ambiguous,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub(crate) struct PublicationRecoveryEvidence {
    selected_candidates: usize,
    live_candidate_matches: usize,
    superseded_candidate_matches: usize,
    snapshot_pointer_matches: usize,
    candidate_artifacts_valid: bool,
    selected_candidates_recoverable: bool,
    current_gate_valid: bool,
    current_gate_run_id: Option<String>,
    current_gate_covers_selection: bool,
    current_site_matches_gate: bool,
    current_site_receipt_valid: bool,
    backups_recoverable: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub(crate) struct PublicationRecoveryTransaction {
    schema_version: u8,
    run_id: String,
    journal_state: Option<String>,
    classification: PublicationRecoveryClassification,
    reasons: Vec<String>,
    evidence: PublicationRecoveryEvidence,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub(crate) struct PublicationRecoveryReport {
    schema_version: u8,
    generated_at_unix: u64,
    repaired: bool,
    site_rebuild_required: bool,
    transactions: Vec<PublicationRecoveryTransaction>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub(crate) struct PublicationPreflightWiki {
    wiki: String,
    published_snapshot: Option<String>,
    candidate_snapshot: Option<String>,
    candidate_run_id: Option<String>,
    changed_families: Vec<String>,
    reused_families: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub(crate) struct PublicationPreflightReport {
    schema_version: u8,
    generated_at_unix: u64,
    pub(crate) eligible: bool,
    would_change: bool,
    current_publication_run_id: Option<String>,
    generating_commit: Option<String>,
    site_source_commit: Option<String>,
    site_source_fingerprint: String,
    recovery_clean: bool,
    scrub_state: String,
    blockers: Vec<String>,
    /// Wikis excluded from this publication because their candidate is not
    /// publishable yet, with the reason. These are not blockers: publication
    /// proceeds for every other wiki, and a deferred wiki keeps its previously
    /// published generation untouched.
    pub(crate) deferred: Vec<PublicationDeferral>,
    changed: Vec<PublicationChange>,
    reused: Vec<PublicationChange>,
    wikis: Vec<PublicationPreflightWiki>,
}

/// One wiki held back from a publication, and why.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub(crate) struct PublicationDeferral {
    pub(crate) wiki: String,
    pub(crate) reason: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub(crate) struct FingerprintDriftReport {
    pub(crate) schema_version: u8,
    pub(crate) checked_at_unix: u64,
    pub(crate) publication_run_id: String,
    pub(crate) same_snapshot: bool,
    pub(crate) selected_snapshot_versions: BTreeMap<String, String>,
    pub(crate) drift: Vec<String>,
    pub(crate) status: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct CandidateMergeContract {
    parquet_schema: Vec<artifact_receipt::FieldIdentity>,
    algorithm_version: String,
}

#[derive(Clone, Copy)]
struct CandidateGeneration<'a> {
    output_dir: &'a Path,
    wiki: &'a str,
    snapshot: &'a str,
    run_id: &'a str,
}

impl<'a> CandidateGeneration<'a> {
    fn new(output_dir: &'a Path, wiki: &'a str, snapshot: &'a str, run_id: &'a str) -> Self {
        Self {
            output_dir,
            wiki,
            snapshot,
            run_id,
        }
    }

    fn adopt(
        self,
        state: GState,
        reason: &str,
    ) -> Result<crate::generation_lifecycle::GenerationRecord> {
        crate::generation_lifecycle::adopt(
            self.output_dir,
            self.wiki,
            self.snapshot,
            self.run_id,
            state,
            reason,
        )
    }

    fn transition(
        self,
        state: GState,
        reason: &str,
        publication_run_id: Option<&str>,
    ) -> Result<crate::generation_lifecycle::GenerationRecord> {
        crate::generation_lifecycle::transition(
            self.output_dir,
            self.wiki,
            self.snapshot,
            self.run_id,
            state,
            reason,
            publication_run_id,
        )
    }
}

#[derive(Serialize, Deserialize)]
struct Candidate {
    schema_version: u8,
    run_id: String,
    artifacts: Vec<ArtifactRecord>,
}

#[derive(Serialize, Deserialize)]
struct LifecycleRegistry {
    schema_version: u8,
    publication_contract: PublicationContract,
    wikis: BTreeMap<String, LifecycleWiki>,
}

#[derive(Serialize, Deserialize)]
struct PublicationContract {
    datasets: BTreeMap<String, DatasetContract>,
}

#[derive(Serialize, Deserialize)]
struct DatasetContract {
    coverage: Option<String>,
    wikis: Option<BTreeSet<String>>,
    minimum_rows_per_wiki: u64,
    #[serde(default)]
    minimum_rows_by_wiki: BTreeMap<String, u64>,
}

impl DatasetContract {
    fn minimum_rows(&self, wiki: &str) -> u64 {
        self.minimum_rows_by_wiki
            .get(wiki)
            .copied()
            .unwrap_or(self.minimum_rows_per_wiki)
    }
}

#[derive(Serialize, Deserialize)]
struct LifecycleWiki {
    publication: String,
    refresh: String,
    imported_cutoff: Option<String>,
    freshness_sla_days: Option<u64>,
    #[serde(default)]
    retention: Option<crate::retention::RetentionPolicy>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
struct WikiMetricReport {
    rows: u64,
    minimum_date: Option<String>,
    maximum_date: Option<String>,
    conservation_total: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
struct MetricReport {
    rows: u64,
    conservation_total: Option<i64>,
    wikis: BTreeMap<String, WikiMetricReport>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
struct PatrolSourceReport {
    patrol_events: u64,
    rights_events: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account_creation_events: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    permanent_account_creation_events: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    temporary_account_creation_events: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    generation: Option<PatrolGenerationReport>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
struct PatrolGenerationReport {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history_snapshot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    logging_dump_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    coverage_through: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_plan_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_count: Option<u64>,
    remote_url: String,
    content_length: u64,
    etag: Option<String>,
    last_modified: Option<String>,
    downloaded_sha256: String,
    parser_version: String,
    total_log_items: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account_creation_events: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    permanent_account_creation_events: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    temporary_account_creation_events: Option<u64>,
    #[serde(default)]
    local_account_block_events: u64,
    #[serde(default)]
    indefinitely_blocked_accounts: u64,
    #[serde(default)]
    unclassified_block_duration_events: u64,
    #[serde(default)]
    block_history_months: u64,
    #[serde(default)]
    block_history_bytes: u64,
    skipped_events: u64,
    manifest_sha256: String,
}

fn patrol_source_report(data_dir: &Path, wiki: &str, snapshot: &str) -> Result<PatrolSourceReport> {
    let generation = crate::patrol::source_generation_summary(data_dir, wiki, snapshot)?;
    let report = patrol_source_report_with_generation(data_dir, wiki, generation)?;
    validate_patrol_source_report(&report, wiki, snapshot)?;
    Ok(report)
}

fn validate_patrol_source_report(
    report: &PatrolSourceReport,
    wiki: &str,
    snapshot: &str,
) -> Result<()> {
    if let Some(generation) = report.generation.as_ref() {
        ensure!(
            generation.history_snapshot.as_deref() == Some(snapshot)
                && generation.coverage_through.as_deref() == Some(snapshot),
            "scheduled wiki {wiki} patrol history/logging coverage does not match snapshot {snapshot}"
        );
        ensure!(
            generation.logging_dump_date.as_deref().is_some_and(
                |date| date.len() == 8 && date.bytes().all(|byte| byte.is_ascii_digit())
            ),
            "scheduled wiki {wiki} patrol logging coverage has no valid dump date"
        );
    }
    Ok(())
}

/// Logs below this size can truly hold no patrol or no user-rights entry.
const SMALL_LOG_ITEMS: u64 = 100_000;

/// Whether the review counts are believable for the log that was read.
///
/// Stewards change rights for tiny wikis on Meta, so their own log has none.
/// In a larger log, or one of unknown or zero size, a zero means a bad source.
fn has_review_records(patrol: u64, rights: u64, log_items: Option<u64>) -> bool {
    (patrol > 0 && rights > 0)
        || log_items.is_some_and(|items| (1..SMALL_LOG_ITEMS).contains(&items))
}

fn patrol_source_report_with_generation(
    data_dir: &Path,
    wiki: &str,
    generation: Option<crate::patrol::PatrolSourceSummary>,
) -> Result<PatrolSourceReport> {
    if let Some(source) = generation {
        ensure!(
            has_review_records(
                source.patrol_events,
                source.rights_events,
                Some(source.total_log_items)
            ),
            "scheduled wiki {wiki} has empty patrol or rights source data"
        );
        ensure!(
            source.history_snapshot == source.coverage_through,
            "scheduled wiki {wiki} has patrol coverage from another history snapshot"
        );
        return Ok(PatrolSourceReport {
            patrol_events: source.patrol_events,
            rights_events: source.rights_events,
            account_creation_events: source.account_creation_events,
            permanent_account_creation_events: source.permanent_account_creation_events,
            temporary_account_creation_events: source.temporary_account_creation_events,
            generation: Some(PatrolGenerationReport {
                history_snapshot: Some(source.history_snapshot),
                logging_dump_date: Some(source.logging_dump_date),
                coverage_through: Some(source.coverage_through),
                source_plan_sha256: Some(source.source_plan_sha256),
                source_count: Some(source.source_count),
                remote_url: source.remote_url,
                content_length: source.content_length,
                etag: source.etag,
                last_modified: source.last_modified,
                downloaded_sha256: source.downloaded_sha256,
                parser_version: source.parser_version,
                total_log_items: source.total_log_items,
                account_creation_events: source.account_creation_events,
                permanent_account_creation_events: source.permanent_account_creation_events,
                temporary_account_creation_events: source.temporary_account_creation_events,
                local_account_block_events: source.local_account_block_events,
                indefinitely_blocked_accounts: source.indefinitely_blocked_accounts,
                unclassified_block_duration_events: source.unclassified_block_duration_events,
                block_history_months: source.block_history_months,
                block_history_bytes: source.block_history_bytes,
                skipped_events: source.skipped_events,
                manifest_sha256: source.manifest_sha256,
            }),
        });
    }

    let patrol_dir = data_dir.join("patrol").join(wiki);
    let patrol_path = patrol_dir.join("patrol.parquet");
    let rights_path = patrol_dir.join("rights.parquet");
    let patrol_identity = format!("patrol-source/{wiki}/patrol.parquet");
    let rights_identity = format!("patrol-source/{wiki}/rights.parquet");
    let patrol_rows = receipted_rows(&patrol_path, &patrol_identity, "patrol-source-v1")?;
    let rights_rows = receipted_rows(&rights_path, &rights_identity, "patrol-source-v1")?;
    ensure!(
        has_review_records(patrol_rows, rights_rows, None),
        "scheduled wiki {wiki} has empty patrol or rights source data"
    );
    Ok(PatrolSourceReport {
        patrol_events: patrol_rows,
        rights_events: rights_rows,
        account_creation_events: None,
        permanent_account_creation_events: None,
        temporary_account_creation_events: None,
        generation: None,
    })
}

fn candidate_quality_signals(
    editor: EditorQualitySummary,
    coverage: Option<&crate::compute::EditorIdentityCoverageReport>,
    patrol: &PatrolSourceReport,
) -> CandidateQualitySignals {
    let generation = patrol.generation.as_ref();
    CandidateQualitySignals {
        editor_period_observations: editor.period_observations,
        identified_editor_edits: coverage
            .map(|report| report.identified_edits)
            .unwrap_or(editor.edits),
        excluded_editor_edits: coverage.map(|report| report.excluded_edits).unwrap_or(0),
        patrol_events: patrol.patrol_events,
        rights_events: patrol.rights_events,
        account_creation_events: patrol.account_creation_events,
        permanent_account_creation_events: patrol.permanent_account_creation_events,
        temporary_account_creation_events: patrol.temporary_account_creation_events,
        local_account_block_events: generation
            .map(|report| report.local_account_block_events)
            .unwrap_or(0),
        indefinitely_blocked_accounts: generation
            .map(|report| report.indefinitely_blocked_accounts)
            .unwrap_or(0),
    }
}

fn publication_patrol_source_report(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
    snapshot: &str,
    previous_gate: Option<&GateReceipt>,
    current_proof: &WikiPublicationProof,
) -> Result<PatrolSourceReport> {
    let generation = crate::patrol::generation_dir(data_dir, wiki, snapshot)?;
    let legacy = data_dir.join("patrol").join(wiki);
    if generation.is_dir()
        || legacy.join("patrol.parquet").is_file()
        || legacy.join("rights.parquet").is_file()
    {
        return patrol_source_report(data_dir, wiki, snapshot);
    }

    let retention = crate::retention::validate_purged_snapshot(data_dir, wiki, snapshot)
        .with_context(|| format!("patrol source inputs are missing for {wiki}"))?;
    ensure!(
        retention.patrol_source == crate::retention::InputRetention::PurgeAfterReady,
        "retention receipt does not authorize purged patrol inputs for {wiki}"
    );
    ensure!(
        publication_proof_matches_retained_lineage(
            output_dir,
            wiki,
            snapshot,
            current_proof,
            &retention.authorized_ready_sha256,
        )?,
        "retention receipt does not authorize the active ready candidate lineage for {wiki}"
    );
    let previous_gate = previous_gate.with_context(|| {
        format!("purged patrol source for {wiki} has no prior publication gate")
    })?;
    ensure!(
        previous_gate
            .selected_snapshot_versions
            .get(wiki)
            .map(String::as_str)
            == Some(snapshot),
        "prior patrol source report belongs to another snapshot for {wiki}"
    );
    let previous_proof = previous_gate
        .wiki_proofs
        .get(wiki)
        .with_context(|| format!("prior publication gate has no wiki proof for {wiki}"))?;
    ensure!(
        publication_proof_matches_retained_lineage(
            output_dir,
            wiki,
            snapshot,
            previous_proof,
            &retention.authorized_ready_sha256,
        )?,
        "prior patrol source report is not tied to the retention-authorized ready candidate for {wiki}"
    );
    let report = previous_gate
        .patrol_sources
        .get(wiki)
        .cloned()
        .with_context(|| {
            format!("prior publication gate has no patrol source report for {wiki}")
        })?;
    let log_items = report
        .generation
        .as_ref()
        .map(|generation| generation.total_log_items);
    ensure!(
        has_review_records(report.patrol_events, report.rights_events, log_items),
        "prior publication gate has empty patrol or rights source data for {wiki}"
    );
    Ok(report)
}

fn publication_proof_matches_retained_lineage(
    output_dir: &Path,
    wiki: &str,
    snapshot: &str,
    proof: &WikiPublicationProof,
    authorized_ready_sha256: &str,
) -> Result<bool> {
    if proof.snapshot != snapshot {
        return Ok(false);
    }
    if proof.candidate_run_id == "legacy-import" {
        return Ok(proof.candidate_relative == wiki
            && proof.ready_receipt_sha256 == authorized_ready_sha256);
    }

    let candidate_dir = wiki_candidate_dir(output_dir, wiki, snapshot, &proof.candidate_run_id)?;
    let expected_relative = candidate_dir
        .strip_prefix(output_dir)
        .context("ready candidate is outside the output directory")?
        .to_string_lossy();
    if proof.candidate_relative != expected_relative {
        return Ok(false);
    }
    let ready_path = candidate_dir.join("ready.json");
    let ready: ReadyWikiCandidate = read_json(&ready_path)?;
    if ready.wiki != wiki || ready.snapshot != snapshot || ready.run_id != proof.candidate_run_id {
        return Ok(false);
    }
    let (_, observed_ready_sha256) = storage::sha256_file(&ready_path)?;
    if observed_ready_sha256 != proof.ready_receipt_sha256 {
        return Ok(false);
    }
    let expected_source_sha256 = ready
        .migrated_from_retained_candidate
        .as_ref()
        .map(|migration| migration.source_ready_sha256.as_str());
    if proof.retention_source_ready_sha256.as_deref() != expected_source_sha256 {
        return Ok(false);
    }

    retained_ready_lineage_matches(&candidate_dir, &ready, authorized_ready_sha256, 0)
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
struct BrowserDataReport {
    generation: String,
    partitions: usize,
    rows: u64,
    bytes: u64,
    largest_partition_bytes: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
struct FamilyPublicationProof {
    receipt_identity: String,
    algorithm_version: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
struct WikiPublicationProof {
    snapshot: String,
    candidate_run_id: String,
    candidate_relative: String,
    ready_receipt_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retention_source_ready_sha256: Option<String>,
    families: BTreeMap<String, FamilyPublicationProof>,
    artifacts: BTreeMap<String, PreparedArtifact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quality_signals: Option<CandidateQualitySignals>,
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
struct PublicationChange {
    wiki: String,
    family: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
struct PublicationChangePlan {
    schema_version: u8,
    run_id: String,
    changed: Vec<PublicationChange>,
    reused: Vec<PublicationChange>,
}

#[derive(Clone, Serialize, Deserialize)]
struct GateReceipt {
    schema_version: u8,
    run_id: String,
    validated_at_unix: u64,
    license: licensing::LicensePolicy,
    attribution: String,
    independence_notice: String,
    source_datasets: Vec<licensing::SourceDataset>,
    trademark: licensing::TrademarkPolicy,
    privacy: licensing::PrivacyPolicy,
    toolforge_open_licensing: licensing::ToolforgePolicy,
    provenance: PublicationProvenance,
    selected_snapshot_versions: BTreeMap<String, String>,
    cutoff_dates: BTreeMap<String, String>,
    metrics: BTreeMap<String, MetricReport>,
    patrol_sources: BTreeMap<String, PatrolSourceReport>,
    browser_data: BrowserDataReport,
    artifacts: Vec<ArtifactRecord>,
    #[serde(default)]
    publication_noop_digest: String,
    #[serde(default)]
    wiki_proofs: BTreeMap<String, WikiPublicationProof>,
    #[serde(default)]
    change_plan: Option<PublicationChangePlan>,
}

#[derive(Clone, Serialize, Deserialize)]
struct PublicationProvenance {
    run_id: String,
    generating_commit: Option<String>,
    generated_at_unix: u64,
    selected_snapshot_versions: BTreeMap<String, String>,
    #[serde(default)]
    workload_profiles: BTreeMap<String, crate::workload_profile::WorkloadProfile>,
    #[serde(default)]
    determinism_contract: Option<crate::determinism::DeterminismContract>,
}

struct FileSummary {
    wiki_min: String,
    wiki_max: String,
    minimum_date: Option<String>,
    maximum_date: Option<String>,
    conservation_total: Option<i64>,
}

fn now_unix() -> Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())
}

fn atomic_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let parent = path
        .parent()
        .context("publication JSON path has no parent")?;
    fs::create_dir_all(parent)?;
    let file_name = path
        .file_name()
        .context("publication JSON path has no filename")?;
    let temp = parent.join(format!(
        ".{}.{}.tmp",
        file_name.to_string_lossy(),
        std::process::id()
    ));
    let result = (|| -> Result<()> {
        let mut file = File::create(&temp)?;
        serde_json::to_writer_pretty(&mut file, value)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        fs::rename(&temp, path)?;
        File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<T> {
    serde_json::from_slice(
        &fs::read(path).with_context(|| format!("failed to read {}", path.display()))?,
    )
    .with_context(|| format!("failed to parse {}", path.display()))
}

fn artifact_record(path: &Path) -> Result<ArtifactRecord> {
    let name = path
        .file_name()
        .context("artifact path has no filename")?
        .to_string_lossy()
        .into_owned();
    artifact_record_named(path, name)
}

fn artifact_record_named(path: &Path, name: impl Into<String>) -> Result<ArtifactRecord> {
    let name = name.into();
    let relative = Path::new(&name);
    ensure!(
        !relative.is_absolute()
            && relative
                .components()
                .all(|component| matches!(component, Component::Normal(_))),
        "unsafe publication artifact identity {name:?}"
    );
    let metadata = fs::metadata(path)
        .with_context(|| format!("missing publication artifact {}", path.display()))?;
    ensure!(
        metadata.is_file(),
        "publication artifact is not a file: {}",
        path.display()
    );
    let modified = metadata.modified()?.duration_since(UNIX_EPOCH)?;
    let (sha256, artifact_receipt_sha256) = if path
        .extension()
        .is_some_and(|extension| extension == "parquet")
    {
        let sidecar = artifact_receipt::sidecar_path(path)?;
        let document = if sidecar.is_file() {
            let document = artifact_receipt::read(path)?;
            artifact_receipt::verify(
                path,
                &document.receipt.identity,
                Some(&document.receipt_sha256),
                artifact_receipt::VerificationMode::Fast,
            )?
        } else {
            artifact_receipt::scan_and_write(
                path,
                &name,
                "legacy-publication-migration-v1",
                "legacy-unreceipted-input",
            )?
        };
        (
            document.receipt.artifact_sha256,
            Some(document.receipt_sha256),
        )
    } else {
        let (_, sha256) = storage::sha256_file(path)?;
        (sha256, None)
    };
    Ok(ArtifactRecord {
        name,
        bytes: metadata.len(),
        modified_secs: modified.as_secs(),
        modified_nanos: modified.subsec_nanos(),
        license_spdx: licensing::ARTIFACT_LICENSE_SPDX.to_string(),
        sha256,
        artifact_receipt_sha256,
    })
}

pub fn begin_run(
    output_dir: &Path,
    run_id: Option<&str>,
    refresh_wikis: &[String],
    requested_snapshot_version: Option<&str>,
) -> Result<()> {
    let Some(run_id) = run_id else {
        return Ok(());
    };
    ensure!(
        !run_id.trim().is_empty(),
        "publication run ID cannot be empty"
    );
    let context = RunContext {
        schema_version: 1,
        run_id: run_id.to_string(),
        started_at_unix: now_unix()?,
        refresh_wikis: refresh_wikis.iter().cloned().collect(),
        requested_snapshot_version: requested_snapshot_version.map(str::to_string),
        requested_snapshot_versions: requested_snapshot_version
            .map(|snapshot| {
                refresh_wikis
                    .iter()
                    .map(|wiki| (wiki.clone(), snapshot.to_string()))
                    .collect()
            })
            .unwrap_or_default(),
    };
    atomic_json(&output_dir.join(RUN_CONTEXT_FILE), &context)
}

fn begin_selected_run(
    output_dir: &Path,
    run_id: &str,
    selected_snapshots: &BTreeMap<String, String>,
) -> Result<()> {
    ensure!(
        !run_id.trim().is_empty(),
        "publication run ID cannot be empty"
    );
    let context = RunContext {
        schema_version: 2,
        run_id: run_id.to_string(),
        started_at_unix: now_unix()?,
        refresh_wikis: selected_snapshots.keys().cloned().collect(),
        requested_snapshot_version: None,
        requested_snapshot_versions: selected_snapshots.clone(),
    };
    atomic_json(&output_dir.join(RUN_CONTEXT_FILE), &context)
}

pub fn record_candidate(output_dir: &Path, run_id: Option<&str>, names: &[String]) -> Result<()> {
    let Some(run_id) = run_id else {
        return Ok(());
    };
    let context: RunContext = read_json(&output_dir.join(RUN_CONTEXT_FILE))?;
    ensure!(
        context.run_id == run_id,
        "publication run context does not match run ID {run_id}"
    );
    let unique: BTreeSet<_> = names.iter().cloned().collect();
    ensure!(
        unique.len() == names.len(),
        "publication candidate contains duplicate artifacts"
    );
    let artifacts = unique
        .iter()
        .map(|name| artifact_record_named(&output_dir.join(name), name.clone()))
        .collect::<Result<Vec<_>>>()?;
    atomic_json(
        &output_dir.join(CANDIDATE_FILE),
        &Candidate {
            schema_version: 3,
            run_id: run_id.to_string(),
            artifacts,
        },
    )
}

fn valid_component(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

pub(crate) fn wiki_candidate_dir(
    output_dir: &Path,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
) -> Result<PathBuf> {
    ensure!(valid_component(wiki), "unsafe candidate wiki identifier");
    storage::validate_snapshot_version(snapshot)?;
    ensure!(valid_component(run_id), "unsafe candidate run identifier");
    Ok(output_dir
        .join("_candidates")
        .join(wiki)
        .join(snapshot)
        .join(run_id))
}

pub(crate) fn wiki_qualification_dir(
    output_dir: &Path,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
) -> Result<PathBuf> {
    ensure!(
        valid_component(wiki),
        "unsafe qualification wiki identifier"
    );
    storage::validate_snapshot_version(snapshot)?;
    ensure!(
        valid_component(run_id),
        "unsafe qualification run identifier"
    );
    Ok(output_dir
        .join("_qualifications")
        .join(wiki)
        .join(snapshot)
        .join(run_id))
}

fn prepared_artifact(candidate_dir: &Path, path: &Path) -> Result<PreparedArtifact> {
    let relative = path
        .strip_prefix(candidate_dir)
        .context("candidate artifact is outside candidate directory")?
        .to_string_lossy()
        .into_owned();
    let document = if artifact_receipt::sidecar_path(path)?.is_file() {
        let document = artifact_receipt::read(path)?;
        artifact_receipt::verify(
            path,
            &document.receipt.identity,
            Some(&document.receipt_sha256),
            artifact_receipt::VerificationMode::Fast,
        )?
    } else {
        artifact_receipt::scan_and_write(
            path,
            &relative,
            "legacy-ready-migration-v1",
            "legacy-unreceipted-input",
        )?
    };
    let receipt = document.receipt;
    Ok(PreparedArtifact {
        path: relative,
        bytes: receipt.bytes,
        rows: receipt.rows,
        sha256: receipt.artifact_sha256,
        receipt_identity: receipt.identity,
        receipt_sha256: document.receipt_sha256,
    })
}

fn authoritative_ready_candidate(
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<ReadyWikiCandidate> {
    let mut authoritative = ready.clone();
    let mut artifacts = Vec::with_capacity(ready.artifacts.len());
    for artifact in &ready.artifacts {
        if artifact.receipt_identity.is_empty() || artifact.receipt_sha256.len() != 64 {
            let path = candidate_dir.join(&artifact.path);
            let upgraded = prepared_artifact(candidate_dir, &path)?;
            ensure!(
                upgraded.path == artifact.path
                    && upgraded.bytes == artifact.bytes
                    && upgraded.rows == artifact.rows
                    && upgraded.sha256 == artifact.sha256,
                "legacy ready artifact changed while authenticating receipts"
            );
            artifacts.push(upgraded);
        } else {
            validate_prepared_artifact(candidate_dir, artifact)?;
            artifacts.push(artifact.clone());
        }
    }
    ensure!(
        artifacts.iter().all(|artifact| {
            !artifact.receipt_identity.is_empty() && artifact.receipt_sha256.len() == 64
        }),
        "ready artifact has no authoritative receipt identity"
    );
    authoritative.artifacts = artifacts;
    Ok(authoritative)
}

fn validate_prepared_artifact(candidate_dir: &Path, artifact: &PreparedArtifact) -> Result<()> {
    let relative = Path::new(&artifact.path);
    ensure!(
        !relative.is_absolute()
            && relative
                .components()
                .all(|component| matches!(component, std::path::Component::Normal(_))),
        "candidate artifact has an unsafe path"
    );
    let path = candidate_dir.join(relative);
    if artifact.receipt_sha256.is_empty() {
        let (bytes, sha256) = storage::sha256_file(&path)?;
        let mut reader = ParquetReader::new(File::open(&path)?);
        let rows = u64::try_from(reader.num_rows()?)?;
        ensure!(
            bytes == artifact.bytes && sha256 == artifact.sha256 && rows == artifact.rows,
            "legacy prepared candidate artifact identity changed"
        );
        return Ok(());
    }
    let document = artifact_receipt::verify(
        &path,
        &artifact.receipt_identity,
        Some(&artifact.receipt_sha256),
        artifact_receipt::VerificationMode::Fast,
    )?;
    ensure!(
        document.receipt.bytes == artifact.bytes
            && document.receipt.artifact_sha256 == artifact.sha256
            && document.receipt.rows == artifact.rows,
        "prepared candidate artifact identity changed"
    );
    Ok(())
}

fn receipted_summary(path: &Path, identity: &str, spec: &MetricSpec) -> Result<(u64, FileSummary)> {
    receipted_summary_with_mode(
        path,
        identity,
        spec,
        artifact_receipt::VerificationMode::Fast,
    )
}

fn receipted_summary_with_mode(
    path: &Path,
    identity: &str,
    spec: &MetricSpec,
    mode: artifact_receipt::VerificationMode,
) -> Result<(u64, FileSummary)> {
    let document = if artifact_receipt::sidecar_path(path)?.is_file() {
        let document = artifact_receipt::read(path)?;
        artifact_receipt::verify(
            path,
            &document.receipt.identity,
            Some(&document.receipt_sha256),
            mode,
        )?
    } else {
        artifact_receipt::scan_and_write(
            path,
            identity,
            "legacy-semantic-migration-v1",
            "legacy-unreceipted-input",
        )?
    };
    let receipt = document.receipt;
    ensure!(
        receipt.parquet_schema.len() == spec.schema.len(),
        "{} has {} receipt columns; expected {}",
        path.display(),
        receipt.parquet_schema.len(),
        spec.schema.len()
    );
    for ((expected_name, expected_kind), observed) in
        spec.schema.iter().zip(&receipt.parquet_schema)
    {
        let expected_type = expected_kind.parquet_name();
        ensure!(
            observed.name == *expected_name && observed.data_type == expected_type,
            "{} receipt schema disagrees at {}",
            path.display(),
            expected_name
        );
    }
    let conservation_total = spec
        .conservation_column
        .map(|column| {
            receipt
                .conservation_totals
                .get(column)
                .copied()
                .with_context(|| format!("receipt is missing {column} conservation total"))
                .and_then(|value| i64::try_from(value).context("conservation total exceeds i64"))
        })
        .transpose()?;
    Ok((
        receipt.rows,
        FileSummary {
            wiki_min: receipt.minimum_wiki,
            wiki_max: receipt.maximum_wiki,
            minimum_date: receipt.minimum_date,
            maximum_date: receipt.maximum_date,
            conservation_total,
        },
    ))
}

fn receipted_rows(path: &Path, identity: &str, algorithm_version: &str) -> Result<u64> {
    let document = if artifact_receipt::sidecar_path(path)?.is_file() {
        artifact_receipt::read(path)?
    } else {
        artifact_receipt::scan_and_write_with_spec(
            path,
            identity,
            algorithm_version,
            "legacy-unreceipted-input",
            artifact_receipt::SemanticSpec {
                date_column: None,
                conservation_columns: Vec::new(),
                ordering_contract: "source-row-order/v1".to_string(),
                page_week_consistency: false,
                metric: None,
                enforce_invariants: false,
            },
        )?
    };
    Ok(artifact_receipt::verify(
        path,
        &document.receipt.identity,
        Some(&document.receipt_sha256),
        artifact_receipt::VerificationMode::Fast,
    )?
    .receipt
    .rows)
}

pub(crate) fn mark_wiki_candidate_ready(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
) -> Result<PathBuf> {
    let candidate_dir = wiki_candidate_dir(output_dir, wiki, snapshot, run_id)?;
    let generation = CandidateGeneration::new(output_dir, wiki, snapshot, run_id);
    let reason = "recovered candidate preparation";
    let generation_state = generation.adopt(GState::Building, reason)?;
    storage::ensure_generation_manifest(data_dir, wiki, snapshot)?;
    let registry = load_lifecycle(lifecycle_path)?;
    let lifecycle = registry
        .wikis
        .get(wiki)
        .with_context(|| format!("candidate wiki {wiki} is not registered"))?;
    ensure!(
        lifecycle.publication == "published"
            && matches!(lifecycle.refresh.as_str(), "scheduled" | "manual"),
        "candidate wiki {wiki} is not managed for publication"
    );
    let mut artifacts = Vec::new();
    let mut cutoff_date = None;
    let mut editor_summary = None;
    let editor_identity_coverage =
        crate::compute::read_editor_identity_coverage(&candidate_dir, wiki)?;
    ensure!(
        editor_identity_coverage
            .as_ref()
            .is_none_or(|coverage| coverage.snapshot.as_deref() == Some(snapshot)),
        "candidate editor identity coverage belongs to another snapshot"
    );
    for spec in &METRICS {
        let contract = registry
            .publication_contract
            .datasets
            .get(spec.name)
            .context("missing candidate dataset contract")?;
        if !expected_wikis(&registry, contract)?.contains(wiki) {
            continue;
        }
        let path = candidate_dir
            .join(wiki)
            .join(format!("{}.parquet", spec.name));
        let identity = format!("{wiki}/{}.parquet", spec.name);
        let (rows, summary) = receipted_summary(&path, &identity, spec)?;
        if spec.name == "gdp_user_type_share" {
            editor_summary = Some(validate_editor_identity_semantics(
                &path,
                editor_identity_coverage.as_ref(),
            )?);
        }
        let minimum_rows = contract.minimum_rows(wiki);
        ensure!(
            rows >= minimum_rows,
            "{} candidate has {rows} rows for {wiki}; minimum is {minimum_rows}",
            spec.name
        );
        ensure!(
            summary.wiki_min == wiki && summary.wiki_max == wiki,
            "candidate metric contains rows for another wiki"
        );
        let date_result = validate_metric_date_range(
            spec,
            summary.minimum_date.as_deref(),
            summary.maximum_date.as_deref(),
        );
        date_result?;
        if spec.name == "gdp" {
            let cutoff = summary
                .maximum_date
                .clone()
                .context("candidate GDP maximum date is missing")?;
            validate_snapshot_cutoff(wiki, snapshot, &cutoff)?;
            cutoff_date = Some(cutoff);
        }
        artifacts.push(prepared_artifact(&candidate_dir, &path)?);
    }
    let patrol_source = patrol_source_report(data_dir, wiki, snapshot)?;
    artifacts.sort_by(|left, right| left.path.cmp(&right.path));
    let workload_profile = crate::workload_profile::load(data_dir, wiki, snapshot)?;
    ensure!(
        workload_profile.is_some() || !crate::workload_profile::require_qualified()?,
        "qualified production candidate has no persisted workload profile"
    );
    let quality_signals = candidate_quality_signals(
        editor_summary.context("candidate editor observations are missing")?,
        editor_identity_coverage.as_ref(),
        &patrol_source,
    );
    let ready = ReadyWikiCandidate {
        schema_version: 2,
        wiki: wiki.to_string(),
        snapshot: snapshot.to_string(),
        run_id: run_id.to_string(),
        ready_at_unix: now_unix()?,
        generating_commit: licensing::generating_commit(),
        cutoff_date: cutoff_date.context("candidate GDP cutoff is missing")?,
        workload_profile,
        editor_identity_coverage,
        quality_signals: Some(quality_signals),
        promoted_from_qualification: None,
        migrated_from_retained_candidate: None,
        artifacts,
    };
    let generation_state =
        if generation_state.state == crate::generation_lifecycle::GenerationState::Building {
            let reason = "candidate artifacts passed semantic validation";
            generation.transition(GState::Validated, reason, None)?
        } else {
            generation_state
        };
    ensure!(
        matches!(
            generation_state.state,
            crate::generation_lifecycle::GenerationState::Validated
                | crate::generation_lifecycle::GenerationState::Ready
        ),
        "candidate cannot be marked ready from {:?}",
        generation_state.state
    );
    let ready_path = candidate_dir.join("ready.json");
    atomic_json(&ready_path, &ready)?;
    if generation_state.state == crate::generation_lifecycle::GenerationState::Validated {
        let reason = "ready receipt was durably published";
        generation.transition(GState::Ready, reason, None)?;
    }
    write_ready_index(
        data_dir,
        output_dir,
        wiki,
        &(ready.clone(), candidate_dir.clone()),
    )?;
    info!(wiki, snapshot, run_id, path = %ready_path.display(), "wiki candidate is ready");
    Ok(ready_path)
}

/// Create a new immutable ready generation by applying a supported
/// receipt-backed migration to a retention-authorized candidate. No source
/// snapshot files are recreated or modified; all copied outputs remain tied
/// to the retained candidate and its receipts.
pub(crate) fn migrate_retained_candidate(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
) -> Result<PathBuf> {
    ensure!(valid_component(wiki), "unsafe retained candidate wiki");
    ensure!(valid_component(run_id), "unsafe retained candidate run ID");
    storage::validate_snapshot_version(snapshot)?;
    ensure!(
        storage::current_snapshot_version(data_dir, wiki)?.as_deref() == Some(snapshot),
        "retained candidate migration requires the selected snapshot {snapshot}"
    );
    ensure!(
        !storage::generation_manifest_path(data_dir, wiki, snapshot)?.is_file(),
        "retained candidate migration is only allowed after source-generation retention"
    );
    let registry = load_lifecycle(lifecycle_path)?;
    let lifecycle = registry
        .wikis
        .get(wiki)
        .with_context(|| format!("candidate wiki {wiki} is not registered"))?;
    ensure!(
        lifecycle.publication == "published"
            && matches!(lifecycle.refresh.as_str(), "scheduled" | "manual"),
        "retained candidate migration requires a managed published wiki"
    );
    let retention = crate::retention::validate_purged_snapshot(data_dir, wiki, snapshot)?;
    ensure!(
        retention.state == crate::retention::RetentionState::Applied
            && retention.history_input == crate::retention::InputRetention::PurgeAfterReady,
        "retained candidate migration requires applied history-input retention"
    );

    let target_candidate = wiki_candidate_dir(output_dir, wiki, snapshot, run_id)?;
    let target_ready_path = target_candidate.join("ready.json");
    if target_ready_path.is_file() {
        let ready: ReadyWikiCandidate = read_json(&target_ready_path)?;
        ensure!(
            ready.wiki == wiki
                && ready.snapshot == snapshot
                && ready.run_id == run_id
                && ready
                    .migrated_from_retained_candidate
                    .as_ref()
                    .is_some_and(|migration| {
                        migration.schema_version == 1
                            && migration.source_ready_sha256.len() == 64
                            && supported_retained_migration_id(&migration.migration)
                    }),
            "existing retained migration candidate has a different identity"
        );
        validate_retained_migration_payload(&target_candidate, &ready)?;
        validate_ready_candidate(data_dir, &target_candidate, &ready)?;
        reconcile_ready_generation_state(output_dir, &ready)?;
        #[rustfmt::skip]
        write_ready_index(data_dir, output_dir, wiki, &(ready, target_candidate.clone()))?;
        return Ok(target_ready_path);
    }

    let (source_ready, source_candidate) =
        indexed_latest_ready_candidate(data_dir, output_dir, wiki)?
            .context("retained candidate migration has no indexed ready source")?;
    ensure!(
        source_ready.snapshot == snapshot && source_ready.run_id != run_id,
        "retained migration source does not match the selected snapshot"
    );
    let source_ready_path = source_candidate.join("ready.json");
    let (_, source_ready_sha256) = storage::sha256_file(&source_ready_path)?;
    #[rustfmt::skip]
    let source_lineage_matches = retained_ready_lineage_matches(&source_candidate, &source_ready, &retention.authorized_ready_sha256, 0)?;
    ensure!(
        source_lineage_matches,
        "retention receipt does not authorize the indexed retained candidate lineage"
    );
    validate_ready_candidate(data_dir, &source_candidate, &source_ready)?;
    ensure!(
        source_ready.workload_profile.is_some(),
        "retained candidate migration requires a qualified workload profile"
    );
    let generation = CandidateGeneration::new(output_dir, wiki, snapshot, run_id);
    if target_candidate.exists() {
        ensure!(
            !target_ready_path.exists(),
            "retained migration target already has an unreadable ready receipt"
        );
        let state = crate::generation_lifecycle::load(output_dir, wiki, snapshot, run_id)?
            .context("partial retained migration target has no generation state")?;
        ensure!(
            state.state == GState::Building,
            "partial retained migration target is in {:?} state",
            state.state
        );
    } else {
        ensure!(
            crate::generation_lifecycle::load(output_dir, wiki, snapshot, run_id)?.is_none(),
            "retained migration target already has generation state"
        );
        #[rustfmt::skip]
        generation.adopt(GState::Building, "receipt-backed retained candidate migration started")?;
    }
    fs::create_dir_all(&target_candidate)?;

    let mut files = Vec::new();
    for artifact in &source_ready.artifacts {
        let path = source_candidate.join(&artifact.path);
        files.push(path.clone());
        files.push(artifact_receipt::sidecar_path(&path)?);
    }
    files.push(crate::compute::editor_identity_report_path(
        &source_candidate,
        wiki,
    ));
    for family in crate::metric_registry::MetricFamily::CORE {
        files.push(crate::compute::family_stage_receipt(
            &source_candidate,
            wiki,
            family,
        ));
    }
    let source_patrol_output = source_candidate.join(wiki).join("patrol.parquet");
    files.push(source_patrol_output.clone());
    files.push(artifact_receipt::sidecar_path(&source_patrol_output)?);
    files.push(
        source_candidate
            .join("_stages")
            .join("patrol_compute")
            .join(format!("{wiki}.json")),
    );
    files.sort();
    files.dedup();
    #[rustfmt::skip]
    let monthly_receipt_migrated = crate::retained_monthly_migration::migration_required(wiki, snapshot, &source_ready.run_id, &source_candidate)?;
    #[rustfmt::skip]
    let activity_tier_receipt_migrated = crate::retained_activity_migration::activity_tier_migration_required(wiki, snapshot, &source_candidate)?;
    #[rustfmt::skip]
    let lifecycle_receipt_migrated = crate::retained_activity_migration::lifecycle_migration_required(wiki, snapshot, &source_candidate)?;
    #[rustfmt::skip]
    let patrol_receipt_migration_required = crate::retained_patrol_migration::migration_required(wiki, snapshot, &source_ready.run_id, &source_candidate)?;
    #[rustfmt::skip]
    let monthly_only_migration = monthly_receipt_migrated && crate::compute::retained_candidate_non_monthly_families_current(wiki, snapshot, &source_candidate, source_ready.workload_profile.as_ref())? && !activity_tier_receipt_migrated && !patrol_receipt_migration_required;
    let staged_migration_source = if !monthly_only_migration
        && (monthly_receipt_migrated || activity_tier_receipt_migrated)
    {
        let staging_path = target_candidate
            .parent()
            .context("retained migration target has no snapshot directory")?
            .join(format!(".{run_id}.retained-source.{}", std::process::id()));
        let staged =
            crate::retained_activity_migration::TemporaryCandidateDirectory::create(staging_path)?;
        copy_candidate_files(&source_candidate, staged.path(), &files)?;
        if monthly_receipt_migrated {
            #[rustfmt::skip]
            crate::retained_monthly_migration::migrate_candidate(wiki, snapshot, &source_ready.run_id, &source_candidate, staged.path())?;
        }
        #[rustfmt::skip]
        let _ = activity_tier_receipt_migrated.then(|| crate::retained_activity_migration::stage_activity_tier_receipts(wiki, snapshot, &source_ready.run_id, &source_candidate, staged.path())).transpose()?;
        Some(staged)
    } else {
        None
    };
    let migration_source_candidate = staged_migration_source
        .as_ref()
        .map(|staged| staged.path())
        .unwrap_or(&source_candidate);
    let migration_source_files = files
        .iter()
        .map(|path| {
            let relative = path
                .strip_prefix(&source_candidate)
                .context("retained migration input escaped its source candidate")?;
            Ok(migration_source_candidate.join(relative))
        })
        .collect::<Result<Vec<_>>>()?;
    #[rustfmt::skip]
    copy_candidate_files(migration_source_candidate, &target_candidate, &migration_source_files)?;

    if monthly_only_migration {
        #[rustfmt::skip]
        crate::retained_monthly_migration::migrate_candidate(wiki, snapshot, &source_ready.run_id, &source_candidate, &target_candidate)?;
    } else {
        #[rustfmt::skip]
        let _ = lifecycle_receipt_migrated.then(|| crate::compute::migrate_retained_candidate_families(wiki, snapshot, &source_ready.run_id, data_dir, migration_source_candidate, &target_candidate)).transpose()?;
        #[rustfmt::skip]
        let _ = (lifecycle_receipt_migrated && activity_tier_receipt_migrated).then(|| crate::retained_activity_migration::rebind_lifecycle_receipts(wiki, snapshot, &source_ready.run_id, &source_candidate, &target_candidate)).transpose()?;
    }
    #[rustfmt::skip]
    let patrol_receipt_migrated = crate::retained_patrol_migration::migrate_if_required(wiki, snapshot, &source_ready.run_id, &source_candidate, &target_candidate)?;
    ensure!(
        patrol_receipt_migrated == patrol_receipt_migration_required,
        "retained candidate {wiki} patrol migration state changed during staging"
    );
    #[rustfmt::skip]
    let current_core_receipts = crate::compute::retained_candidate_receipts_current_without_inputs(wiki, snapshot, &target_candidate, source_ready.workload_profile.as_ref())?;
    ensure!(
        current_core_receipts,
        "retained candidate {wiki} does not have a complete current core receipt set"
    );
    let patrol_output = crate::fingerprint::TrackedPath::new(
        format!("output/{wiki}/patrol.parquet"),
        target_candidate.join(wiki).join("patrol.parquet"),
    );
    let patrol_receipt = target_candidate
        .join("_stages")
        .join("patrol_compute")
        .join(format!("{wiki}.json"));
    let patrol_receipt_check = crate::fingerprint::retained_outputs_reusable(
        &patrol_receipt,
        crate::fingerprint::StageSpec {
            stage: "patrol_compute",
            scope: wiki,
            selected_snapshot: Some(snapshot),
            algorithm_version: crate::patrol::algorithm_version(),
        },
        &[patrol_output],
    );
    let patrol_receipt_current = patrol_receipt_check?;
    ensure!(
        patrol_receipt_current,
        "retained candidate {wiki} patrol receipt is outdated or invalid"
    );

    let mut ready = source_ready.clone();
    ready.run_id = run_id.to_string();
    ready.ready_at_unix = now_unix()?;
    ready.generating_commit = licensing::generating_commit();
    ready.promoted_from_qualification = None;
    let mut migrated_families = Vec::new();
    if activity_tier_receipt_migrated {
        migrated_families.push("activity_tiers".to_string());
    }
    if lifecycle_receipt_migrated {
        migrated_families.push("lifecycle".to_string());
    }
    if monthly_receipt_migrated {
        migrated_families.push("monthly".to_string());
    }
    if patrol_receipt_migrated {
        migrated_families.push("patrol".to_string());
    }
    migrated_families.sort();
    ensure!(
        !migrated_families.is_empty(),
        "retained candidate migration did not update any family"
    );
    let migration_id = retained_migration_id_for_families(&migrated_families);
    let composed_families = if migration_id == RETAINED_FAMILY_COMPOSITION_MIGRATION_ID {
        migrated_families
    } else {
        Vec::new()
    };
    ready.migrated_from_retained_candidate = Some(RetainedCandidateMigration {
        schema_version: 1,
        source_run_id: source_ready.run_id.clone(),
        source_ready_sha256: source_ready_sha256.clone(),
        migration: migration_id,
        migrated_families: composed_families,
    });
    if monthly_receipt_migrated {
        ready.editor_identity_coverage =
            crate::compute::read_editor_identity_coverage(&target_candidate, wiki)?;
    }
    ready.artifacts = source_ready
        .artifacts
        .iter()
        .map(|artifact| {
            prepared_artifact(&target_candidate, &target_candidate.join(&artifact.path))
        })
        .collect::<Result<Vec<_>>>()?;
    validate_retained_migration_payload(&target_candidate, &ready)?;
    atomic_json(&target_ready_path, &ready)?;
    File::open(&target_candidate)?.sync_all()?;

    validate_ready_candidate(data_dir, &target_candidate, &ready)?;
    #[rustfmt::skip]
    let state = generation.transition(GState::Validated, "retained candidate migration passed ready validation", None)?;
    ensure!(
        state.state == GState::Validated,
        "retained migration generation did not reach validated state"
    );
    #[rustfmt::skip]
    generation.transition(GState::Ready, "migrated ready receipt was durably published", None)?;
    #[rustfmt::skip]
    write_ready_index(data_dir, output_dir, wiki, &(ready, target_candidate.clone()))?;
    info!(
        wiki,
        snapshot, run_id, "retained candidate migrated to current schema"
    );
    Ok(target_ready_path)
}

fn validate_retained_migration_payload(
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<()> {
    ensure!(
        ready.schema_version == 2
            && candidate_dir.ends_with(
                Path::new(&ready.wiki)
                    .join(&ready.snapshot)
                    .join(&ready.run_id)
            ),
        "retained migration ready identity does not match its candidate path"
    );
    if let Some(profile) = &ready.workload_profile {
        profile.validate(&ready.wiki, &ready.snapshot)?;
        profile.ensure_compute_qualified()?;
    } else {
        return Err(anyhow::anyhow!(
            "retained migration candidate has no qualified workload profile"
        ));
    }
    validate_snapshot_cutoff(&ready.wiki, &ready.snapshot, &ready.cutoff_date)?;
    for artifact in &ready.artifacts {
        validate_prepared_artifact(candidate_dir, artifact)?;
        #[rustfmt::skip]
        let _ = MetricId::from_artifact_identity(&artifact.path).map(|metric| validate_retained_migration_metric(candidate_dir, ready, artifact, metric)).transpose()?;
    }
    let contracts = ready_candidate_merge_contracts(candidate_dir, ready)?;
    ensure!(
        contracts.len()
            == METRICS
                .iter()
                .filter(|metric| metric.publication_scope == PublicationScope::MergedAndPerWiki)
                .count(),
        "retained migration candidate does not cover every merged metric"
    );
    Ok(())
}

fn validate_retained_migration_metric(
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
    artifact: &PreparedArtifact,
    metric: MetricId,
) -> Result<()> {
    #[rustfmt::skip]
    let (rows, summary) = receipted_summary(&candidate_dir.join(&artifact.path), &artifact.receipt_identity, metric.definition())?;
    ensure!(
        rows == artifact.rows && summary.wiki_min == ready.wiki && summary.wiki_max == ready.wiki,
        "retained migration artifact {} failed its semantic summary",
        metric.as_str()
    );
    if metric == MetricId::GdpUserTypeShare {
        #[rustfmt::skip]
        validate_editor_identity_semantics(&candidate_dir.join(&artifact.path), ready.editor_identity_coverage.as_ref())?;
    }
    Ok(())
}

fn validate_retained_lifecycle_projection(
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<()> {
    let Some(migration) = ready.migrated_from_retained_candidate.as_ref() else {
        return Ok(());
    };
    ensure!(
        migration.schema_version == 1
            && supported_retained_migration_id(&migration.migration)
            && valid_component(&migration.source_run_id)
            && migration.source_run_id != ready.run_id,
        "retained candidate migration provenance is invalid"
    );
    let source_dir = candidate_dir
        .parent()
        .context("retained migration target has no snapshot parent")?
        .join(&migration.source_run_id);
    let source_ready_path = source_dir.join("ready.json");
    let (_, source_ready_sha256) = storage::sha256_file(&source_ready_path)
        .context("retained lifecycle migration source ready receipt is missing")?;
    ensure!(
        source_ready_sha256 == migration.source_ready_sha256,
        "retained lifecycle migration source ready receipt changed"
    );
    let source_ready: ReadyWikiCandidate = read_json(&source_ready_path)?;
    ensure!(
        source_ready.wiki == ready.wiki
            && source_ready.snapshot == ready.snapshot
            && source_ready.run_id == migration.source_run_id,
        "retained lifecycle migration source identity is invalid"
    );
    for artifact in &source_ready.artifacts {
        validate_prepared_artifact(&source_dir, artifact)?;
    }
    let migrated_families = retained_migration_families(migration)?;
    let mut changed_artifacts = BTreeSet::new();
    if migrated_families.contains("monthly") {
        #[rustfmt::skip]
        crate::retained_monthly_migration::validate_migration(&ready.wiki, &ready.snapshot, &migration.source_run_id, &source_dir, candidate_dir)?;
        changed_artifacts.insert(format!("{}/gdp.parquet", ready.wiki));
        ensure!(
            ready.editor_identity_coverage
                == crate::compute::read_editor_identity_coverage(candidate_dir, &ready.wiki)?,
            "retained candidate {} monthly migration identity coverage differs from its ready receipt",
            ready.wiki
        );
    } else {
        ensure!(
            ready.editor_identity_coverage == source_ready.editor_identity_coverage,
            "retained candidate {} migration changed editor identity coverage without a monthly migration",
            ready.wiki
        );
    }
    if migrated_families.contains("lifecycle") {
        #[rustfmt::skip]
        crate::compute::validate_retained_lifecycle_migration(&ready.wiki, &source_dir, candidate_dir)?;
        changed_artifacts.insert(format!("{}/labor_churn.parquet", ready.wiki));
    }
    if migrated_families.contains("activity_tiers") {
        #[rustfmt::skip]
        crate::retained_activity_migration::validate_activity_tier_migration(&ready.wiki, &ready.snapshot, &migration.source_run_id, &source_dir, candidate_dir)?;
        changed_artifacts.insert(format!("{}/gdp_activity_tiers.parquet", ready.wiki));
    }
    #[rustfmt::skip]
    crate::retained_patrol_migration::validate_migration(&ready.wiki, &ready.snapshot, &migration.source_run_id, &source_dir, candidate_dir, migrated_families.contains("patrol"))?;
    if migrated_families.contains("patrol") {
        changed_artifacts.insert(format!("{}/patrol.parquet", ready.wiki));
    }
    for artifact in &ready.artifacts {
        if changed_artifacts.contains(&artifact.path) {
            continue;
        }
        let source_path = source_dir.join(&artifact.path);
        let target_path = candidate_dir.join(&artifact.path);
        let (source_bytes, source_sha256) = storage::sha256_file(&source_path)?;
        let (target_bytes, target_sha256) = storage::sha256_file(&target_path)?;
        ensure!(
            source_bytes == target_bytes && source_sha256 == target_sha256,
            "retained candidate {} migration changed unrelated artifact {}",
            ready.wiki,
            artifact.path
        );
    }
    #[rustfmt::skip]
    let current_core_receipts = crate::compute::retained_candidate_receipts_current_without_inputs(&ready.wiki, &ready.snapshot, candidate_dir, ready.workload_profile.as_ref())?;
    ensure!(
        current_core_receipts,
        "retained candidate {} migration has an outdated core family receipt",
        ready.wiki
    );
    Ok(())
}

pub(crate) fn ensure_qualification_wiki(lifecycle_path: &Path, wiki: &str) -> Result<()> {
    let registry = load_lifecycle(lifecycle_path)?;
    let lifecycle = registry
        .wikis
        .get(wiki)
        .with_context(|| format!("qualification wiki {wiki} is not registered"))?;
    let hidden_qualification =
        lifecycle.publication == "hidden" && lifecycle.refresh == "qualification";
    let paused_publication = lifecycle.publication == "published" && lifecycle.refresh == "paused";
    ensure!(
        hidden_qualification || paused_publication,
        "qualification wiki {wiki} must be hidden/qualification or published/paused"
    );
    Ok(())
}

pub(crate) fn mark_wiki_qualification_ready(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
) -> Result<PathBuf> {
    ensure_qualification_wiki(lifecycle_path, wiki)?;
    storage::ensure_generation_manifest(data_dir, wiki, snapshot)?;
    let qualification_dir = wiki_qualification_dir(output_dir, wiki, snapshot, run_id)?;
    let generation = CandidateGeneration::new(output_dir, wiki, snapshot, run_id);
    let generation_state = generation.adopt(GState::Building, "recovered qualification run")?;
    let mut artifacts = Vec::new();
    let mut cutoff_date = None;
    let mut editor_summary = None;
    let editor_identity_coverage =
        crate::compute::read_editor_identity_coverage(&qualification_dir, wiki)?;
    ensure!(
        editor_identity_coverage
            .as_ref()
            .is_none_or(|coverage| coverage.snapshot.as_deref() == Some(snapshot)),
        "qualification editor identity coverage belongs to another snapshot"
    );
    for spec in &METRICS {
        let path = qualification_dir
            .join(wiki)
            .join(format!("{}.parquet", spec.name));
        let identity = format!("{wiki}/{}.parquet", spec.name);
        let (rows, summary) = receipted_summary(&path, &identity, spec)?;
        if spec.name == "gdp_user_type_share" {
            editor_summary = Some(validate_editor_identity_semantics(
                &path,
                editor_identity_coverage.as_ref(),
            )?);
        }
        ensure!(
            rows > 0,
            "{} qualification output is empty for {wiki}",
            spec.name
        );
        ensure!(
            summary.wiki_min == wiki && summary.wiki_max == wiki,
            "qualification metric contains rows for another wiki"
        );
        let date_result = validate_metric_date_range(
            spec,
            summary.minimum_date.as_deref(),
            summary.maximum_date.as_deref(),
        );
        date_result?;
        if spec.name == "gdp" {
            let cutoff = summary
                .maximum_date
                .clone()
                .context("qualification GDP maximum date is missing")?;
            validate_snapshot_cutoff(wiki, snapshot, &cutoff)?;
            cutoff_date = Some(cutoff);
        }
        artifacts.push(prepared_artifact(&qualification_dir, &path)?);
    }
    let patrol_source = patrol_source_report(data_dir, wiki, snapshot)?;
    artifacts.sort_by(|left, right| left.path.cmp(&right.path));
    let workload_profile = crate::workload_profile::load(data_dir, wiki, snapshot)?
        .context("qualification has no persisted workload profile")?;
    let quality_signals = candidate_quality_signals(
        editor_summary.context("qualification editor observations are missing")?,
        editor_identity_coverage.as_ref(),
        &patrol_source,
    );
    let receipt = QualificationReceipt {
        schema_version: 2,
        publication_eligible: false,
        wiki: wiki.to_string(),
        snapshot: snapshot.to_string(),
        run_id: run_id.to_string(),
        qualified_at_unix: now_unix()?,
        generating_commit: licensing::generating_commit(),
        cutoff_date: cutoff_date.context("qualification GDP cutoff is missing")?,
        workload_profile,
        editor_identity_coverage,
        quality_signals: Some(quality_signals),
        artifacts,
    };
    let generation_state = if generation_state.state == GState::Building {
        generation.transition(
            GState::Validated,
            "qualification artifacts passed semantic validation",
            None,
        )?
    } else {
        generation_state
    };
    ensure!(
        matches!(generation_state.state, GState::Validated | GState::Ready),
        "qualification cannot be marked ready from {:?}",
        generation_state.state
    );
    let receipt_path = qualification_dir.join("qualification.json");
    atomic_json(&receipt_path, &receipt)?;
    if generation_state.state == GState::Validated {
        generation.transition(
            GState::Ready,
            "publication-ineligible qualification receipt was durably published",
            None,
        )?;
    }
    info!(wiki, snapshot, run_id, path = %receipt_path.display(), "wiki qualification is ready");
    Ok(receipt_path)
}

fn collect_promotion_files(root: &Path, directory: &Path, files: &mut Vec<PathBuf>) -> Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        let file_type = entry.file_type()?;
        ensure!(!file_type.is_symlink(), "qualification contains a symlink");
        if file_type.is_dir() {
            collect_promotion_files(root, &path, files)?;
            continue;
        }
        ensure!(
            file_type.is_file(),
            "qualification contains a non-file artifact"
        );
        let relative = path
            .strip_prefix(root)
            .context("qualification artifact escaped its root")?;
        if relative == Path::new("qualification.json") {
            continue;
        }
        ensure!(
            relative
                .components()
                .all(|component| matches!(component, Component::Normal(_))),
            "qualification contains an unsafe artifact path"
        );
        files.push(path);
    }
    Ok(())
}

fn validate_qualification_receipt(
    data_dir: &Path,
    qualification_dir: &Path,
    receipt: &QualificationReceipt,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
) -> Result<()> {
    validate_qualification_receipt_contents(qualification_dir, receipt, wiki, snapshot, run_id)?;
    if storage::generation_manifest_path(data_dir, wiki, snapshot)?.is_file() {
        storage::ensure_generation_manifest(data_dir, wiki, snapshot)?;
    } else {
        crate::retention::validate_purged_snapshot(data_dir, wiki, snapshot).context(
            "qualification input generation is absent without valid retention authorization",
        )?;
    }
    Ok(())
}

fn validate_qualification_receipt_contents(
    qualification_dir: &Path,
    receipt: &QualificationReceipt,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
) -> Result<()> {
    ensure!(
        receipt.schema_version == 2,
        "unsupported qualification receipt schema"
    );
    ensure!(
        !receipt.publication_eligible,
        "qualification receipt is already publication eligible"
    );
    ensure!(
        receipt.wiki == wiki && receipt.snapshot == snapshot && receipt.run_id == run_id,
        "qualification receipt identity mismatch"
    );
    receipt.workload_profile.validate(wiki, snapshot)?;
    receipt.workload_profile.ensure_compute_qualified()?;
    validate_snapshot_cutoff(wiki, snapshot, &receipt.cutoff_date)?;
    let expected: BTreeSet<_> = METRICS
        .iter()
        .map(|metric| format!("{wiki}/{}.parquet", metric.name))
        .collect();
    let observed: BTreeSet<_> = receipt
        .artifacts
        .iter()
        .map(|artifact| artifact.path.clone())
        .collect();
    ensure!(
        observed == expected,
        "qualification receipt does not contain the complete metric registry"
    );
    for artifact in &receipt.artifacts {
        validate_prepared_artifact(qualification_dir, artifact)?;
    }
    Ok(())
}

/// All identities and roots needed to promote one exact admin-selected qualification.
#[derive(Clone, Copy)]
pub(crate) struct QualificationPromotionRequest<'a> {
    pub(crate) data_dir: &'a Path,
    pub(crate) output_dir: &'a Path,
    pub(crate) qualification_root: Option<&'a Path>,
    pub(crate) lifecycle_path: &'a Path,
    pub(crate) wiki: &'a str,
    pub(crate) snapshot: &'a str,
    pub(crate) qualification_run_id: &'a str,
    pub(crate) promotion_run_id: &'a str,
    pub(crate) expected_receipt_sha256: Option<&'a str>,
}

/// Convert one exact, authenticated qualification into an immutable ready
/// candidate without recomputing or mutating the qualification evidence.
///
/// The lifecycle remains hidden until the operator control plane separately
/// commits its optimistic registry transition. A crash between these steps
/// therefore leaves a harmless ready candidate that can be promoted
/// idempotently, never a partially published wiki.
pub(crate) fn promote_wiki_qualification(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    wiki: &str,
    snapshot: &str,
    qualification_run_id: &str,
    promotion_run_id: &str,
) -> Result<PathBuf> {
    let request = QualificationPromotionRequest {
        data_dir,
        output_dir,
        qualification_root: None,
        lifecycle_path,
        wiki,
        snapshot,
        qualification_run_id,
        promotion_run_id,
        expected_receipt_sha256: None,
    };
    promote_wiki_qualification_from_dirs(request, data_dir, output_dir)
}

/// Promote the receipt selected by the authenticated admin after checking its
/// digest, optionally reading the qualification from its isolated Toolforge root.
pub(crate) fn promote_wiki_qualification_with_expected_receipt(
    request: QualificationPromotionRequest<'_>,
) -> Result<PathBuf> {
    let expected_receipt_sha256 = request
        .expected_receipt_sha256
        .context("admin-selected qualification receipt SHA-256 is required")?;
    ensure!(
        expected_receipt_sha256.len() == 64
            && expected_receipt_sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit()),
        "invalid expected qualification receipt SHA-256"
    );
    match request.qualification_root {
        Some(_) => promote_wiki_qualification_from_root(request),
        None => promote_wiki_qualification_from_dirs(request, request.data_dir, request.output_dir),
    }
}

fn promote_wiki_qualification_from_root(
    request: QualificationPromotionRequest<'_>,
) -> Result<PathBuf> {
    let qualification_root = request
        .qualification_root
        .context("isolated qualification root is required")?;
    ensure!(valid_component(request.wiki), "unsafe promotion wiki");
    ensure!(
        valid_component(request.qualification_run_id),
        "unsafe qualification run ID"
    );
    let run_root = qualification_root
        .join(request.wiki)
        .join(request.qualification_run_id);
    let run_data_dir = run_root.join("data");
    let run_output_dir = run_root.join("output");
    for directory in [
        qualification_root,
        run_root.as_path(),
        run_data_dir.as_path(),
        run_output_dir.as_path(),
    ] {
        let metadata = fs::symlink_metadata(directory).with_context(|| {
            format!(
                "isolated qualification directory {} is unavailable",
                directory.display()
            )
        })?;
        ensure!(
            metadata.file_type().is_dir(),
            "isolated qualification path {} is not a regular directory",
            directory.display()
        );
    }
    promote_wiki_qualification_from_dirs(request, &run_data_dir, &run_output_dir)
}

fn promote_wiki_qualification_from_dirs(
    request: QualificationPromotionRequest<'_>,
    qualification_data_dir: &Path,
    qualification_output_dir: &Path,
) -> Result<PathBuf> {
    let QualificationPromotionRequest {
        data_dir,
        output_dir,
        lifecycle_path,
        wiki,
        snapshot,
        qualification_run_id,
        promotion_run_id,
        expected_receipt_sha256,
        ..
    } = request;
    ensure!(valid_component(wiki), "unsafe promotion wiki");
    storage::validate_snapshot_version(snapshot)?;
    ensure!(
        valid_component(qualification_run_id),
        "unsafe qualification run ID"
    );
    ensure!(valid_component(promotion_run_id), "unsafe promotion run ID");
    let registry = load_lifecycle(lifecycle_path)?;
    let lifecycle = registry
        .wikis
        .get(wiki)
        .with_context(|| format!("qualification wiki {wiki} is not registered"))?;
    ensure!(
        lifecycle.publication == "hidden" && lifecycle.refresh == "qualification",
        "qualification promotion requires a hidden/qualification lifecycle"
    );

    let qualification_dir = qualification_output_dir
        .join("_qualifications")
        .join(wiki)
        .join(snapshot)
        .join(qualification_run_id);
    let mut checked_dir = qualification_output_dir.to_path_buf();
    for component in ["_qualifications", wiki, snapshot, qualification_run_id] {
        checked_dir.push(component);
        let metadata = fs::symlink_metadata(&checked_dir).with_context(|| {
            format!(
                "qualification directory {} is unavailable",
                checked_dir.display()
            )
        })?;
        ensure!(
            metadata.file_type().is_dir(),
            "qualification path {} is not a regular directory",
            checked_dir.display()
        );
    }
    ensure!(
        checked_dir == qualification_dir,
        "qualification directory did not resolve to its checked identity path"
    );
    let qualification_path = qualification_dir.join("qualification.json");
    let receipt_metadata = fs::symlink_metadata(&qualification_path)
        .context("qualification receipt is unavailable")?;
    ensure!(
        receipt_metadata.file_type().is_file(),
        "qualification receipt is not a regular file"
    );
    let qualification: QualificationReceipt = read_json(&qualification_path)?;
    validate_qualification_receipt(
        qualification_data_dir,
        &qualification_dir,
        &qualification,
        wiki,
        snapshot,
        qualification_run_id,
    )?;
    let (_, qualification_sha256) = storage::sha256_file(&qualification_path)?;
    if let Some(expected_sha256) = expected_receipt_sha256 {
        ensure!(
            qualification_sha256 == expected_sha256,
            "qualification receipt changed after it was selected by the admin"
        );
    }
    let source_generation_manifest =
        storage::generation_manifest_path(qualification_data_dir, wiki, snapshot)?;
    ensure!(
        source_generation_manifest.is_file(),
        "qualification promotion requires a durable source generation manifest"
    );
    let (_, source_generation_manifest_sha256) = storage::sha256_file(&source_generation_manifest)?;
    storage::materialize_generation_snapshot(qualification_data_dir, data_dir, wiki, snapshot)?;
    let promotion = QualificationPromotion {
        snapshot: snapshot.to_string(),
        run_id: qualification_run_id.to_string(),
        receipt_sha256: qualification_sha256,
        source_generation_manifest_sha256: Some(source_generation_manifest_sha256.clone()),
    };
    let target = wiki_candidate_dir(output_dir, wiki, snapshot, promotion_run_id)?;
    let ready_path = target.join("ready.json");
    if ready_path.is_file() {
        let ready: ReadyWikiCandidate = read_json(&ready_path)?;
        ensure!(
            ready.wiki == wiki
                && ready.snapshot == snapshot
                && ready.run_id == promotion_run_id
                && ready.promoted_from_qualification.as_ref() == Some(&promotion),
            "existing promoted candidate has a different identity"
        );
        validate_ready_candidate(data_dir, &target, &ready)?;
        let profile = ready
            .workload_profile
            .as_ref()
            .context("promoted qualification has no workload profile")?;
        crate::workload_profile::persist_qualified(data_dir, profile)?;
        reconcile_ready_generation_state(output_dir, &ready)?;
        write_ready_index(data_dir, output_dir, wiki, &(ready, target.clone()))?;
        return Ok(ready_path);
    }
    ensure!(
        !target.exists(),
        "promotion target already exists without a ready receipt"
    );

    let parent = target.parent().context("promotion target has no parent")?;
    fs::create_dir_all(parent)?;
    let staging = parent.join(format!(
        ".{}.{}.promotion.tmp",
        promotion_run_id,
        std::process::id()
    ));
    ensure!(
        !staging.exists(),
        "promotion staging directory already exists"
    );
    fs::create_dir(&staging)?;
    let promoted = (|| -> Result<ReadyWikiCandidate> {
        let mut files = Vec::new();
        collect_promotion_files(&qualification_dir, &qualification_dir, &mut files)?;
        files.sort();
        copy_candidate_files(&qualification_dir, &staging, &files)?;
        #[rustfmt::skip]
        fs::copy(&qualification_path, staging.join(QUALIFICATION_SOURCE_RECEIPT))?;
        let source_generation_target = staging.join(QUALIFICATION_SOURCE_GENERATION_MANIFEST);
        fs::copy(&source_generation_manifest, source_generation_target)?;
        ensure!(
            storage::sha256_file(&staging.join(QUALIFICATION_SOURCE_RECEIPT))?.1
                == promotion.receipt_sha256,
            "qualification receipt changed while promotion evidence was copied"
        );
        ensure!(
            storage::sha256_file(&staging.join(QUALIFICATION_SOURCE_GENERATION_MANIFEST))?.1
                == source_generation_manifest_sha256,
            "source generation manifest changed while promotion evidence was copied"
        );
        for artifact in &qualification.artifacts {
            validate_prepared_artifact(&staging, artifact)?;
        }
        let ready = ReadyWikiCandidate {
            schema_version: 2,
            wiki: wiki.to_string(),
            snapshot: snapshot.to_string(),
            run_id: promotion_run_id.to_string(),
            ready_at_unix: now_unix()?,
            generating_commit: qualification.generating_commit.clone(),
            cutoff_date: qualification.cutoff_date.clone(),
            workload_profile: Some(qualification.workload_profile.clone()),
            editor_identity_coverage: qualification.editor_identity_coverage.clone(),
            quality_signals: qualification.quality_signals.clone(),
            promoted_from_qualification: Some(promotion.clone()),
            migrated_from_retained_candidate: None,
            artifacts: qualification.artifacts.clone(),
        };
        atomic_json(&staging.join("ready.json"), &ready)?;
        File::open(&staging)?.sync_all()?;
        fs::rename(&staging, &target)?;
        File::open(parent)?.sync_all()?;
        Ok(ready)
    })();
    let ready = match promoted {
        Ok(ready) => ready,
        Err(error) => {
            let _ = fs::remove_dir_all(&staging);
            return Err(error);
        }
    };
    CandidateGeneration::new(output_dir, wiki, snapshot, promotion_run_id).adopt(
        GState::Ready,
        "authenticated qualification promoted to ready candidate",
    )?;
    let profile = ready
        .workload_profile
        .as_ref()
        .context("promoted qualification has no workload profile")?;
    crate::workload_profile::persist_qualified(data_dir, profile)?;
    write_ready_index(data_dir, output_dir, wiki, &(ready, target))?;
    info!(
        wiki,
        snapshot,
        qualification_run_id,
        promotion_run_id,
        "qualification promoted to ready candidate"
    );
    Ok(ready_path)
}

/// Retire one exact unpublished ready candidate. Published and rollback
/// generations are deliberately ineligible for this operation.
pub(crate) fn retire_wiki_candidate(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
    operator: &str,
) -> Result<PathBuf> {
    let candidate_dir = wiki_candidate_dir(output_dir, wiki, snapshot, run_id)?;
    let ready_path = candidate_dir.join("ready.json");
    let retired_path = candidate_dir.join("retired.json");
    if retired_path.is_file() && !ready_path.exists() {
        let state = crate::generation_lifecycle::load(output_dir, wiki, snapshot, run_id)?
            .context("retired candidate generation state is missing")?;
        ensure!(
            state.state == GState::Retired,
            "retired candidate state mismatch"
        );
        repair_ready_index_after_retirement(data_dir, output_dir, wiki)?;
        return Ok(retired_path);
    }
    let ready: ReadyWikiCandidate = read_json(&ready_path)?;
    validate_ready_candidate(data_dir, &candidate_dir, &ready)?;
    let state = crate::generation_lifecycle::load(output_dir, wiki, snapshot, run_id)?
        .context("ready candidate generation state is missing")?;
    ensure!(
        matches!(state.state, GState::Ready | GState::Retired),
        "only an unpublished ready candidate can be retired"
    );
    if let Some(active) = active_ready_reference(data_dir, output_dir, wiki)? {
        ensure!(
            !(active.snapshot == snapshot && active.run_id == run_id),
            "the active published candidate cannot be retired"
        );
    }
    let reason = format!("retired by operator {operator}");
    crate::generation_lifecycle::retire_ready(output_dir, wiki, snapshot, run_id, &reason)?;
    fs::rename(&ready_path, &retired_path)?;
    File::open(&candidate_dir)?.sync_all()?;

    repair_ready_index_after_retirement(data_dir, output_dir, wiki)?;
    info!(
        wiki,
        snapshot, run_id, operator, "unpublished ready candidate retired"
    );
    Ok(retired_path)
}

fn repair_ready_index_after_retirement(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
) -> Result<()> {
    let index_path = ready_index_path(output_dir, wiki);
    if index_path.is_file() {
        fs::remove_file(&index_path)?;
    }
    if let Some(latest) = discover_latest_ready_candidate(data_dir, output_dir, wiki)? {
        write_ready_index(data_dir, output_dir, wiki, &latest)?;
    }
    Ok(())
}

fn validate_ready_candidate_metadata(
    data_dir: &Path,
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<()> {
    ensure!(
        matches!(ready.schema_version, 1 | 2),
        "unsupported ready candidate schema"
    );
    ensure!(
        candidate_dir.ends_with(
            Path::new(&ready.wiki)
                .join(&ready.snapshot)
                .join(&ready.run_id)
        ),
        "ready candidate path does not match its identity"
    );
    let qualification_lineage = ready
        .promoted_from_qualification
        .as_ref()
        .is_some_and(|promotion| promotion.source_generation_manifest_sha256.is_some());
    if qualification_lineage {
        validate_promoted_qualification_lineage(candidate_dir, ready)?;
    }
    if !qualification_lineage {
        let manifest_path =
            storage::generation_manifest_path(data_dir, &ready.wiki, &ready.snapshot)?;
        let manifest_validation = if manifest_path.is_file() {
            storage::ensure_generation_manifest(data_dir, &ready.wiki, &ready.snapshot).map(|_| ())
        } else {
            Err(anyhow::anyhow!("snapshot generation manifest is missing"))
        };
        if let Err(manifest_error) = manifest_validation {
            let retention = crate::retention::validate_purged_snapshot(
                data_dir,
                &ready.wiki,
                &ready.snapshot,
            )
            .with_context(|| {
                format!(
                    "ready candidate generation manifest failed validation ({manifest_error:#}) and no valid retention authorization was found"
                )
            })?;
            #[rustfmt::skip]
            let authorized_lineage = retained_ready_lineage_matches(candidate_dir, ready, &retention.authorized_ready_sha256, 0)?;
            ensure!(
                authorized_lineage,
                "ready candidate generation manifest failed validation and retention does not authorize this candidate"
            );
        }
    }
    if let Some(profile) = &ready.workload_profile {
        profile.validate(&ready.wiki, &ready.snapshot)?;
        profile.ensure_compute_qualified()?;
    } else {
        ensure!(
            !crate::workload_profile::require_qualified()?,
            "qualified production ready candidate has no workload profile"
        );
    }
    ensure!(
        !ready.artifacts.is_empty(),
        "ready candidate has no artifacts"
    );
    validate_snapshot_cutoff(&ready.wiki, &ready.snapshot, &ready.cutoff_date)
}

fn retained_ready_lineage_matches(
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
    authorized_ready_sha256: &str,
    depth: u8,
) -> Result<bool> {
    Ok(
        retained_ready_lineage_origin(candidate_dir, ready, authorized_ready_sha256, depth)?
            .is_some(),
    )
}

fn retained_ready_lineage_origin(
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
    authorized_ready_sha256: &str,
    depth: u8,
) -> Result<Option<PathBuf>> {
    ensure!(
        depth <= MAX_RETAINED_MIGRATION_DEPTH,
        "retained candidate migration lineage is too deep"
    );
    let ready_path = candidate_dir.join("ready.json");
    let (_, observed_sha256) = storage::sha256_file(&ready_path)?;
    if observed_sha256 == authorized_ready_sha256 {
        return Ok(Some(ready_path));
    }
    let Some(migration) = ready.migrated_from_retained_candidate.as_ref() else {
        return Ok(None);
    };
    ensure!(
        migration.schema_version == 1
            && supported_retained_migration_id(&migration.migration)
            && migration.source_ready_sha256.len() == 64
            && valid_component(&migration.source_run_id)
            && migration.source_run_id != ready.run_id,
        "retained candidate migration provenance is invalid"
    );
    let source_dir = candidate_dir
        .parent()
        .context("retained candidate has no snapshot parent")?
        .join(&migration.source_run_id);
    let source_ready_path = source_dir.join("ready.json");
    let (_, source_sha256) = storage::sha256_file(&source_ready_path)
        .context("retained migration source ready receipt is missing")?;
    ensure!(
        source_sha256 == migration.source_ready_sha256,
        "retained migration source ready receipt changed"
    );
    let source_ready: ReadyWikiCandidate = read_json(&source_ready_path)?;
    ensure!(
        source_ready.wiki == ready.wiki
            && source_ready.snapshot == ready.snapshot
            && source_ready.run_id == migration.source_run_id,
        "retained migration source candidate identity does not match its provenance"
    );
    retained_ready_lineage_origin(
        &source_dir,
        &source_ready,
        authorized_ready_sha256,
        depth + 1,
    )
}

fn set_current_snapshot_for_ready_candidate(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
    snapshot: &str,
    candidate_relative: &str,
) -> Result<()> {
    let manifest_path = storage::generation_manifest_path(data_dir, wiki, snapshot)?;
    if manifest_path.is_file() {
        return storage::publish_current_snapshot(data_dir, wiki, snapshot);
    }

    let retention_path = crate::retention::receipt_path(data_dir, wiki, snapshot)?;
    if !retention_path.is_file() {
        return storage::publish_current_snapshot(data_dir, wiki, snapshot);
    }

    let candidate_dir = output_dir.join(candidate_relative);
    let ready_path = candidate_dir.join("ready.json");
    let ready: ReadyWikiCandidate = read_json(&ready_path)?;
    ensure!(
        ready.wiki == wiki && ready.snapshot == snapshot,
        "retained candidate identity does not match snapshot activation"
    );
    let retention = crate::retention::validate_purged_snapshot(data_dir, wiki, snapshot)?;
    #[rustfmt::skip]
    let retained_ready_path = retained_ready_lineage_origin(&candidate_dir, &ready, &retention.authorized_ready_sha256, 0)?
        .context("retention receipt does not authorize this ready candidate lineage")?;
    validate_ready_candidate_metadata(data_dir, &candidate_dir, &ready)?;
    storage::restore_retained_current_snapshot(data_dir, wiki, snapshot, &retained_ready_path)
}

fn validate_ready_candidate(
    data_dir: &Path,
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<()> {
    validate_ready_candidate_metadata(data_dir, candidate_dir, ready)?;
    for artifact in &ready.artifacts {
        validate_prepared_artifact(candidate_dir, artifact)?;
    }
    validate_retained_lifecycle_projection(candidate_dir, ready)?;
    Ok(())
}

fn reconcile_ready_generation_state(
    output_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<crate::generation_lifecycle::GenerationRecord> {
    let generation =
        CandidateGeneration::new(output_dir, &ready.wiki, &ready.snapshot, &ready.run_id);
    let reason = "adopted legacy validated ready receipt";
    let mut record = generation.adopt(GState::Ready, reason)?;
    if record.state == crate::generation_lifecycle::GenerationState::Building {
        let reason = "recovered candidate passed ready-receipt validation";
        record = generation.transition(GState::Validated, reason, None)?;
    }
    if record.state == crate::generation_lifecycle::GenerationState::Validated {
        let reason = "recovered durable ready receipt";
        record = generation.transition(GState::Ready, reason, None)?;
    }
    Ok(record)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CandidateReuseMethod {
    Reflink,
    HardLink,
    Copy,
}

#[cfg(target_os = "linux")]
fn try_reflink(source: &Path, target: &Path) -> std::io::Result<()> {
    let source = File::open(source)?;
    let target_file = File::create(target)?;
    rustix::fs::ioctl_ficlone(&target_file, &source).map_err(|error| {
        drop(target_file);
        let _ = fs::remove_file(target);
        std::io::Error::from(error)
    })
}

#[cfg(target_vendor = "apple")]
fn try_reflink(source: &Path, target: &Path) -> std::io::Result<()> {
    let source = File::open(source)?;
    let parent = target
        .parent()
        .ok_or_else(|| std::io::Error::other("reflink target has no parent"))?;
    let parent = File::open(parent)?;
    let filename = target
        .file_name()
        .ok_or_else(|| std::io::Error::other("reflink target has no filename"))?;
    rustix::fs::fclonefileat(&source, &parent, filename, rustix::fs::CloneFlags::empty())
        .map_err(Into::into)
}

#[cfg(not(any(target_os = "linux", target_vendor = "apple")))]
fn try_reflink(_source: &Path, _target: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "reflinks are not available on this platform",
    ))
}

fn reuse_candidate_file(source: &Path, temporary: &Path) -> Result<CandidateReuseMethod> {
    select_candidate_reuse(
        || try_reflink(source, temporary),
        || fs::hard_link(source, temporary),
        || fs::copy(source, temporary).map(|_| ()),
    )
}

fn select_candidate_reuse<R, H, C>(
    reflink: R,
    hard_link: H,
    copy: C,
) -> Result<CandidateReuseMethod>
where
    R: FnOnce() -> std::io::Result<()>,
    H: FnOnce() -> std::io::Result<()>,
    C: FnOnce() -> std::io::Result<()>,
{
    if reflink().is_ok() {
        return Ok(CandidateReuseMethod::Reflink);
    }
    if hard_link().is_ok() {
        return Ok(CandidateReuseMethod::HardLink);
    }
    copy()?;
    Ok(CandidateReuseMethod::Copy)
}

fn copy_candidate_files(
    source_candidate: &Path,
    target_candidate: &Path,
    files: &[PathBuf],
) -> Result<()> {
    for source in files {
        let relative = source
            .strip_prefix(source_candidate)
            .expect("verified reusable file must remain below its candidate");
        let target = target_candidate.join(relative);
        let parent = target
            .parent()
            .context("reusable candidate target has no parent")?;
        fs::create_dir_all(parent)?;
        let temporary = parent.join(format!(
            ".{}.{}.reuse.tmp",
            target
                .file_name()
                .context("reusable candidate target has no filename")?
                .to_string_lossy(),
            std::process::id()
        ));
        if temporary.is_file() {
            fs::remove_file(&temporary)?;
        }
        let copied = (|| -> Result<()> {
            let method = reuse_candidate_file(source, &temporary)?;
            File::open(&temporary)?.sync_all()?;
            fs::rename(&temporary, &target)?;
            File::open(parent)?.sync_all()?;
            info!(
                source = %source.display(),
                target = %target.display(),
                method = ?method,
                "reused immutable candidate artifact"
            );
            Ok(())
        })();
        if copied.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        copied?;
    }
    Ok(())
}

pub(crate) fn plan_wiki_preparation(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
) -> Result<WikiPreparationPlan> {
    ensure!(valid_component(wiki), "unsafe candidate wiki");
    storage::validate_snapshot_version(snapshot)?;
    ensure!(valid_component(run_id), "unsafe candidate run ID");
    let snapshot_root = output_dir.join("_candidates").join(wiki).join(snapshot);
    let target_candidate = wiki_candidate_dir(output_dir, wiki, snapshot, run_id)?;
    ensure!(
        !target_candidate.join("ready.json").exists(),
        "run ID already identifies a ready candidate"
    );
    let mut candidates = Vec::new();
    let mut candidate_directories = Vec::new();
    if snapshot_root.is_dir() {
        for entry in fs::read_dir(&snapshot_root)? {
            let candidate_dir = entry?.path();
            if !candidate_dir.is_dir() || candidate_dir == target_candidate {
                continue;
            }
            candidate_directories.push(candidate_dir.clone());
            let ready_path = candidate_dir.join("ready.json");
            if !ready_path.is_file() {
                continue;
            }
            let ready: ReadyWikiCandidate = read_json(&ready_path)?;
            ensure!(
                ready.wiki == wiki && ready.snapshot == snapshot,
                "ready candidate identity does not match preparation request"
            );
            validate_ready_candidate_metadata(data_dir, &candidate_dir, &ready)?;
            reconcile_ready_generation_state(output_dir, &ready)?;
            candidates.push((ready, candidate_dir));
        }
    }
    candidates.sort_by(|(left, _), (right, _)| {
        (left.ready_at_unix, &left.run_id).cmp(&(right.ready_at_unix, &right.run_id))
    });
    candidate_directories.sort();

    let purged_snapshot = crate::retention::receipt_path(data_dir, wiki, snapshot)?.is_file();
    let purged_compute_current = match (purged_snapshot, candidates.last()) {
        (true, Some((ready, candidate_dir))) => {
            let current = if ready.migrated_from_retained_candidate.is_some() {
                crate::compute::retained_candidate_receipts_current_without_inputs(
                    wiki,
                    snapshot,
                    candidate_dir,
                    ready.workload_profile.as_ref(),
                )
            } else {
                crate::compute::candidate_receipts_current_without_inputs(
                    wiki,
                    snapshot,
                    candidate_dir,
                    ready.workload_profile.as_ref(),
                )
            };
            current?
        }
        _ => false,
    };
    let purged_patrol_current = match (purged_snapshot, candidates.last()) {
        (true, Some((ready, candidate_dir))) => {
            if ready.migrated_from_retained_candidate.is_some() {
                let patrol_output = crate::fingerprint::TrackedPath::new(
                    format!("output/{wiki}/patrol.parquet"),
                    candidate_dir.join(wiki).join("patrol.parquet"),
                );
                let patrol_receipt = candidate_dir
                    .join("_stages")
                    .join("patrol_compute")
                    .join(format!("{wiki}.json"));
                let patrol_receipt_check = crate::fingerprint::retained_outputs_reusable(
                    &patrol_receipt,
                    crate::fingerprint::StageSpec {
                        stage: "patrol_compute",
                        scope: wiki,
                        selected_snapshot: Some(snapshot),
                        algorithm_version: crate::patrol::algorithm_version(),
                    },
                    &[patrol_output],
                );
                patrol_receipt_check?
            } else {
                let patrol_receipt_check = crate::patrol::candidate_receipt_current_without_inputs(
                    wiki,
                    snapshot,
                    candidate_dir,
                );
                patrol_receipt_check?
            }
        }
        _ => false,
    };
    if purged_compute_current
        && purged_patrol_current
        && let Some((_, candidate_dir)) = candidates.last()
    {
        let indexed = lookup_ready_candidate(data_dir, output_dir, wiki, Some(candidate_dir))?
            .context("purged unchanged candidate has no recoverable ready index")?;
        ensure!(
            indexed.0.snapshot == snapshot && indexed.1 == *candidate_dir,
            "purged unchanged candidate is not the newest indexed ready candidate"
        );
        let ready_path = candidate_dir.join("ready.json");
        info!(wiki, snapshot, path = %ready_path.display(), "purged snapshot outputs and algorithms are unchanged");
        return Ok(WikiPreparationPlan::NoOp { ready_path });
    }

    let mut reusable_compute = BTreeMap::new();
    let mut reusable_patrol = None;
    for candidate_dir in candidate_directories
        .iter()
        .rev()
        .filter(|_| !purged_snapshot)
    {
        let compute =
            crate::compute::reusable_candidate_families(wiki, snapshot, data_dir, candidate_dir)?;
        let patrol =
            crate::patrol::reusable_candidate_files(wiki, snapshot, data_dir, candidate_dir)?;
        if candidate_dir.join("ready.json").is_file()
            && compute.len() == crate::metric_registry::MetricFamily::CORE.len()
            && patrol.is_some()
        {
            let indexed = lookup_ready_candidate(data_dir, output_dir, wiki, Some(candidate_dir))?
                .context("unchanged candidate has no recoverable ready index")?;
            ensure!(
                indexed.0.snapshot == snapshot && indexed.1 == *candidate_dir,
                "unchanged candidate is not the newest indexed ready candidate"
            );
            let ready_path = candidate_dir.join("ready.json");
            info!(wiki, snapshot, path = %ready_path.display(), "snapshot candidate fingerprints are unchanged");
            return Ok(WikiPreparationPlan::NoOp { ready_path });
        }
        for (family, files) in compute {
            reusable_compute
                .entry(family)
                .or_insert_with(|| (candidate_dir.clone(), files));
        }
        if reusable_patrol.is_none()
            && let Some(files) = patrol
        {
            reusable_patrol = Some((candidate_dir.clone(), files));
        }
    }

    // Outputs created before candidate publication was introduced live directly
    // below `output/<wiki>`. Adopt their independently fingerprinted stages into
    // one immutable candidate instead of recomputing an unchanged snapshot once
    // merely to migrate the directory layout.
    let active_output = output_dir.join(wiki);
    let legacy_same_snapshot = !active_output.is_symlink()
        && active_output.is_dir()
        && storage::current_snapshot_version(data_dir, wiki)?.as_deref() == Some(snapshot);
    if legacy_same_snapshot {
        for (family, files) in
            crate::compute::reusable_candidate_families(wiki, snapshot, data_dir, output_dir)?
        {
            reusable_compute
                .entry(family)
                .or_insert_with(|| (output_dir.to_path_buf(), files));
        }
        if reusable_patrol.is_none()
            && let Some(files) =
                crate::patrol::reusable_candidate_files(wiki, snapshot, data_dir, output_dir)?
        {
            reusable_patrol = Some((output_dir.to_path_buf(), files));
        }
    }

    crate::generation_lifecycle::begin(output_dir, wiki, snapshot, run_id)?;

    for (source, files) in reusable_compute.values() {
        copy_candidate_files(source, &target_candidate, files)?;
    }
    reusable_patrol.as_ref().map_or(Ok(()), |(source, files)| {
        copy_candidate_files(source, &target_candidate, files)
    })?;
    let compute_reused = reusable_compute.len() == crate::metric_registry::MetricFamily::CORE.len();
    let patrol_reused = reusable_patrol.is_some();
    info!(
        wiki,
        snapshot,
        compute_reused,
        compute_families_reused = reusable_compute.len(),
        patrol_reused,
        "planned invalidated candidate stages"
    );
    Ok(WikiPreparationPlan::Build {
        same_snapshot_candidate: !candidate_directories.is_empty() || legacy_same_snapshot,
        compute_reused,
        patrol_reused,
    })
}

pub(crate) fn begin_wiki_candidate_rebuild(
    output_dir: &Path,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
) -> Result<()> {
    let target = wiki_candidate_dir(output_dir, wiki, snapshot, run_id)?;
    ensure!(
        !target.exists()
            && crate::generation_lifecycle::load(output_dir, wiki, snapshot, run_id)?.is_none(),
        "forced candidate rebuild requires a new run ID"
    );
    crate::generation_lifecycle::begin(output_dir, wiki, snapshot, run_id)?;
    info!(
        wiki,
        snapshot, run_id, "started isolated full candidate rebuild"
    );
    Ok(())
}

/// Reuse independently receipted work from an interrupted qualification run.
///
/// A logging dump is published independently from MediaWiki History. When it
/// is late, core computation must remain durable so a later retry only has to
/// fetch and compute patrol data. Qualification directories are never
/// publication eligible, and every reused file is still authenticated by its
/// family receipt before it is copied into the new run directory.
pub(crate) fn plan_wiki_qualification_preparation(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
    snapshot: &str,
    run_id: &str,
) -> Result<WikiPreparationPlan> {
    ensure!(valid_component(wiki), "unsafe qualification wiki");
    storage::validate_snapshot_version(snapshot)?;
    ensure!(valid_component(run_id), "unsafe qualification run ID");
    let snapshot_root = output_dir.join("_qualifications").join(wiki).join(snapshot);
    let target = wiki_qualification_dir(output_dir, wiki, snapshot, run_id)?;
    ensure!(
        !target.join("qualification.json").exists(),
        "run ID already identifies a completed qualification"
    );

    let mut prior_directories = Vec::new();
    if snapshot_root.is_dir() {
        for entry in fs::read_dir(&snapshot_root)? {
            let path = entry?.path();
            if path.is_dir() && path != target {
                prior_directories.push(path);
            }
        }
    }
    prior_directories.sort();

    let mut reusable_compute = BTreeMap::new();
    let mut reusable_patrol = None;
    for source in prior_directories.iter().rev() {
        for (family, files) in
            crate::compute::reusable_candidate_families(wiki, snapshot, data_dir, source)?
        {
            reusable_compute
                .entry(family)
                .or_insert_with(|| (source.clone(), files));
        }
        if reusable_patrol.is_none()
            && let Some(files) =
                crate::patrol::reusable_candidate_files(wiki, snapshot, data_dir, source)?
        {
            reusable_patrol = Some((source.clone(), files));
        }
    }

    for (source, files) in reusable_compute.values() {
        copy_candidate_files(source, &target, files)?;
    }
    reusable_patrol.as_ref().map_or(Ok(()), |(source, files)| {
        copy_candidate_files(source, &target, files)
    })?;
    let compute_reused = reusable_compute.len() == crate::metric_registry::MetricFamily::CORE.len();
    let patrol_reused = reusable_patrol.is_some();
    info!(
        wiki,
        snapshot,
        compute_reused,
        compute_families_reused = reusable_compute.len(),
        patrol_reused,
        "planned resumable qualification stages"
    );
    Ok(WikiPreparationPlan::Build {
        same_snapshot_candidate: !prior_directories.is_empty(),
        compute_reused,
        patrol_reused,
    })
}

fn ready_index_path(output_dir: &Path, wiki: &str) -> PathBuf {
    output_dir
        .join(READY_INDEX_DIR)
        .join(format!("{wiki}.json"))
}

/// A ready index is a discovery no-op only while its core compute receipts
/// still match the algorithms and outputs shipped by this binary.
pub(crate) fn ready_index_has_current_core_receipts(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
    snapshot: &str,
) -> Result<bool> {
    storage::validate_snapshot_version(snapshot)?;
    let path = ready_index_path(output_dir, wiki);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => {
            return Err(error).with_context(|| format!("failed to read {}", path.display()));
        }
    };
    let index: ReadyCandidateIndex = match serde_json::from_slice(&bytes) {
        Ok(index) => index,
        Err(error) => {
            tracing::warn!(
                wiki,
                path = %path.display(),
                error = %format!("{error:#}"),
                "ready index is not eligible for a fleet-discovery no-op"
            );
            return Ok(false);
        }
    };
    if index.schema_version != READY_INDEX_SCHEMA_VERSION
        || index.wiki != wiki
        || index.newest_valid_ready.snapshot != snapshot
    {
        return Ok(false);
    }

    let (ready, candidate_dir) =
        match ready_from_reference(data_dir, output_dir, wiki, &index.newest_valid_ready) {
            Ok(candidate) => candidate,
            Err(error) => {
                tracing::warn!(
                    wiki,
                    snapshot,
                    path = %path.display(),
                    error = %format!("{error:#}"),
                    "ready candidate is not eligible for a fleet-discovery no-op"
                );
                return Ok(false);
            }
        };
    let generation_state = match reconcile_ready_generation_state(output_dir, &ready) {
        Ok(state) => state,
        Err(error) => {
            tracing::warn!(
                wiki,
                snapshot,
                error = %format!("{error:#}"),
                "ready candidate generation is not eligible for a fleet-discovery no-op"
            );
            return Ok(false);
        }
    };
    if matches!(generation_state.state, GState::Superseded | GState::Retired) {
        return Ok(false);
    }

    let receipts_current = if ready.migrated_from_retained_candidate.is_some() {
        crate::compute::retained_candidate_receipts_current_without_inputs(
            wiki,
            snapshot,
            &candidate_dir,
            ready.workload_profile.as_ref(),
        )
    } else {
        crate::compute::candidate_receipts_current_without_inputs(
            wiki,
            snapshot,
            &candidate_dir,
            ready.workload_profile.as_ref(),
        )
    };
    Ok(crate::fleet::discovery_receipt::current_or_false(
        receipts_current,
        wiki,
        snapshot,
    ))
}

fn ready_candidate_reference(
    data_dir: &Path,
    output_dir: &Path,
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<ReadyCandidateReference> {
    let ready = authoritative_ready_candidate(candidate_dir, ready)?;
    let candidate_relative = candidate_dir
        .strip_prefix(output_dir)
        .context("ready candidate is outside the output directory")?
        .to_string_lossy()
        .into_owned();
    let core_family_receipt_identities = crate::compute::family_receipt_identities(
        &ready.wiki,
        &ready.snapshot,
        data_dir,
        candidate_dir,
    )
    .with_context(|| {
        format!(
            "candidate {} does not have an authenticated compute-family receipt set",
            candidate_dir.display()
        )
    })?;
    let patrol_receipt_identity = crate::patrol::candidate_receipt_identity(
        &ready.wiki,
        &ready.snapshot,
        data_dir,
        candidate_dir,
    )?;
    let ready_path = candidate_dir.join("ready.json");
    let (_, ready_receipt_sha256) = storage::sha256_file(&ready_path)?;
    Ok(ReadyCandidateReference {
        candidate_relative,
        snapshot: ready.snapshot,
        run_id: ready.run_id,
        core_family_receipt_identities,
        patrol_receipt_identity,
        workload_profile: ready.workload_profile,
        ready_receipt_sha256,
    })
}

fn resilient_ready_candidate_reference(
    data_dir: &Path,
    output_dir: &Path,
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<ReadyCandidateReference> {
    match ready_candidate_reference(data_dir, output_dir, candidate_dir, ready) {
        Ok(reference) => Ok(reference),
        Err(error) => {
            if ready.promoted_from_qualification.is_some()
                && let Err(qualification_error) = ensure_qualification_fallback_authorized(
                    data_dir,
                    output_dir,
                    candidate_dir,
                    ready,
                )
            {
                ensure_artifact_fallback_authorized(data_dir, candidate_dir, ready).with_context(
                    || {
                        format!(
                            "qualification-backed candidate authentication failed: {qualification_error:#}"
                        )
                    },
                )?;
            } else if ready.promoted_from_qualification.is_none() {
                ensure_artifact_fallback_authorized(data_dir, candidate_dir, ready)?;
            }
            warn!(
                wiki = ready.wiki,
                snapshot = ready.snapshot,
                path = %candidate_dir.display(),
                error = %format!("{error:#}"),
                "composing ready reference from output artifact receipts"
            );
            artifact_backed_ready_candidate_reference(output_dir, candidate_dir, ready)
        }
    }
}

fn ensure_qualification_fallback_authorized(
    data_dir: &Path,
    output_dir: &Path,
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<()> {
    let promotion = ready
        .promoted_from_qualification
        .as_ref()
        .context("ready candidate has no qualification promotion identity")?;
    ensure!(
        promotion.snapshot == ready.snapshot,
        "qualification promotion snapshot does not match ready candidate"
    );
    if promotion.source_generation_manifest_sha256.is_some() {
        return validate_promoted_qualification_lineage(candidate_dir, ready);
    }

    #[rustfmt::skip]
    let qualification_dir = wiki_qualification_dir(
        output_dir,
        &ready.wiki,
        &promotion.snapshot,
        &promotion.run_id)?;
    let qualification_path = qualification_dir.join("qualification.json");
    let (_, observed_receipt_sha256) = storage::sha256_file(&qualification_path)?;
    ensure!(
        observed_receipt_sha256 == promotion.receipt_sha256,
        "qualification promotion receipt identity changed"
    );
    let qualification: QualificationReceipt = read_json(&qualification_path)?;
    #[rustfmt::skip]
    validate_qualification_receipt(
        data_dir,
        &qualification_dir,
        &qualification,
        &ready.wiki,
        &ready.snapshot,
        &promotion.run_id)?;
    ensure!(
        ready.generating_commit == qualification.generating_commit
            && ready.cutoff_date == qualification.cutoff_date
            && ready.workload_profile.as_ref() == Some(&qualification.workload_profile)
            && ready.editor_identity_coverage == qualification.editor_identity_coverage
            && ready.quality_signals == qualification.quality_signals
            && ready.artifacts == qualification.artifacts,
        "ready candidate does not match its authenticated qualification"
    );
    for artifact in &ready.artifacts {
        validate_prepared_artifact(candidate_dir, artifact)?;
    }
    Ok(())
}

fn validate_promoted_qualification_lineage(
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<()> {
    let promotion = ready
        .promoted_from_qualification
        .as_ref()
        .context("ready candidate has no qualification promotion identity")?;
    ensure!(
        promotion.snapshot == ready.snapshot,
        "qualification promotion snapshot does not match ready candidate"
    );
    let qualification_path = candidate_dir.join(QUALIFICATION_SOURCE_RECEIPT);
    let (_, observed_receipt_sha256) = storage::sha256_file(&qualification_path)?;
    ensure!(
        observed_receipt_sha256 == promotion.receipt_sha256,
        "qualification promotion receipt identity changed"
    );
    let qualification: QualificationReceipt = read_json(&qualification_path)?;
    validate_qualification_receipt_contents(
        candidate_dir,
        &qualification,
        &ready.wiki,
        &ready.snapshot,
        &promotion.run_id,
    )?;
    ensure!(
        ready.generating_commit == qualification.generating_commit
            && ready.cutoff_date == qualification.cutoff_date
            && ready.workload_profile.as_ref() == Some(&qualification.workload_profile)
            && ready.editor_identity_coverage == qualification.editor_identity_coverage
            && ready.quality_signals == qualification.quality_signals
            && ready.artifacts == qualification.artifacts,
        "ready candidate does not match its authenticated qualification"
    );

    let expected_generation_sha256 = promotion
        .source_generation_manifest_sha256
        .as_deref()
        .context("qualification promotion has no source generation manifest identity")?;
    ensure!(
        expected_generation_sha256.len() == 64
            && expected_generation_sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit()),
        "qualification promotion has an invalid source generation manifest digest"
    );
    let generation_path = candidate_dir.join(QUALIFICATION_SOURCE_GENERATION_MANIFEST);
    let (_, observed_generation_sha256) = storage::sha256_file(&generation_path)?;
    ensure!(
        observed_generation_sha256 == expected_generation_sha256,
        "qualification source generation manifest identity changed"
    );
    let generation: storage::GenerationManifest = read_json(&generation_path)?;
    ensure!(
        matches!(generation.schema_version, 1..=3)
            && generation.wiki == ready.wiki
            && generation.snapshot_version == ready.snapshot
            && !generation.fragments.is_empty()
            && generation.source_plan_sha256.len() == 64
            && generation
                .source_plan_sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
            && generation.fragments.iter().all(|fragment| {
                fragment.sha256.len() == 64
                    && fragment.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
                    && !fragment.source_id.is_empty()
                    && Path::new(&fragment.path)
                        .components()
                        .all(|component| matches!(component, Component::Normal(_)))
            }),
        "qualification source generation manifest identity is invalid"
    );
    Ok(())
}

fn publication_family_for_metric(metric: &str) -> Result<&'static str> {
    if metric == "patrol" {
        return Ok("patrol");
    }
    crate::metric_registry::MetricFamily::for_metric(metric)
        .map(crate::metric_registry::MetricFamily::name)
        .with_context(|| format!("metric {metric} has no publication family"))
}

fn expected_metrics_for_wiki(registry: &LifecycleRegistry, wiki: &str) -> Result<BTreeSet<String>> {
    METRICS
        .iter()
        .filter_map(|spec| {
            let contract = registry.publication_contract.datasets.get(spec.name)?;
            Some((spec, contract))
        })
        .filter_map(
            |(spec, contract)| match expected_wikis(registry, contract) {
                Ok(wikis) if wikis.contains(wiki) => Some(Ok(spec.name.to_string())),
                Ok(_) => None,
                Err(error) => Some(Err(error)),
            },
        )
        .collect()
}

fn prepared_metric_name(artifact: &PreparedArtifact) -> Result<String> {
    Path::new(&artifact.path)
        .file_stem()
        .and_then(|name| name.to_str())
        .map(str::to_string)
        .context("prepared artifact has no UTF-8 metric name")
}

fn artifact_family_digest(mut hashes: Vec<&str>) -> String {
    hashes.sort_unstable();
    let bytes = serde_json::to_vec(&hashes).expect("receipt hashes serialize as strings");
    hex::encode(Sha256::digest(bytes))
}

impl WikiPublicationProof {
    // A compute-stage fingerprint and a retained artifact digest describe
    // different inputs. Reconstruct the latter from the prior gate only for
    // the same immutable ready receipt, then compare the verified digests.
    fn matches_retained_family(&self, ready_sha: &str, family: &str, identity: &str) -> bool {
        if !self.candidate_relative.starts_with("_candidates/")
            || ready_sha.len() != 64
            || self.ready_receipt_sha256 != ready_sha
        {
            return false;
        }
        let hashes: Vec<_> = self
            .artifacts
            .iter()
            .filter(|(metric, _)| publication_family_for_metric(metric).ok() == Some(family))
            .map(|(_, artifact)| artifact.receipt_sha256.as_str())
            .collect();
        !hashes.is_empty()
            && hashes.iter().all(|hash| hash.len() == 64)
            && artifact_family_digest(hashes) == identity
    }
}

fn artifact_backed_family_proofs(
    candidate_dir: &Path,
    artifacts: &[PreparedArtifact],
) -> Result<BTreeMap<String, FamilyPublicationProof>> {
    let mut identities: BTreeMap<String, Vec<&str>> = BTreeMap::new();
    let mut algorithms: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for artifact in artifacts {
        let metric = prepared_metric_name(artifact)?;
        let family = publication_family_for_metric(&metric)?.to_string();
        let path = candidate_dir.join(&artifact.path);
        let document = artifact_receipt::verify(
            &path,
            &artifact.receipt_identity,
            Some(&artifact.receipt_sha256),
            artifact_receipt::VerificationMode::Fast,
        )?;
        ensure!(
            document.receipt.artifact_sha256 == artifact.sha256
                && document.receipt.bytes == artifact.bytes
                && document.receipt.rows == artifact.rows,
            "candidate artifact differs from its verified receipt"
        );
        identities
            .entry(family.clone())
            .or_default()
            .push(&artifact.receipt_sha256);
        algorithms
            .entry(family)
            .or_default()
            .insert(document.receipt.algorithm_version);
    }
    identities
        .into_iter()
        .map(|(family, receipt_hashes)| {
            let receipt_identity = artifact_family_digest(receipt_hashes);
            let algorithm_version = algorithms
                .remove(&family)
                .context("artifact-backed family algorithms are missing")?
                .into_iter()
                .collect::<Vec<_>>()
                .join("+");
            Ok((
                family,
                FamilyPublicationProof {
                    receipt_identity,
                    algorithm_version,
                },
            ))
        })
        .collect()
}

fn ensure_artifact_fallback_authorized(
    data_dir: &Path,
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<()> {
    ensure!(
        !storage::generation_manifest_path(data_dir, &ready.wiki, &ready.snapshot)?.is_file(),
        "artifact-backed candidate authentication is allowed only after input retention"
    );
    let receipt =
        crate::retention::validate_purged_snapshot(data_dir, &ready.wiki, &ready.snapshot)?;
    ensure!(
        retained_ready_lineage_matches(candidate_dir, ready, &receipt.authorized_ready_sha256, 0,)?,
        "retention receipt does not authorize this ready candidate lineage"
    );
    Ok(())
}

fn artifact_backed_ready_candidate_reference(
    output_dir: &Path,
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<ReadyCandidateReference> {
    let ready = authoritative_ready_candidate(candidate_dir, ready)?;
    let proofs = artifact_backed_family_proofs(candidate_dir, &ready.artifacts)?;
    let core_family_receipt_identities = crate::metric_registry::MetricFamily::CORE
        .into_iter()
        .map(|family| {
            let name = family.name().to_string();
            let identity = proofs
                .get(&name)
                .with_context(|| format!("active candidate has no {name} artifact family"))?
                .receipt_identity
                .clone();
            Ok((name, identity))
        })
        .collect::<Result<BTreeMap<_, _>>>()?;
    let patrol_receipt_identity = proofs
        .get("patrol")
        .context("active candidate has no patrol artifact family")?
        .receipt_identity
        .clone();
    let candidate_relative = candidate_dir
        .strip_prefix(output_dir)
        .context("active candidate is outside the output directory")?
        .to_string_lossy()
        .into_owned();
    let (_, ready_receipt_sha256) = storage::sha256_file(&candidate_dir.join("ready.json"))?;
    Ok(ReadyCandidateReference {
        candidate_relative,
        snapshot: ready.snapshot,
        run_id: ready.run_id,
        core_family_receipt_identities,
        patrol_receipt_identity,
        workload_profile: ready.workload_profile,
        ready_receipt_sha256,
    })
}

fn legacy_wiki_publication_proof(
    data_dir: &Path,
    output_dir: &Path,
    registry: &LifecycleRegistry,
    wiki: &str,
) -> Result<WikiPublicationProof> {
    let lifecycle = registry
        .wikis
        .get(wiki)
        .context("legacy publication proof wiki is not registered")?;
    let snapshot = storage::current_snapshot_version(data_dir, wiki)?
        .or_else(|| lifecycle.imported_cutoff.clone())
        .with_context(|| format!("legacy published wiki {wiki} has no snapshot identity"))?;
    let mut artifacts = BTreeMap::new();
    let mut family_receipts: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut family_algorithms: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for metric in expected_metrics_for_wiki(registry, wiki)? {
        let path = output_dir.join(wiki).join(format!("{metric}.parquet"));
        let prepared = prepared_artifact(output_dir, &path)?;
        let document = artifact_receipt::read(&path)?;
        let family = publication_family_for_metric(&metric)?.to_string();
        family_receipts
            .entry(family.clone())
            .or_default()
            .push(prepared.receipt_sha256.clone());
        family_algorithms
            .entry(family)
            .or_default()
            .insert(document.receipt.algorithm_version);
        ensure!(
            artifacts.insert(metric, prepared).is_none(),
            "legacy publication proof contains a duplicate metric"
        );
    }
    let mut families = BTreeMap::new();
    for (family, mut identities) in family_receipts {
        identities.sort();
        let receipt_identity = hex::encode(Sha256::digest(serde_json::to_vec(&identities)?));
        let algorithm_version = family_algorithms
            .remove(&family)
            .context("legacy family algorithms are missing")?
            .into_iter()
            .collect::<Vec<_>>()
            .join("+");
        families.insert(
            family,
            FamilyPublicationProof {
                receipt_identity,
                algorithm_version,
            },
        );
    }
    let ready_receipt_sha256 = hex::encode(Sha256::digest(serde_json::to_vec(&artifacts)?));
    Ok(WikiPublicationProof {
        snapshot,
        candidate_run_id: "legacy-import".to_string(),
        candidate_relative: wiki.to_string(),
        ready_receipt_sha256,
        retention_source_ready_sha256: None,
        families,
        artifacts,
        quality_signals: None,
    })
}

fn current_family_publication_proofs(
    reference: ReadyCandidateReference,
    algorithms: &BTreeMap<String, String>,
) -> Result<(BTreeMap<String, FamilyPublicationProof>, String)> {
    let mut families = reference
        .core_family_receipt_identities
        .into_iter()
        .map(|(family, receipt_identity)| {
            let algorithm_version = algorithms
                .get(&family)
                .cloned()
                .with_context(|| format!("candidate family {family} has no algorithm version"))?;
            Ok((
                family,
                FamilyPublicationProof {
                    receipt_identity,
                    algorithm_version,
                },
            ))
        })
        .collect::<Result<BTreeMap<_, _>>>()?;
    families.insert(
        "patrol".to_string(),
        FamilyPublicationProof {
            receipt_identity: reference.patrol_receipt_identity,
            algorithm_version: crate::patrol::algorithm_version().to_string(),
        },
    );
    Ok((families, reference.ready_receipt_sha256))
}

fn current_wiki_publication_proof(
    data_dir: &Path,
    output_dir: &Path,
    registry: &LifecycleRegistry,
    wiki: &str,
) -> Result<WikiPublicationProof> {
    let Some(candidate_relative) = active_candidate_relative(output_dir, wiki)? else {
        return legacy_wiki_publication_proof(data_dir, output_dir, registry, wiki);
    };
    let candidate_dir = output_dir.join(&candidate_relative);
    let ready: ReadyWikiCandidate = read_json(&candidate_dir.join("ready.json"))?;
    let ready = authoritative_ready_candidate(&candidate_dir, &ready)?;
    ensure!(ready.wiki == wiki, "active candidate ready wiki mismatch");
    validate_ready_candidate(data_dir, &candidate_dir, &ready)?;
    ensure!(
        storage::current_snapshot_version(data_dir, wiki)?.as_deref()
            == Some(ready.snapshot.as_str()),
        "active candidate and snapshot pointer disagree for {wiki}"
    );
    let reference = ready_candidate_reference(data_dir, output_dir, &candidate_dir, &ready);
    let algorithms =
        crate::compute::family_receipt_algorithms(wiki, &ready.snapshot, data_dir, &candidate_dir);
    let (families, ready_receipt_sha256) = match (reference, algorithms) {
        (Ok(reference), Ok(algorithms)) => {
            current_family_publication_proofs(reference, &algorithms)?
        }
        (Err(error), _) | (_, Err(error)) => {
            warn!(
                wiki,
                path = %candidate_dir.display(),
                error = %format!("{error:#}"),
                "composing active publication proof from artifact receipts"
            );
            let families = artifact_backed_family_proofs(&candidate_dir, &ready.artifacts)?;
            let (_, ready_receipt_sha256) =
                storage::sha256_file(&candidate_dir.join("ready.json"))?;
            (families, ready_receipt_sha256)
        }
    };
    let quality_signals = ready.quality_signals.clone();
    let retention_source_ready_sha256 = ready
        .migrated_from_retained_candidate
        .as_ref()
        .map(|migration| migration.source_ready_sha256.clone());
    let mut artifacts = BTreeMap::new();
    for artifact in ready.artifacts {
        let metric = prepared_metric_name(&artifact)?;
        ensure!(
            artifacts.insert(metric, artifact).is_none(),
            "ready candidate contains a duplicate metric"
        );
    }
    ensure!(
        artifacts.keys().cloned().collect::<BTreeSet<_>>()
            == expected_metrics_for_wiki(registry, wiki)?,
        "ready candidate metric set is incomplete or stale for {wiki}"
    );
    Ok(WikiPublicationProof {
        snapshot: ready.snapshot,
        candidate_run_id: ready.run_id,
        candidate_relative,
        ready_receipt_sha256,
        retention_source_ready_sha256,
        families,
        artifacts,
        quality_signals,
    })
}

fn current_publication_proofs(
    data_dir: &Path,
    output_dir: &Path,
    registry: &LifecycleRegistry,
) -> Result<BTreeMap<String, WikiPublicationProof>> {
    let published = registry
        .wikis
        .iter()
        .filter(|(_, lifecycle)| lifecycle.publication == "published")
        .map(|(wiki, _)| wiki)
        .collect::<Vec<_>>();
    crate::in_parallel::map_in_order(&published, READY_CHECK_WORKERS, |wiki| {
        let proof = current_wiki_publication_proof(data_dir, output_dir, registry, wiki)?;
        Ok((wiki.to_string(), proof))
    })
    .into_iter()
    .collect()
}

fn derive_publication_change_plan(
    run_id: &str,
    current: &BTreeMap<String, WikiPublicationProof>,
    previous: Option<&BTreeMap<String, WikiPublicationProof>>,
) -> PublicationChangePlan {
    let mut changed = Vec::new();
    let mut reused = Vec::new();
    for (wiki, proof) in current {
        for (family, family_proof) in &proof.families {
            let item = PublicationChange {
                wiki: wiki.clone(),
                family: family.clone(),
            };
            if previous
                .and_then(|proofs| proofs.get(wiki))
                .is_some_and(|prior| {
                    prior.families.get(family) == Some(family_proof)
                        || prior.matches_retained_family(
                            &proof.ready_receipt_sha256,
                            family,
                            &family_proof.receipt_identity,
                        )
                })
            {
                reused.push(item);
            } else {
                changed.push(item);
            }
        }
    }
    PublicationChangePlan {
        schema_version: 1,
        run_id: run_id.to_string(),
        changed,
        reused,
    }
}

/// Re-read the active publication proofs on a schedule without publishing.
/// This is intentionally a separate gate from the normal publication path: a
/// same-snapshot rerun must make silent value drift loud even when no new
/// candidate was submitted.
pub(crate) fn fingerprint_check(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    report_path: Option<&Path>,
) -> Result<FingerprintDriftReport> {
    let gate: GateReceipt = read_json(&output_dir.join(RECEIPT_FILE))
        .context("same-snapshot fingerprint check requires a publication gate")?;
    let registry = load_lifecycle(lifecycle_path)?;
    let current = current_publication_proofs(data_dir, output_dir, &registry)?;
    let snapshots = current
        .iter()
        .map(|(wiki, proof)| (wiki.clone(), proof.snapshot.clone()))
        .collect::<BTreeMap<_, _>>();
    // The gate's selected_snapshot_versions contains only refreshed managed
    // wikis; paused/imported wikis are still covered by wiki_proofs. Compare
    // against that complete proof set so a paused wiki cannot turn every
    // scheduled check into a permanently deferred result.
    let gate_snapshots = gate
        .wiki_proofs
        .iter()
        .map(|(wiki, proof)| (wiki.clone(), proof.snapshot.clone()))
        .collect::<BTreeMap<_, _>>();
    let same_snapshot = !gate_snapshots.is_empty() && snapshots == gate_snapshots;
    let mut drift = if same_snapshot {
        stable_version_value_drift_messages(&current, Some(&gate.wiki_proofs))
    } else {
        Vec::new()
    };
    if !same_snapshot {
        drift.push("published snapshot selection changed; fingerprint rerun deferred until the new publication gate is established".to_string());
    }
    let status = if !same_snapshot {
        "snapshot_changed"
    } else if drift.is_empty() {
        "ok"
    } else {
        "drift_detected"
    };
    let report = FingerprintDriftReport {
        schema_version: 1,
        checked_at_unix: now_unix()?,
        publication_run_id: gate.run_id,
        same_snapshot,
        selected_snapshot_versions: snapshots,
        drift,
        status: status.to_string(),
    };
    let alert_path = output_dir.join("fingerprint-drift-alert.json");
    atomic_json(&alert_path, &report)?;
    if let Some(path) = report_path {
        atomic_json(path, &report)?;
    }
    ensure!(
        report.status != "drift_detected",
        "same-snapshot value fingerprint drift detected: {}",
        report.drift.join("; ")
    );
    Ok(report)
}

fn ready_from_reference(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
    reference: &ReadyCandidateReference,
) -> Result<(ReadyWikiCandidate, PathBuf)> {
    let candidate_dir = output_dir.join(&reference.candidate_relative);
    ensure!(
        candidate_dir
            == output_dir
                .join("_candidates")
                .join(wiki)
                .join(&reference.snapshot)
                .join(&reference.run_id),
        "ready index candidate path does not match its identity"
    );
    let ready_path = candidate_dir.join("ready.json");
    let (_, observed_sha256) = storage::sha256_file(&ready_path)?;
    ensure!(
        observed_sha256 == reference.ready_receipt_sha256,
        "ready index receipt identity changed"
    );
    let ready: ReadyWikiCandidate = read_json(&ready_path)?;
    ensure!(ready.wiki == wiki, "ready index wiki mismatch");
    validate_ready_candidate_metadata(data_dir, &candidate_dir, &ready)?;
    ensure!(
        resilient_ready_candidate_reference(data_dir, output_dir, &candidate_dir, &ready)?
            == *reference,
        "ready index fields do not match the candidate receipt"
    );
    Ok((ready, candidate_dir))
}

fn active_ready_reference(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
) -> Result<Option<ReadyCandidateReference>> {
    let Some(relative) = active_candidate_relative(output_dir, wiki)? else {
        return Ok(None);
    };
    let candidate_dir = output_dir.join(relative);
    let ready: ReadyWikiCandidate = read_json(&candidate_dir.join("ready.json"))?;
    validate_ready_candidate_metadata(data_dir, &candidate_dir, &ready)?;
    match ready_candidate_reference(data_dir, output_dir, &candidate_dir, &ready) {
        Ok(reference) => Ok(Some(reference)),
        Err(error) => {
            warn!(
                wiki,
                path = %candidate_dir.display(),
                error = %format!("{error:#}"),
                "composing active ready reference from artifact receipts"
            );
            artifact_backed_ready_candidate_reference(output_dir, &candidate_dir, &ready).map(Some)
        }
    }
}

fn write_ready_index(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
    newest: &(ReadyWikiCandidate, PathBuf),
) -> Result<()> {
    let newest_valid_ready =
        resilient_ready_candidate_reference(data_dir, output_dir, &newest.1, &newest.0)?;
    let index = ReadyCandidateIndex {
        schema_version: READY_INDEX_SCHEMA_VERSION,
        wiki: wiki.to_string(),
        newest_valid_ready,
        active_published: active_ready_reference(data_dir, output_dir, wiki)?,
        updated_at_unix: now_unix()?,
    };
    atomic_json(&ready_index_path(output_dir, wiki), &index)
}

fn discover_latest_ready_candidate(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
) -> Result<Option<(ReadyWikiCandidate, PathBuf)>> {
    let root = output_dir.join("_candidates").join(wiki);
    if !root.is_dir() {
        return Ok(None);
    }
    let mut candidates = Vec::new();
    let mut invalid_candidates = 0_u64;
    let mut last_error = None;
    for snapshot_entry in fs::read_dir(&root)? {
        let snapshot_dir = snapshot_entry?.path();
        if !snapshot_dir.is_dir() {
            continue;
        }
        for run_entry in fs::read_dir(&snapshot_dir)? {
            let candidate_dir = run_entry?.path();
            let ready_path = candidate_dir.join("ready.json");
            if !ready_path.is_file() {
                continue;
            }
            let candidate = (|| -> Result<(
                ReadyWikiCandidate,
                PathBuf,
                crate::generation_lifecycle::GenerationRecord,
            )> {
                let ready: ReadyWikiCandidate = read_json(&ready_path)?;
                ensure!(ready.wiki == wiki, "ready candidate wiki mismatch");
                validate_ready_candidate_metadata(data_dir, &candidate_dir, &ready)?;
                let state = reconcile_ready_generation_state(output_dir, &ready)?;
                resilient_ready_candidate_reference(data_dir, output_dir, &candidate_dir, &ready)?;
                Ok((ready, candidate_dir.clone(), state))
            })();
            match candidate {
                Ok(candidate) => {
                    if matches!(candidate.2.state, GState::Superseded | GState::Retired) {
                        continue;
                    }
                    candidates.push((candidate.0, candidate.1));
                }
                Err(error) => {
                    invalid_candidates += 1;
                    last_error = Some(format!("{error:#}"));
                    warn!(
                        wiki,
                        path = %candidate_dir.display(),
                        error = %format!("{error:#}"),
                        "ignoring unauthenticated ready candidate during index recovery"
                    );
                }
            }
        }
    }
    ensure!(
        !candidates.is_empty() || invalid_candidates == 0,
        "no authenticated ready candidate found for {wiki}; rejected {invalid_candidates}: {}",
        last_error.as_deref().unwrap_or("unknown candidate error")
    );
    candidates.sort_by_key(|(ready, _)| {
        (
            ready.snapshot.clone(),
            ready.ready_at_unix,
            ready.run_id.clone(),
        )
    });
    Ok(candidates.pop())
}

fn indexed_latest_ready_candidate(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
) -> Result<Option<(ReadyWikiCandidate, PathBuf)>> {
    lookup_ready_candidate(data_dir, output_dir, wiki, None)
}

fn lookup_ready_candidate(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
    reusable: Option<&Path>,
) -> Result<Option<(ReadyWikiCandidate, PathBuf)>> {
    let path = ready_index_path(output_dir, wiki);
    let indexed = (|| -> Result<Option<(ReadyWikiCandidate, PathBuf)>> {
        let index: ReadyCandidateIndex = read_json(&path)?;
        ensure!(
            index.schema_version == READY_INDEX_SCHEMA_VERSION && index.wiki == wiki,
            "unsupported ready index identity"
        );
        let newest = ready_from_reference(data_dir, output_dir, wiki, &index.newest_valid_ready)?;
        let newest_state = reconcile_ready_generation_state(output_dir, &newest.0)?;
        ensure!(
            !matches!(newest_state.state, GState::Superseded | GState::Retired),
            "ready index points to a retired candidate"
        );
        let observed_active = active_ready_reference(data_dir, output_dir, wiki)?;
        ensure!(
            observed_active == index.active_published,
            "ready index active candidate is stale"
        );
        // A crash between writing ready.json and replacing the index can
        // leave a valid older reference. Rediscover and authenticate the
        // newest candidate before accepting a no-op or rejecting a downgrade.
        ensure!(
            reusable.is_none_or(|dir| dir == newest.1),
            "ready index does not match the reusable candidate"
        );
        Ok(Some(newest))
    })();
    if path.is_file() {
        match indexed {
            Ok(candidate) => return Ok(candidate),
            Err(error) => {
                warn!(wiki, path = %path.display(), error = %format!("{error:#}"), "rebuilding invalid ready index")
            }
        }
    }
    let discovered = discover_latest_ready_candidate(data_dir, output_dir, wiki)?;
    if let Some(candidate) = &discovered {
        write_ready_index(data_dir, output_dir, wiki, candidate)?;
    }
    Ok(discovered)
}

/// How many languages to authenticate at once. Each one reads dozens of small
/// files over the network and hardly computes.
const READY_CHECK_WORKERS: usize = 8;

fn latest_ready_candidates(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
) -> Result<Vec<(ReadyWikiCandidate, PathBuf)>> {
    let registry = load_lifecycle(lifecycle_path)?;
    let wikis = registry
        .wikis
        .into_iter()
        .filter(|(_, lifecycle)| {
            lifecycle.publication == "published"
                && matches!(lifecycle.refresh.as_str(), "scheduled" | "manual")
        })
        .map(|(wiki, _)| wiki)
        .collect::<Vec<_>>();
    let candidates = crate::in_parallel::map_in_order(&wikis, READY_CHECK_WORKERS, |wiki| {
        indexed_latest_ready_candidate(data_dir, output_dir, wiki)
    });
    let mut selected = Vec::new();
    for (wiki, candidate) in wikis.iter().zip(candidates) {
        let Some(candidate) = candidate? else {
            continue;
        };
        let current = storage::current_snapshot_version(data_dir, wiki)?;
        ensure!(
            current
                .as_deref()
                .is_none_or(|value| candidate.0.snapshot.as_str() >= value),
            "ready candidate would downgrade {wiki}"
        );
        selected.push(candidate);
    }
    Ok(selected)
}

#[derive(Serialize)]
struct PublicationNoOpDigestSeed {
    active_ready_receipt_identities: Vec<String>,
    lifecycle_sha256: String,
    merge_algorithm_versions: Vec<String>,
    publication_contract_version: String,
    site_source_fingerprint: String,
}

fn configured_site_dir() -> PathBuf {
    std::env::var_os("WIKI_ECON_SITE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("site"))
}

fn preflight_site_source_dir(site_dist_dir: &Path, configured: Option<PathBuf>) -> PathBuf {
    configured.unwrap_or_else(|| {
        site_dist_dir
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("site"))
    })
}

/// What one published language adds to the no-op digest.
enum ActiveIdentity {
    /// Neither refreshed nor active: it has no part in the digest.
    Unmanaged,
    /// A newer candidate waits, so the publication is not a no-op.
    NotNewest,
    Active(String),
}

fn active_identity(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
    lifecycle: &LifecycleWiki,
    require_newest_active: bool,
) -> Result<ActiveIdentity> {
    let Some(active_relative) = active_candidate_relative(output_dir, wiki)? else {
        if !matches!(lifecycle.refresh.as_str(), "scheduled" | "manual") {
            return Ok(ActiveIdentity::Unmanaged);
        }
        if require_newest_active {
            return Ok(ActiveIdentity::NotNewest);
        }
        let snapshot = storage::current_snapshot_version(data_dir, wiki)?
            .with_context(|| format!("managed wiki {wiki} has no selected snapshot"))?;
        return Ok(ActiveIdentity::Active(format!("legacy:{wiki}={snapshot}")));
    };
    let active_dir = output_dir.join(&active_relative);
    let ready: ReadyWikiCandidate = read_json(&active_dir.join("ready.json"))?;
    validate_ready_candidate_metadata(data_dir, &active_dir, &ready)?;
    ensure!(
        storage::current_snapshot_version(data_dir, wiki)?.as_deref()
            == Some(ready.snapshot.as_str()),
        "active ready candidate and snapshot pointer disagree for {wiki}"
    );
    if require_newest_active {
        let (newest, newest_dir) = indexed_latest_ready_candidate(data_dir, output_dir, wiki)?
            .context("active candidate has no indexed ready receipt")?;
        if newest_dir != active_dir
            || newest.snapshot != ready.snapshot
            || newest.run_id != ready.run_id
        {
            return Ok(ActiveIdentity::NotNewest);
        }
    }
    let reference = active_ready_reference(data_dir, output_dir, wiki)?
        .context("active candidate has no authenticated ready reference")?;
    ensure!(
        reference.candidate_relative == active_relative,
        "active ready reference path changed while composing publication digest"
    );
    Ok(ActiveIdentity::Active(format!(
        "{wiki}={}",
        reference.ready_receipt_sha256
    )))
}

fn publication_noop_digest(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    require_newest_active: bool,
) -> Result<Option<String>> {
    publication_noop_digest_for_site(
        data_dir,
        output_dir,
        lifecycle_path,
        require_newest_active,
        &configured_site_dir(),
    )
}

fn publication_noop_digest_for_site(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    require_newest_active: bool,
    site_dir: &Path,
) -> Result<Option<String>> {
    let registry = load_lifecycle(lifecycle_path)?;
    let published = registry
        .wikis
        .iter()
        .filter(|(_, lifecycle)| lifecycle.publication == "published")
        .collect::<Vec<_>>();
    let observed =
        crate::in_parallel::map_in_order(&published, READY_CHECK_WORKERS, |(wiki, lifecycle)| {
            active_identity(data_dir, output_dir, wiki, lifecycle, require_newest_active)
        });
    let mut identities = Vec::new();
    for identity in observed {
        match identity? {
            ActiveIdentity::Unmanaged => {}
            ActiveIdentity::NotNewest => return Ok(None),
            ActiveIdentity::Active(identity) => identities.push(identity),
        }
    }
    identities.sort();
    let (_, lifecycle_sha256) = storage::sha256_file(lifecycle_path)?;
    let seed = PublicationNoOpDigestSeed {
        active_ready_receipt_identities: identities,
        lifecycle_sha256,
        merge_algorithm_versions: vec![crate::merge::MERGE_ALGORITHM_VERSION.to_string()],
        publication_contract_version: PUBLICATION_CONTRACT_VERSION.to_string(),
        site_source_fingerprint: crate::fingerprint::site_source_fingerprint(site_dir)?,
    };
    let bytes =
        serde_json::to_vec(&seed).expect("publication no-op digest seed is always serializable");
    Ok(Some(hex::encode(Sha256::digest(bytes))))
}

fn record_publication_noop(output_dir: &Path, run_id: &str) -> Result<()> {
    let path = selection_path(output_dir, run_id)?;
    let transaction_dir = path
        .parent()
        .context("publication no-op has no transaction directory")?;
    ensure!(
        !transaction_dir.exists(),
        "publication transaction already exists"
    );
    atomic_json(
        &path,
        &PublicationSelection {
            schema_version: 1,
            run_id: run_id.to_string(),
            state: "no_op".to_string(),
            entries: Vec::new(),
        },
    )
}

fn publication_is_immediate_noop(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
) -> Result<bool> {
    let Some(digest) = publication_noop_digest(data_dir, output_dir, lifecycle_path, true)? else {
        return Ok(false);
    };
    let gate: GateReceipt = match read_json(&output_dir.join(RECEIPT_FILE)) {
        Ok(gate) => gate,
        Err(error) => {
            warn!(error = %format!("{error:#}"), "publication receipt cannot authorize a no-op");
            return Ok(false);
        }
    };
    let candidate: Candidate = match read_json(&output_dir.join(CANDIDATE_FILE)) {
        Ok(candidate) => candidate,
        Err(error) => {
            warn!(error = %format!("{error:#}"), "publication candidate cannot authorize a no-op");
            return Ok(false);
        }
    };
    let artifact_metadata_matches = gate.artifacts.iter().all(|artifact| {
        fs::metadata(output_dir.join(&artifact.name))
            .ok()
            .filter(|metadata| metadata.is_file() && metadata.len() == artifact.bytes)
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .is_some_and(|modified| {
                modified.as_secs() == artifact.modified_secs
                    && modified.subsec_nanos() == artifact.modified_nanos
            })
    });
    Ok(gate.schema_version == 8
        && gate.publication_noop_digest == digest
        && gate.run_id == candidate.run_id
        && gate.artifacts == candidate.artifacts
        && artifact_metadata_matches)
}

fn selection_path(output_dir: &Path, run_id: &str) -> Result<PathBuf> {
    ensure!(
        valid_component(run_id),
        "unsafe publication selection run ID"
    );
    Ok(output_dir
        .join("_publication_transactions")
        .join(run_id)
        .join("selection.json"))
}

fn publication_transaction_run_ids(output_dir: &Path) -> Result<Vec<String>> {
    let root = output_dir.join("_publication_transactions");
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let mut run_ids = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let run_id = entry.file_name().to_string_lossy().into_owned();
        if file_type.is_dir()
            && valid_component(&run_id)
            && entry.path().join("selection.json").is_file()
        {
            run_ids.push(run_id);
        }
    }
    run_ids.sort();
    Ok(run_ids)
}

fn empty_recovery_evidence() -> PublicationRecoveryEvidence {
    PublicationRecoveryEvidence {
        selected_candidates: 0,
        live_candidate_matches: 0,
        superseded_candidate_matches: 0,
        snapshot_pointer_matches: 0,
        candidate_artifacts_valid: false,
        selected_candidates_recoverable: false,
        current_gate_valid: false,
        current_gate_run_id: None,
        current_gate_covers_selection: false,
        current_site_matches_gate: false,
        current_site_receipt_valid: false,
        backups_recoverable: false,
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct CommittedCandidateEdge {
    wiki: String,
    candidate_relative: String,
    previous_candidate_relative: String,
    publication_run_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct RecoveryCandidateLineage {
    live_candidate_relative: String,
    live_snapshot: String,
    rollback_candidate_relative: Option<String>,
    superseding_run_ids: Vec<String>,
}

impl RecoveryCandidateLineage {
    fn selected_is_live(&self) -> bool {
        self.superseding_run_ids.is_empty()
    }
}

fn committed_candidate_edges_after(
    output_dir: &Path,
    journal_modified: u128,
) -> Result<Vec<CommittedCandidateEdge>> {
    let mut edges = Vec::new();
    for later_run_id in publication_transaction_run_ids(output_dir)? {
        let later_path = selection_path(output_dir, &later_run_id)?;
        if modified_unix_nanos(&later_path)? <= journal_modified {
            continue;
        }
        let later: PublicationSelection = read_json(&later_path)?;
        validate_publication_selection(output_dir, &later_run_id, &later)?;
        if later.state != "committed" {
            continue;
        }
        for entry in later.entries {
            let Some(previous_candidate_relative) = entry.previous_candidate_relative else {
                continue;
            };
            edges.push(CommittedCandidateEdge {
                wiki: entry.wiki,
                candidate_relative: entry.candidate_relative,
                previous_candidate_relative,
                publication_run_id: later.run_id.clone(),
            });
        }
    }
    Ok(edges)
}

fn generation_record_for_candidate(
    output_dir: &Path,
    wiki: &str,
    candidate_relative: &str,
) -> Result<crate::generation_lifecycle::GenerationRecord> {
    let candidate = output_dir.join(candidate_relative);
    let (snapshot, run_id) = candidate_identity(&candidate)
        .context("recovery candidate has no valid generation identity")?;
    crate::generation_lifecycle::load(output_dir, wiki, snapshot, run_id)?
        .context("recovery candidate has no generation state")
}

fn transition_was_recorded(
    record: &crate::generation_lifecycle::GenerationRecord,
    state: GState,
    publication_run_id: &str,
) -> bool {
    record.history.iter().any(|transition| {
        transition.state == state
            && transition.publication_run_id.as_deref() == Some(publication_run_id)
    })
}

fn prove_recovery_candidate_lineage(
    output_dir: &Path,
    entry: &SelectionEntry,
    edges: &[CommittedCandidateEdge],
) -> Result<RecoveryCandidateLineage> {
    let live_candidate_relative = active_candidate_relative(output_dir, &entry.wiki)?
        .with_context(|| format!("{} has no qualified live candidate", entry.wiki))?;
    if live_candidate_relative == entry.candidate_relative {
        return Ok(RecoveryCandidateLineage {
            live_candidate_relative,
            live_snapshot: entry.snapshot.clone(),
            rollback_candidate_relative: entry.previous_candidate_relative.clone(),
            superseding_run_ids: Vec::new(),
        });
    }

    let mut cursor = live_candidate_relative.clone();
    let mut rollback_candidate_relative = None;
    let mut superseding_run_ids = Vec::new();
    let mut visited = BTreeSet::new();
    while cursor != entry.candidate_relative {
        ensure!(
            visited.insert(cursor.clone()),
            "committed candidate lineage contains a cycle"
        );
        let matching = edges
            .iter()
            .filter(|edge| edge.wiki == entry.wiki && edge.candidate_relative == cursor)
            .collect::<Vec<_>>();
        let predecessor_count = matching.len();
        ensure!(
            predecessor_count == 1,
            "{} has {predecessor_count} committed predecessors for candidate {cursor}",
            entry.wiki
        );
        let edge = matching[0];
        if rollback_candidate_relative.is_none() {
            rollback_candidate_relative = Some(edge.previous_candidate_relative.clone());
        }
        superseding_run_ids.push(edge.publication_run_id.clone());
        cursor.clone_from(&edge.previous_candidate_relative);
    }
    superseding_run_ids.reverse();

    let first_publication = superseding_run_ids
        .first()
        .context("superseded lineage has no first publication")?;
    let selected =
        generation_record_for_candidate(output_dir, &entry.wiki, &entry.candidate_relative)?;
    ensure!(
        matches!(selected.state, GState::Superseded | GState::Retired)
            && transition_was_recorded(&selected, GState::Superseded, first_publication),
        "selected candidate is not linked to its first committed superseding publication"
    );

    let final_publication = superseding_run_ids
        .last()
        .context("superseded lineage has no final publication")?;
    let live = generation_record_for_candidate(output_dir, &entry.wiki, &live_candidate_relative)?;
    ensure!(
        live.state == GState::Published
            && transition_was_recorded(&live, GState::Published, final_publication),
        "live candidate is not linked to the final committed publication"
    );
    let ready: ReadyWikiCandidate =
        read_json(&output_dir.join(&live_candidate_relative).join("ready.json"))?;
    ensure!(
        ready.wiki == entry.wiki,
        "live ready candidate wiki mismatch"
    );

    Ok(RecoveryCandidateLineage {
        live_candidate_relative,
        live_snapshot: ready.snapshot,
        rollback_candidate_relative,
        superseding_run_ids,
    })
}

fn validate_publication_selection(
    output_dir: &Path,
    expected_run_id: &str,
    selection: &PublicationSelection,
) -> Result<()> {
    ensure!(
        selection.schema_version == 1,
        "unsupported publication selection schema"
    );
    ensure!(
        selection.run_id == expected_run_id && valid_component(&selection.run_id),
        "publication selection run identity mismatch"
    );
    ensure!(
        matches!(
            selection.state.as_str(),
            "activating"
                | "selected"
                | "committing"
                | "committed"
                | "rolled_back"
                | "no_op"
                | "reconciled"
        ),
        "unsupported publication selection state {}",
        selection.state
    );
    let mut wikis = BTreeSet::new();
    for entry in &selection.entries {
        ensure!(
            wikis.insert(&entry.wiki),
            "duplicate selected wiki {}",
            entry.wiki
        );
        ensure!(
            valid_component(&entry.wiki),
            "unsafe selected wiki identity"
        );
        storage::validate_snapshot_version(&entry.snapshot)?;
        let candidate = output_dir.join(&entry.candidate_relative);
        let expected = wiki_candidate_dir(
            output_dir,
            &entry.wiki,
            &entry.snapshot,
            candidate
                .file_name()
                .and_then(|value| value.to_str())
                .context("selected candidate has no valid run identity")?,
        )?;
        ensure!(
            candidate == expected,
            "selected candidate path does not match its identity"
        );
        if let Some(previous) = entry.previous_candidate_relative.as_deref() {
            let previous = output_dir.join(previous);
            let (snapshot, run_id) = candidate_identity(&previous)
                .context("previous candidate path has no valid identity")?;
            ensure!(
                previous == wiki_candidate_dir(output_dir, &entry.wiki, snapshot, run_id)?,
                "previous candidate path does not match its wiki"
            );
        }
        if let Some(backup) = entry.backup_relative.as_deref() {
            ensure!(
                output_dir.join(backup)
                    == output_dir
                        .join("_publication_transactions")
                        .join(expected_run_id)
                        .join("backups")
                        .join(&entry.wiki),
                "publication backup path does not match its transaction"
            );
        }
    }
    Ok(())
}

fn modified_unix_nanos(path: &Path) -> Result<u128> {
    Ok(fs::metadata(path)?
        .modified()?
        .duration_since(UNIX_EPOCH)
        .context("publication recovery artifact has a pre-epoch modification time")?
        .as_nanos())
}

fn backups_recoverable(
    data_dir: &Path,
    output_dir: &Path,
    selection: &PublicationSelection,
) -> Result<bool> {
    for entry in &selection.entries {
        let active = output_dir.join(&entry.wiki);
        let selected_target = PathBuf::from(&entry.candidate_relative).join(&entry.wiki);
        let active_target = active_candidate_target(output_dir, &entry.wiki)?;
        let selected_is_live = active_target.as_ref() == Some(&selected_target);
        let previous_is_live = entry.previous_candidate_relative.as_deref().map_or_else(
            || !active.is_symlink() && active.is_dir(),
            |previous| active_target.as_ref() == Some(&PathBuf::from(previous).join(&entry.wiki)),
        );
        let Some(backup) = entry.backup_relative.as_deref() else {
            continue;
        };
        let backup = output_dir.join(backup);
        if !(backup.exists()
            || backup.is_symlink()
            || (!selected_is_live && previous_is_live)
            || (selected_is_live && previous_candidate_recoverable(data_dir, output_dir, entry)))
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn selected_candidates_recoverable(
    data_dir: &Path,
    output_dir: &Path,
    selection: &PublicationSelection,
) -> bool {
    selection.entries.iter().all(|entry| {
        let candidate = output_dir.join(&entry.candidate_relative);
        read_json::<ReadyWikiCandidate>(&candidate.join("ready.json"))
            .and_then(|ready| {
                ensure!(
                    ready.wiki == entry.wiki && ready.snapshot == entry.snapshot,
                    "selected ready candidate identity does not match its journal"
                );
                validate_ready_candidate(data_dir, &candidate, &ready)
            })
            .is_ok()
    })
}

fn previous_candidate_recoverable(
    data_dir: &Path,
    output_dir: &Path,
    entry: &SelectionEntry,
) -> bool {
    let (Some(previous), Some(previous_snapshot)) = (
        entry.previous_candidate_relative.as_deref(),
        entry.previous_snapshot.as_deref(),
    ) else {
        return false;
    };
    let candidate = output_dir.join(previous);
    read_json::<ReadyWikiCandidate>(&candidate.join("ready.json"))
        .and_then(|ready| {
            ensure!(
                ready.wiki == entry.wiki && ready.snapshot == previous_snapshot,
                "previous ready candidate identity does not match its journal"
            );
            // Candidate validation already requires either the complete input
            // generation or a receipt that explicitly authorizes this exact
            // ready.json after redownloadable inputs were purged. Requiring a
            // physical manifest here as well made retention-compliant rollback
            // generations impossible to restore.
            validate_ready_candidate(data_dir, &candidate, &ready)
        })
        .is_ok()
}

fn audit_publication_transaction(
    data_dir: &Path,
    output_dir: &Path,
    site_dist_dir: &Path,
    run_id: &str,
) -> PublicationRecoveryTransaction {
    let path = match selection_path(output_dir, run_id) {
        Ok(path) => path,
        Err(error) => {
            return PublicationRecoveryTransaction {
                schema_version: 1,
                run_id: run_id.to_string(),
                journal_state: None,
                classification: PublicationRecoveryClassification::Ambiguous,
                reasons: vec![format!("unsafe transaction identity: {error:#}")],
                evidence: empty_recovery_evidence(),
            };
        }
    };
    let selection: PublicationSelection = match read_json(&path) {
        Ok(selection) => selection,
        Err(error) => {
            return PublicationRecoveryTransaction {
                schema_version: 1,
                run_id: run_id.to_string(),
                journal_state: None,
                classification: PublicationRecoveryClassification::Ambiguous,
                reasons: vec![format!("selection journal is invalid: {error:#}")],
                evidence: empty_recovery_evidence(),
            };
        }
    };
    let mut report = PublicationRecoveryTransaction {
        schema_version: 1,
        run_id: run_id.to_string(),
        journal_state: Some(selection.state.clone()),
        classification: PublicationRecoveryClassification::Ambiguous,
        reasons: Vec::new(),
        evidence: PublicationRecoveryEvidence {
            selected_candidates: selection.entries.len(),
            ..empty_recovery_evidence()
        },
    };
    if let Err(error) = validate_publication_selection(output_dir, run_id, &selection) {
        report
            .reasons
            .push(format!("selection validation failed: {error:#}"));
        return report;
    }
    report.classification = match selection.state.as_str() {
        "committed" => PublicationRecoveryClassification::Committed,
        "rolled_back" => PublicationRecoveryClassification::RolledBack,
        "no_op" => PublicationRecoveryClassification::NoOp,
        "reconciled" => PublicationRecoveryClassification::Reconciled,
        _ => PublicationRecoveryClassification::Ambiguous,
    };
    if !matches!(
        selection.state.as_str(),
        "activating" | "selected" | "committing"
    ) {
        report.reasons.push("transaction is terminal".to_string());
        return report;
    }

    let journal_modified = modified_unix_nanos(&path).ok();
    let committed_edges = journal_modified
        .map(|modified| committed_candidate_edges_after(output_dir, modified))
        .transpose();
    let (committed_edges, committed_edges_error) = match committed_edges {
        Ok(edges) => (edges.unwrap_or_default(), None),
        Err(error) => (Vec::new(), Some(format!("{error:#}"))),
    };
    let mut candidate_artifacts_valid = true;
    let mut effective_snapshots = BTreeMap::new();
    for entry in &selection.entries {
        let candidate = output_dir.join(&entry.candidate_relative);
        let lineage = prove_recovery_candidate_lineage(output_dir, entry, &committed_edges);
        match lineage {
            Ok(lineage) => {
                if lineage.selected_is_live() {
                    let validation = read_json::<ReadyWikiCandidate>(&candidate.join("ready.json"))
                        .and_then(|ready| {
                            ensure!(
                                ready.wiki == entry.wiki
                                    && ready.snapshot == entry.snapshot
                                    && candidate_identity(&candidate).map(|identity| identity.1)
                                        == Some(ready.run_id.as_str()),
                                "ready candidate identity does not match selection"
                            );
                            validate_ready_candidate(data_dir, &candidate, &ready)
                        });
                    if let Err(error) = validation {
                        candidate_artifacts_valid = false;
                        report.reasons.push(format!(
                            "selected candidate {}/{} is invalid: {error:#}",
                            entry.wiki, entry.snapshot
                        ));
                    }
                    report.evidence.live_candidate_matches += 1;
                } else {
                    report.evidence.superseded_candidate_matches += 1;
                }
                if storage::current_snapshot_version(data_dir, &entry.wiki)
                    .ok()
                    .flatten()
                    .as_deref()
                    == Some(lineage.live_snapshot.as_str())
                {
                    report.evidence.snapshot_pointer_matches += 1;
                }
                effective_snapshots.insert(entry.wiki.clone(), lineage.live_snapshot);
            }
            Err(error) => {
                candidate_artifacts_valid = false;
                let edge_context = committed_edges_error
                    .as_deref()
                    .map(|edge_error| format!("; committed journal scan failed: {edge_error}"))
                    .unwrap_or_default();
                report.reasons.push(format!(
                    "selected candidate {}/{} has no proven live lineage: {error:#}{edge_context}",
                    entry.wiki, entry.snapshot
                ));
            }
        }
    }
    report.evidence.candidate_artifacts_valid = candidate_artifacts_valid;
    report.evidence.backups_recoverable =
        backups_recoverable(data_dir, output_dir, &selection).unwrap_or(false);
    report.evidence.selected_candidates_recoverable =
        selected_candidates_recoverable(data_dir, output_dir, &selection);

    let gate = read_json::<GateReceipt>(&output_dir.join(RECEIPT_FILE)).ok();
    report.evidence.current_gate_run_id = gate.as_ref().map(|gate| gate.run_id.clone());
    report.evidence.current_gate_valid = verify(output_dir, "publication-recovery-audit").is_ok();
    report.evidence.current_gate_covers_selection = gate.as_ref().is_some_and(|gate| {
        effective_snapshots.len() == selection.entries.len()
            && effective_snapshots
                .iter()
                .all(|(wiki, snapshot)| gate.selected_snapshot_versions.get(wiki) == Some(snapshot))
    });
    report.evidence.current_site_matches_gate =
        crate::fingerprint::current_site_matches_publication(output_dir, site_dist_dir)
            .unwrap_or(false);
    report.evidence.current_site_receipt_valid =
        crate::fingerprint::current_site_has_valid_receipt(output_dir, site_dist_dir)
            .unwrap_or(false);

    let all_candidates_accounted = report.evidence.live_candidate_matches
        + report.evidence.superseded_candidate_matches
        == selection.entries.len();
    let all_snapshots_selected =
        report.evidence.snapshot_pointer_matches == selection.entries.len();
    let gate_run_id = gate.as_ref().map(|gate| gate.run_id.as_str());
    let site_receipt_modified = modified_unix_nanos(&output_dir.join("_stages/site.json")).ok();
    let later_gate = gate.as_ref().is_some_and(|gate| {
        gate.run_id != selection.run_id
            && journal_modified
                .zip(site_receipt_modified)
                .is_some_and(|(journal_modified, site_modified)| site_modified > journal_modified)
    });
    let same_gate = gate_run_id == Some(selection.run_id.as_str());
    let publication_proven = report.evidence.current_gate_valid
        && report.evidence.current_gate_covers_selection
        && report.evidence.current_site_matches_gate;

    if candidate_artifacts_valid
        && report.evidence.live_candidate_matches == selection.entries.len()
        && all_snapshots_selected
        && publication_proven
        && same_gate
    {
        report.classification = PublicationRecoveryClassification::NeedsCommit;
        report.reasons.push(
            "selected candidates, gate, and site prove this transaction was published".to_string(),
        );
    } else if candidate_artifacts_valid
        && all_candidates_accounted
        && all_snapshots_selected
        && publication_proven
        && later_gate
    {
        report.classification = PublicationRecoveryClassification::IncorporatedByLaterPublication;
        report.reasons.push(format!(
            "later publication {} incorporated every selected candidate",
            gate_run_id.unwrap_or("unknown")
        ));
    } else {
        let previous_site_is_valid = report.evidence.current_site_receipt_valid
            && gate.as_ref().is_some_and(|gate| {
                (!report.evidence.current_site_matches_gate && gate.run_id == selection.run_id)
                    || (report.evidence.current_site_matches_gate
                        && gate.run_id != selection.run_id
                        && journal_modified.zip(site_receipt_modified).is_some_and(
                            |(journal_modified, site_modified)| site_modified <= journal_modified,
                        ))
            });
        if matches!(selection.state.as_str(), "activating" | "selected")
            && previous_site_is_valid
            && report.evidence.backups_recoverable
        {
            report.classification = PublicationRecoveryClassification::NeedsRollback;
            report.reasons.push(
                "the previous site is still valid and this selection never reached publication"
                    .to_string(),
            );
        } else if matches!(selection.state.as_str(), "activating" | "selected")
            && previous_site_is_valid
            && report.evidence.selected_candidates_recoverable
        {
            report.classification = PublicationRecoveryClassification::NeedsResume;
            report.reasons.push(
                "the previous site is still valid, rollback inputs are unavailable, and every selected candidate is recoverable"
                    .to_string(),
            );
        } else {
            report.reasons.push(
                "filesystem, gate, and site evidence do not prove one safe transition".to_string(),
            );
        }
    }
    report
}

pub(crate) fn audit_publication_recovery(
    data_dir: &Path,
    output_dir: &Path,
    site_dist_dir: &Path,
    run_id: Option<&str>,
) -> PublicationRecoveryReport {
    let run_ids = match run_id {
        Some(run_id) => vec![run_id.to_string()],
        None => match publication_transaction_run_ids(output_dir) {
            Ok(run_ids) => run_ids,
            Err(error) => {
                return PublicationRecoveryReport {
                    schema_version: 1,
                    generated_at_unix: now_unix().unwrap_or(0),
                    repaired: false,
                    site_rebuild_required: false,
                    transactions: vec![PublicationRecoveryTransaction {
                        schema_version: 1,
                        run_id: "transaction-inventory".to_string(),
                        journal_state: None,
                        classification: PublicationRecoveryClassification::Ambiguous,
                        reasons: vec![format!("transaction inventory is unreadable: {error:#}")],
                        evidence: empty_recovery_evidence(),
                    }],
                };
            }
        },
    };
    let transactions = run_ids
        .iter()
        .map(|run_id| audit_publication_transaction(data_dir, output_dir, site_dist_dir, run_id))
        .collect();
    PublicationRecoveryReport {
        schema_version: 1,
        generated_at_unix: now_unix().unwrap_or(0),
        repaired: false,
        site_rebuild_required: false,
        transactions,
    }
}

pub(crate) fn write_publication_recovery_report(
    path: &Path,
    report: &PublicationRecoveryReport,
) -> Result<()> {
    atomic_json(path, report)
}

fn record_candidate_fingerprint_drift(
    wiki: &str,
    reference: &ReadyCandidateReference,
    previous: &WikiPublicationProof,
    artifacts: &[PreparedArtifact],
    candidate_proofs: Result<BTreeMap<String, FamilyPublicationProof>>,
    blockers: &mut Vec<String>,
) {
    let verified = candidate_proofs.and_then(|proofs| {
        let mut metrics = BTreeMap::new();
        for artifact in artifacts {
            ensure!(
                metrics
                    .insert(prepared_metric_name(artifact)?, artifact.clone())
                    .is_none(),
                "duplicate candidate metric"
            );
        }
        Ok((proofs, metrics))
    });
    match verified {
        Ok((candidate_proofs, metrics)) => {
            let drift = stable_version_value_drift_messages(
                &BTreeMap::from([(
                    wiki.to_string(),
                    WikiPublicationProof {
                        snapshot: reference.snapshot.clone(),
                        candidate_run_id: reference.run_id.clone(),
                        candidate_relative: reference.candidate_relative.clone(),
                        ready_receipt_sha256: reference.ready_receipt_sha256.clone(),
                        retention_source_ready_sha256: None,
                        families: candidate_proofs,
                        artifacts: metrics,
                        quality_signals: None,
                    },
                )]),
                Some(&BTreeMap::from([(wiki.to_string(), previous.clone())])),
            );
            blockers.extend(drift);
        }
        Err(error) => blockers.push(format!(
            "{wiki} candidate value fingerprints could not be authenticated: {error:#}"
        )),
    }
}

/// Whether a wiki that is not publishable yet blocks the whole publication or
/// is deferred to the next one.
///
/// Wikimedia cuts every managed wiki's history dump in the same month, so a
/// per-wiki trigger gains nothing on cadence alone. What progressive
/// publication needs is to stop one unready candidate holding back the other
/// fifteen: a measured production run took 9.67h against a 2h schedule, and on
/// 2026-09-29 a single wiki's missing retained receipt failed the whole site.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PublicationPreflightMode {
    /// Any unpublishable wiki blocks publication. The historical behaviour.
    Strict,
    /// Unpublishable wikis are deferred and reported; the rest publish.
    DeferUnavailable,
}

/// Record one wiki's blockers according to the preflight mode.
///
/// Returns true when the wiki contributed any blocker, meaning the caller must
/// skip the rest of this wiki's selection.
fn record_wiki_blockers(
    wiki: &str,
    mode: PublicationPreflightMode,
    wiki_blockers: Vec<String>,
    blockers: &mut Vec<String>,
    deferred: &mut Vec<PublicationDeferral>,
) -> bool {
    if wiki_blockers.is_empty() {
        return false;
    }
    if mode == PublicationPreflightMode::Strict {
        blockers.extend(wiki_blockers);
    } else {
        deferred.push(PublicationDeferral {
            wiki: wiki.to_string(),
            reason: wiki_blockers.join("; "),
        });
    }
    true
}

/// What the preflight reads from disk for one wiki. It only reads, so several
/// wikis can be checked at once; the verdicts are drawn in wiki order.
struct CheckedCandidate {
    index: Result<ReadyCandidateIndex>,
    candidate: Result<(ReadyWikiCandidate, PathBuf)>,
}

fn check_indexed_candidate(data_dir: &Path, output_dir: &Path, wiki: &str) -> CheckedCandidate {
    let index = read_json::<ReadyCandidateIndex>(&ready_index_path(output_dir, wiki));
    let candidate = match &index {
        Ok(index) => ready_from_reference(data_dir, output_dir, wiki, &index.newest_valid_ready),
        Err(_) => Err(anyhow::anyhow!("the ready index is unreadable")),
    };
    CheckedCandidate { index, candidate }
}

pub(crate) fn publication_preflight_with_mode(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    site_dist_dir: &Path,
    mode: PublicationPreflightMode,
) -> Result<PublicationPreflightReport> {
    let registry = load_lifecycle(lifecycle_path)?;
    let gate = read_json::<GateReceipt>(&output_dir.join(RECEIPT_FILE)).ok();
    let recovery = audit_publication_recovery(data_dir, output_dir, site_dist_dir, None);
    let recovery_clean = recovery.transactions.iter().all(|transaction| {
        matches!(
            transaction.classification,
            PublicationRecoveryClassification::Committed
                | PublicationRecoveryClassification::RolledBack
                | PublicationRecoveryClassification::NoOp
                | PublicationRecoveryClassification::Reconciled
        )
    });
    let scrub_state =
        read_json::<crate::artifact_receipt::ScrubStatus>(&output_dir.join("_scrubs/status.json"))
            .map(|status| status.state)
            .unwrap_or_else(|_| "missing".to_string());
    let mut blockers = Vec::new();
    if !recovery_clean {
        blockers.push("publication recovery audit contains a non-terminal transaction".to_string());
    }
    if scrub_state == "failed" {
        blockers.push("the latest published-artifact scrub failed".to_string());
    }
    if gate.is_none() {
        blockers.push("the current publication gate is missing or invalid".to_string());
    }

    let mut changed = Vec::new();
    let mut reused = Vec::new();
    let mut wikis = Vec::new();
    let mut deferred: Vec<PublicationDeferral> = Vec::new();
    let mut merge_contracts = BTreeMap::<MetricId, (String, CandidateMergeContract)>::new();
    let mut incompatible_merge_metrics = BTreeSet::new();
    let refreshed = registry
        .wikis
        .iter()
        .filter(|(_, lifecycle)| {
            lifecycle.publication == "published"
                && matches!(lifecycle.refresh.as_str(), "scheduled" | "manual")
        })
        .map(|(wiki, _)| wiki)
        .collect::<Vec<_>>();
    let mut checked = crate::in_parallel::map_in_order(&refreshed, READY_CHECK_WORKERS, |wiki| {
        check_indexed_candidate(data_dir, output_dir, wiki)
    })
    .into_iter();
    for (wiki, lifecycle) in &registry.wikis {
        if lifecycle.publication != "published" {
            continue;
        }
        // Blockers observed while inspecting this wiki alone. Under
        // `DeferUnavailable` they become a deferral and the loop moves on, so
        // one wiki cannot hold back the rest of the site; under `Strict` they
        // become global blockers, which is the historical behaviour.
        let mut wiki_blockers: Vec<String> = Vec::new();
        let previous = gate
            .as_ref()
            .and_then(|receipt| receipt.wiki_proofs.get(wiki));
        if !matches!(lifecycle.refresh.as_str(), "scheduled" | "manual") {
            let mut reused_families = previous
                .map(|proof| proof.families.keys().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            reused_families.sort();
            reused.extend(reused_families.iter().map(|family| PublicationChange {
                wiki: wiki.clone(),
                family: family.clone(),
            }));
            wikis.push(PublicationPreflightWiki {
                wiki: wiki.clone(),
                published_snapshot: previous.map(|proof| proof.snapshot.clone()),
                candidate_snapshot: None,
                candidate_run_id: None,
                changed_families: Vec::new(),
                reused_families,
            });
            continue;
        }

        let CheckedCandidate { index, candidate } =
            checked.next().context("a refreshed wiki was not checked")?;
        let index = match index {
            Ok(index)
                if index.schema_version == READY_INDEX_SCHEMA_VERSION && index.wiki == *wiki =>
            {
                index
            }
            Ok(_) => {
                wiki_blockers.push(format!("{wiki} ready index has an invalid identity"));
                record_wiki_blockers(
                    wiki,
                    mode,
                    std::mem::take(&mut wiki_blockers),
                    &mut blockers,
                    &mut deferred,
                );
                continue;
            }
            Err(error) => {
                wiki_blockers.push(format!("{wiki} has no readable ready index: {error:#}"));
                record_wiki_blockers(
                    wiki,
                    mode,
                    std::mem::take(&mut wiki_blockers),
                    &mut blockers,
                    &mut deferred,
                );
                continue;
            }
        };
        let reference = &index.newest_valid_ready;
        let (ready, candidate_dir) = match candidate {
            Ok(candidate) => candidate,
            Err(error) => {
                wiki_blockers.push(format!(
                    "{wiki} newest ready candidate failed authentication: {error:#}"
                ));
                record_wiki_blockers(
                    wiki,
                    mode,
                    std::mem::take(&mut wiki_blockers),
                    &mut blockers,
                    &mut deferred,
                );
                continue;
            }
        };
        // A value fingerprint that changed under a stable algorithm_version is
        // an integrity violation, not a readiness problem, so it stays a global
        // blocker under both modes and is never deferred to one wiki. The same
        // applies to a merge contract that conflicts with an earlier wiki's: it
        // is a whole-dataset problem, and deferring it would publish a merged
        // dataset that no single wiki's fix repairs.
        if let Some(previous) = previous.filter(|proof| proof.snapshot == reference.snapshot) {
            record_candidate_fingerprint_drift(
                wiki,
                reference,
                previous,
                &ready.artifacts,
                artifact_backed_family_proofs(&candidate_dir, &ready.artifacts),
                &mut blockers,
            );
        }
        let mut contracts = BTreeMap::new();
        if !collect_ready_candidate_merge_contracts(
            wiki,
            ready_candidate_merge_contracts(&candidate_dir, &ready),
            &mut wiki_blockers,
            &mut contracts,
        ) {
            record_wiki_blockers(
                wiki,
                mode,
                std::mem::take(&mut wiki_blockers),
                &mut blockers,
                &mut deferred,
            );
            continue;
        }
        for (metric, contract) in contracts {
            record_candidate_merge_contract(
                &mut merge_contracts,
                &mut incompatible_merge_metrics,
                &mut blockers,
                wiki,
                metric,
                contract,
            );
        }
        // A snapshot downgrade is a hard integrity violation, not a readiness
        // problem, so it stays a global blocker under both modes: deferring it
        // would keep serving older data silently. The wiki is still walked so
        // the operator can see what it would have reused.
        if previous.is_some_and(|proof| reference.snapshot < proof.snapshot) {
            blockers.push(format!(
                "{wiki} candidate {} would downgrade the published snapshot",
                reference.snapshot
            ));
        }
        let mut candidate_families = reference.core_family_receipt_identities.clone();
        if !reference.patrol_receipt_identity.is_empty() {
            candidate_families.insert(
                "patrol".to_string(),
                reference.patrol_receipt_identity.clone(),
            );
        }
        let mut changed_families = Vec::new();
        let mut reused_families = Vec::new();
        for (family, identity) in candidate_families {
            let item = PublicationChange {
                wiki: wiki.clone(),
                family: family.clone(),
            };
            if previous.is_some_and(|prior| {
                prior
                    .families
                    .get(&family)
                    .is_some_and(|proof| proof.receipt_identity == identity)
                    || prior.matches_retained_family(
                        &reference.ready_receipt_sha256,
                        &family,
                        &identity,
                    )
            }) {
                reused.push(item);
                reused_families.push(family);
            } else {
                changed.push(item);
                changed_families.push(family);
            }
        }
        changed_families.sort();
        reused_families.sort();
        wikis.push(PublicationPreflightWiki {
            wiki: wiki.clone(),
            published_snapshot: previous.map(|proof| proof.snapshot.clone()),
            candidate_snapshot: Some(reference.snapshot.clone()),
            candidate_run_id: Some(reference.run_id.clone()),
            changed_families,
            reused_families,
        });
    }
    changed.sort();
    reused.sort();
    wikis.sort_by(|left, right| left.wiki.cmp(&right.wiki));
    deferred.sort_by(|left, right| left.wiki.cmp(&right.wiki));
    // Deferral must not become a way to spend a 6 GiB / 4 CPU publisher slot on
    // a run that changes nothing: if every published wiki was deferred there is
    // no work to do, so the run is not eligible to publish.
    let published_wikis = registry
        .wikis
        .values()
        .filter(|entry| entry.publication == "published")
        .count();
    let eligible = blockers.is_empty()
        && !(mode == PublicationPreflightMode::DeferUnavailable
            && !deferred.is_empty()
            && deferred.len() == published_wikis);
    Ok(PublicationPreflightReport {
        schema_version: 1,
        generated_at_unix: now_unix()?,
        eligible,
        would_change: !changed.is_empty(),
        current_publication_run_id: gate.as_ref().map(|receipt| receipt.run_id.clone()),
        generating_commit: licensing::generating_commit(),
        site_source_commit: std::env::var("WIKI_ECON_SITE_SOURCE_COMMIT").ok(),
        site_source_fingerprint: crate::fingerprint::site_source_fingerprint(
            &preflight_site_source_dir(
                site_dist_dir,
                std::env::var_os("WIKI_ECON_SITE_DIR").map(PathBuf::from),
            ),
        )?,
        recovery_clean,
        scrub_state,
        blockers,
        deferred,
        changed,
        reused,
        wikis,
    })
}

fn collect_ready_candidate_merge_contracts(
    wiki: &str,
    result: Result<BTreeMap<MetricId, CandidateMergeContract>>,
    blockers: &mut Vec<String>,
    contracts: &mut BTreeMap<MetricId, CandidateMergeContract>,
) -> bool {
    match result {
        Ok(candidate_contracts) => {
            *contracts = candidate_contracts;
            true
        }
        Err(error) => {
            blockers.push(format!(
                "{wiki} candidate merge contract is invalid: {error:#}"
            ));
            false
        }
    }
}

fn record_candidate_merge_contract(
    contracts: &mut BTreeMap<MetricId, (String, CandidateMergeContract)>,
    incompatible: &mut BTreeSet<MetricId>,
    blockers: &mut Vec<String>,
    wiki: &str,
    metric: MetricId,
    contract: CandidateMergeContract,
) {
    if let Some((other_wiki, expected)) = contracts.get(&metric) {
        if expected != &contract && incompatible.insert(metric) {
            blockers.push(format!(
                "{} candidates have incompatible merge schemas or algorithm versions between {other_wiki} and {wiki}",
                metric.as_str()
            ));
        }
    } else {
        contracts.insert(metric, (wiki.to_string(), contract));
    }
}

fn ready_candidate_merge_contracts(
    candidate_dir: &Path,
    ready: &ReadyWikiCandidate,
) -> Result<BTreeMap<MetricId, CandidateMergeContract>> {
    validate_retained_lifecycle_projection(candidate_dir, ready)?;
    let mut contracts = BTreeMap::new();
    for artifact in &ready.artifacts {
        let Some(metric) = MetricId::from_artifact_identity(&artifact.path) else {
            continue;
        };
        if metric.definition().publication_scope != PublicationScope::MergedAndPerWiki {
            continue;
        }
        let path = candidate_dir.join(&artifact.path);
        let document = artifact_receipt::read(&path)?;
        let document = artifact_receipt::verify(
            &path,
            &document.receipt.identity,
            Some(&document.receipt_sha256),
            artifact_receipt::VerificationMode::Fast,
        )?;
        ensure!(
            document.receipt.artifact_sha256 == artifact.sha256
                && document.receipt.bytes == artifact.bytes
                && document.receipt.rows == artifact.rows,
            "{} artifact receipt disagrees with ready.json",
            metric.as_str()
        );
        let expected_schema = metric.definition().schema;
        let observed_schema = &document.receipt.parquet_schema;
        ensure!(
            document.receipt.algorithm_version == metric.definition().algorithm_version
                && observed_schema.len() == expected_schema.len()
                && expected_schema.iter().zip(observed_schema).all(
                    |((expected_name, expected_kind), observed)| {
                        observed.name == *expected_name
                            && observed.data_type == expected_kind.parquet_name()
                    }
                ),
            "{} candidate receipt is obsolete or invalid: expected current algorithm {} and {} schema columns, observed algorithm {} and {} columns",
            metric.as_str(),
            metric.definition().algorithm_version,
            expected_schema.len(),
            document.receipt.algorithm_version,
            observed_schema.len()
        );
        let replaced = contracts.insert(
            metric,
            CandidateMergeContract {
                parquet_schema: document.receipt.parquet_schema,
                algorithm_version: document.receipt.algorithm_version,
            },
        );
        ensure!(
            replaced.is_none(),
            "ready candidate contains duplicate {} artifacts",
            metric.as_str()
        );
    }
    for definition in METRICS {
        if definition.publication_scope == PublicationScope::MergedAndPerWiki {
            ensure!(
                contracts.contains_key(&definition.id),
                "ready candidate is missing {}",
                definition.id.as_str()
            );
        }
    }
    Ok(contracts)
}

pub(crate) fn write_publication_preflight_report(
    path: &Path,
    report: &PublicationPreflightReport,
) -> Result<()> {
    atomic_json(path, report)
}

pub(crate) fn run_publication_preflight_command(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    site_dist_dir: &Path,
    report_path: Option<&Path>,
    defer_unavailable: bool,
) -> Result<()> {
    let mode = if defer_unavailable {
        PublicationPreflightMode::DeferUnavailable
    } else {
        PublicationPreflightMode::Strict
    };
    let report =
        publication_preflight_with_mode(data_dir, output_dir, lifecycle_path, site_dist_dir, mode)?;
    if let Some(path) = report_path {
        write_publication_preflight_report(path, &report)?;
    }
    println!("{}", serde_json::to_string_pretty(&report)?);
    for deferral in &report.deferred {
        eprintln!(
            "deferring {} to the next publication: {}",
            deferral.wiki, deferral.reason
        );
    }
    ensure!(report.eligible, "publication preflight is blocked");
    Ok(())
}

fn active_candidate_target(output_dir: &Path, wiki: &str) -> Result<Option<PathBuf>> {
    let path = output_dir.join(wiki);
    match fs::read_link(&path) {
        Ok(target) => Ok(Some(target)),
        Err(error) if error.kind() == std::io::ErrorKind::InvalidInput => Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn active_candidate_relative(output_dir: &Path, wiki: &str) -> Result<Option<String>> {
    let Some(target) = active_candidate_target(output_dir, wiki)? else {
        return Ok(None);
    };
    let absolute = if target.is_absolute() {
        target
    } else {
        output_dir.join(target)
    };
    let Some(candidate) = absolute.parent() else {
        return Ok(None);
    };
    let Ok(relative) = candidate.strip_prefix(output_dir) else {
        return Ok(None);
    };
    let components = relative
        .components()
        .map(|component| match component {
            std::path::Component::Normal(value) => value.to_str(),
            _ => None,
        })
        .collect::<Option<Vec<_>>>();
    let Some(components) = components else {
        return Ok(None);
    };
    if components.len() == 4
        && components[0] == "_candidates"
        && components[1] == wiki
        && crate::storage::validate_snapshot_version(components[2]).is_ok()
        && valid_component(components[3])
        && absolute.file_name().and_then(|name| name.to_str()) == Some(wiki)
    {
        Ok(Some(relative.to_string_lossy().into_owned()))
    } else {
        Ok(None)
    }
}

fn remove_selection_link(path: &Path) -> Result<()> {
    if path.is_symlink() {
        fs::remove_file(path)?;
    }
    Ok(())
}

fn move_active_to_backup(output_dir: &Path, active: &Path, backup: Option<&str>) -> Result<()> {
    let Some(backup) = backup else {
        return Ok(());
    };
    fs::rename(active, output_dir.join(backup))?;
    Ok(())
}

fn restore_backup(output_dir: &Path, active: &Path, backup: Option<&str>) -> Result<()> {
    let Some(backup) = backup else {
        return Ok(());
    };
    let backup = output_dir.join(backup);
    if backup.exists() || backup.is_symlink() {
        fs::rename(backup, active)?;
    }
    Ok(())
}

fn remove_committed_backup(output_dir: &Path, backup: Option<&str>) -> Result<()> {
    let Some(backup) = backup else {
        return Ok(());
    };
    let backup = output_dir.join(backup);
    if backup.is_dir() {
        fs::remove_dir_all(backup)?;
    } else if backup.is_symlink() {
        fs::remove_file(backup)?;
    }
    Ok(())
}

fn publication_backup_dir(output_dir: &Path, run_id: &str) -> Result<PathBuf> {
    Ok(selection_path(output_dir, run_id)?
        .parent()
        .context("publication selection has no transaction directory")?
        .join(PUBLICATION_BACKUP_DIR))
}

fn snapshot_publication_artifacts(output_dir: &Path, run_id: &str) -> Result<bool> {
    snapshot_publication_artifacts_with(output_dir, run_id, |_| Ok(()))
}

fn snapshot_publication_artifacts_with<F>(
    output_dir: &Path,
    run_id: &str,
    before_manifest: F,
) -> Result<bool>
where
    F: FnOnce(&Path) -> Result<()>,
{
    let gate_path = output_dir.join(RECEIPT_FILE);
    if !gate_path.is_file() {
        return Ok(false);
    }
    if let Err(error) = verify(output_dir, "publication-backup") {
        warn!(
            error = %format!("{error:#}"),
            "current publication is not authenticatable; continuing without a rollback artifact backup"
        );
        return Ok(false);
    }
    let gate: GateReceipt = read_json(&gate_path)?;
    let backup_dir = publication_backup_dir(output_dir, run_id)?;
    ensure!(
        !backup_dir.exists(),
        "publication artifact backup already exists"
    );
    fs::create_dir_all(&backup_dir)?;
    let mut artifacts = BTreeSet::new();
    for artifact in &gate.artifacts {
        let relative = Path::new(&artifact.name);
        if relative.components().count() != 1 {
            continue;
        }
        artifacts.insert(artifact.name.clone());
        let sidecar = artifact_receipt::sidecar_path(&output_dir.join(relative))?;
        if sidecar.is_file() {
            artifacts.insert(
                sidecar
                    .file_name()
                    .context("publication sidecar has no filename")?
                    .to_string_lossy()
                    .into_owned(),
            );
        }
    }
    for name in [RECEIPT_FILE, CANDIDATE_FILE, RUN_CONTEXT_FILE] {
        if output_dir.join(name).is_file() {
            artifacts.insert(name.to_string());
        }
    }
    for name in &artifacts {
        ensure!(valid_component(name), "unsafe publication backup path");
        fs::hard_link(output_dir.join(name), backup_dir.join(name))
            .with_context(|| format!("failed to hard-link publication backup artifact {name}"))?;
    }
    let manifest_path = backup_dir.join(PUBLICATION_BACKUP_MANIFEST);
    before_manifest(&manifest_path)?;
    atomic_json(
        &manifest_path,
        &PublicationArtifactBackup {
            schema_version: 1,
            artifacts: artifacts.into_iter().collect(),
        },
    )?;
    File::open(&backup_dir)?.sync_all()?;
    Ok(true)
}

fn restore_publication_artifacts(output_dir: &Path, run_id: &str) -> Result<bool> {
    let backup_dir = publication_backup_dir(output_dir, run_id)?;
    let manifest_path = backup_dir.join(PUBLICATION_BACKUP_MANIFEST);
    if !manifest_path.is_file() {
        return Ok(false);
    }
    let backup: PublicationArtifactBackup = read_json(&manifest_path)?;
    ensure!(
        backup.schema_version == 1 && !backup.artifacts.is_empty(),
        "invalid publication artifact backup"
    );
    for (index, name) in backup.artifacts.iter().enumerate() {
        ensure!(valid_component(name), "unsafe publication restore path");
        let source = backup_dir.join(name);
        ensure!(source.is_file(), "publication backup artifact is missing");
        let temporary = output_dir.join(format!(".publication.restore.{run_id}.{index}.tmp"));
        if temporary.is_file() {
            fs::remove_file(&temporary)?;
        }
        fs::hard_link(&source, &temporary)
            .with_context(|| format!("failed to link restored publication artifact {name}"))?;
        fs::rename(&temporary, output_dir.join(name))?;
    }
    File::open(output_dir)?.sync_all()?;
    Ok(true)
}

fn remove_publication_artifact_backup(output_dir: &Path, run_id: &str) -> Result<()> {
    let backup_dir = publication_backup_dir(output_dir, run_id)?;
    if backup_dir.is_dir() {
        fs::remove_dir_all(backup_dir)?;
    }
    Ok(())
}

fn rollback_selection_files(
    data_dir: &Path,
    output_dir: &Path,
    selection: &PublicationSelection,
) -> Result<()> {
    for entry in selection.entries.iter().rev() {
        let active = output_dir.join(&entry.wiki);
        let expected_target = PathBuf::from(&entry.candidate_relative).join(&entry.wiki);
        let active_target = active_candidate_target(output_dir, &entry.wiki)?;
        let selected_is_live = active_target.as_ref() == Some(&expected_target);
        let previous_is_live = entry.previous_candidate_relative.as_deref().map_or_else(
            || !active.is_symlink() && active.is_dir(),
            |previous| active_target.as_ref() == Some(&PathBuf::from(previous).join(&entry.wiki)),
        );
        let backup_exists = entry.backup_relative.as_deref().is_some_and(|backup| {
            let backup = output_dir.join(backup);
            backup.exists() || backup.is_symlink()
        });
        let previous_candidate_available =
            previous_candidate_recoverable(data_dir, output_dir, entry);
        let snapshot_is_restored = storage::current_snapshot_version(data_dir, &entry.wiki)?
            .as_deref()
            == entry.previous_snapshot.as_deref();

        // A prior rollback attempt may have restored the tail of this
        // transaction before a derived-index refresh failed. Do not revisit
        // an entry whose selected link and backup are both already gone.
        if !selected_is_live && !backup_exists && previous_is_live && snapshot_is_restored {
            continue;
        }
        // An initial publication has no prior candidate, snapshot, or backup
        // to restore. If its active pointer is already absent, rollback is
        // complete even when recovery is replaying the selected journal.
        let initial_publication_already_rolled_back = entry.previous_candidate_relative.is_none()
            && !active.exists()
            && !active.is_symlink()
            && !backup_exists
            && snapshot_is_restored;
        if initial_publication_already_rolled_back {
            continue;
        }
        ensure!(
            selected_is_live || backup_exists || previous_is_live,
            "publication rollback cannot prove a selected, backup, or previously restored target for {}",
            entry.wiki
        );
        if selected_is_live {
            remove_selection_link(&active)?;
        }
        restore_backup(output_dir, &active, entry.backup_relative.as_deref())?;
        if !active.exists()
            && !active.is_symlink()
            && previous_candidate_available
            && let Some(previous) = entry.previous_candidate_relative.as_deref()
        {
            std::os::unix::fs::symlink(PathBuf::from(previous).join(&entry.wiki), &active)?;
        }
        if let Some(previous_snapshot) = entry.previous_snapshot.as_deref() {
            let manifest =
                storage::generation_manifest_path(data_dir, &entry.wiki, previous_snapshot)?;
            if manifest.is_file() {
                storage::restore_current_snapshot(data_dir, &entry.wiki, Some(previous_snapshot))?;
            } else {
                let previous = entry
                    .previous_candidate_relative
                    .as_deref()
                    .context("retained rollback snapshot has no previous candidate")?;
                #[rustfmt::skip]
                set_current_snapshot_for_ready_candidate(data_dir, output_dir, &entry.wiki, previous_snapshot, previous)?;
            }
        } else {
            storage::restore_current_snapshot(data_dir, &entry.wiki, None)?;
        }
        discover_latest_ready_candidate(data_dir, output_dir, &entry.wiki)?
            .map(|newest| write_ready_index(data_dir, output_dir, &entry.wiki, &newest))
            .transpose()?;
    }
    Ok(())
}

fn candidate_identity(candidate_dir: &Path) -> Option<(&str, &str)> {
    let run_id = candidate_dir.file_name()?.to_str()?;
    let snapshot = candidate_dir.parent()?.file_name()?.to_str()?;
    (valid_component(run_id) && crate::storage::validate_snapshot_version(snapshot).is_ok())
        .then_some((snapshot, run_id))
}

fn retire_superseded_candidates(
    output_dir: &Path,
    entry: &SelectionEntry,
    publication_run_id: &str,
) -> Result<usize> {
    retire_candidates_outside_rollback(
        output_dir,
        &entry.wiki,
        &entry.candidate_relative,
        entry.previous_candidate_relative.as_deref(),
        publication_run_id,
    )
}

/// The candidate directories a retained candidate was migrated from, walking
/// `migrated_from_retained_candidate.source_run_id` to the end of its chain.
///
/// These must survive retirement alongside the candidate itself. A migrated
/// candidate records the *original* family's receipts, and
/// `retained_ready_lineage_origin` re-reads that origin's `ready.json` to
/// authenticate the lineage — so deleting it does not merely lose history, it
/// leaves the retained candidate permanently unauthenticatable. In production
/// on 2026-09-29 retiring a wiki's superseded candidates deleted arwiki's
/// migration origin, which broke `fingerprint-check` on every subsequent run
/// while the published site itself looked healthy.
///
/// This walk is deliberately best-effort: it protects what it can resolve and
/// ignores anything it cannot, because retirement must still be able to
/// reclaim genuinely superseded candidates.
fn migration_lineage_dirs(candidate_dir: &Path) -> BTreeSet<PathBuf> {
    let mut lineage = BTreeSet::new();
    let mut current = candidate_dir.to_path_buf();
    // The walk stays inside one snapshot directory: each hop is resolved as
    // `<snapshot_dir>/<source_run_id>`, exactly as the validator resolves it, so
    // the snapshot directory is fixed for the whole chain and is read once here
    // rather than re-derived per hop.
    //
    // A candidate path with no parent is not a real candidate path, so the walk
    // protects nothing rather than guessing a directory to join onto.
    let Some(snapshot_dir) = candidate_dir.parent() else {
        return lineage;
    };
    // `retained_ready_lineage_origin` refuses to walk deeper than this, so
    // protecting more would be dead weight and protecting less is impossible.
    for _ in 0..=MAX_RETAINED_MIGRATION_DEPTH {
        let Ok(ready) = read_json::<ReadyWikiCandidate>(&current.join("ready.json")) else {
            break;
        };
        let Some(migration) = ready.migrated_from_retained_candidate.as_ref() else {
            break;
        };
        if !valid_component(&migration.source_run_id) || migration.source_run_id == ready.run_id {
            break;
        }
        let source = snapshot_dir.join(&migration.source_run_id);
        if !lineage.insert(source.clone()) {
            break;
        }
        current = source;
    }
    lineage
}

fn retire_candidates_outside_rollback(
    output_dir: &Path,
    wiki: &str,
    retained_relative: &str,
    rollback_relative: Option<&str>,
    publication_run_id: &str,
) -> Result<usize> {
    let root = output_dir.join("_candidates").join(wiki);
    let retained = output_dir.join(retained_relative);
    let (active_snapshot, _) =
        candidate_identity(&retained).context("invalid retained candidate")?;
    let rollback = rollback_relative.map(|relative| output_dir.join(relative));
    let mut protected: BTreeSet<PathBuf> = BTreeSet::new();
    protected.insert(retained.clone());
    protected.extend(migration_lineage_dirs(&retained));
    if let Some(rollback) = rollback.as_ref() {
        protected.insert(rollback.clone());
        protected.extend(migration_lineage_dirs(rollback));
    }
    let mut removed = 0;
    if !root.is_dir() {
        return Ok(0);
    }
    for snapshot_entry in fs::read_dir(&root)? {
        let snapshot_dir = snapshot_entry?.path();
        if !snapshot_dir.is_dir() {
            continue;
        }
        for run_entry in fs::read_dir(&snapshot_dir)? {
            let candidate_dir = run_entry?.path();
            if !candidate_dir.is_dir()
                || protected.contains(&candidate_dir)
                || !candidate_dir.join("ready.json").is_file()
            {
                continue;
            }
            let Some((snapshot, run_id)) = candidate_identity(&candidate_dir) else {
                continue;
            };
            // Recovery may resume after workers prepared later generations.
            if snapshot > active_snapshot {
                continue;
            }
            let generation = CandidateGeneration::new(output_dir, wiki, snapshot, run_id);
            let reason = "adopted legacy ready candidate";
            let record = generation.adopt(GState::Ready, reason)?;
            if matches!(
                record.state,
                crate::generation_lifecycle::GenerationState::Ready
                    | crate::generation_lifecycle::GenerationState::Published
            ) {
                let reason = "a newer candidate passed publication validation";
                generation.transition(GState::Superseded, reason, Some(publication_run_id))?;
            }
            let reason = "superseded candidate is outside the rollback window";
            generation.transition(GState::Retired, reason, Some(publication_run_id))?;
            fs::remove_dir_all(&candidate_dir)?;
            removed += 1;
        }
        if fs::read_dir(&snapshot_dir)?.next().is_none() {
            fs::remove_dir(&snapshot_dir)?;
        }
    }
    Ok(removed)
}

fn activate_ready_candidates(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    run_id: &str,
) -> Result<PublicationSelection> {
    activate_ready_candidates_with(
        data_dir,
        output_dir,
        lifecycle_path,
        run_id,
        snapshot_publication_artifacts,
    )
}

/// The change that puts a candidate on the site, or `None` when it already is.
fn selection_entry(
    data_dir: &Path,
    output_dir: &Path,
    transaction_dir: &Path,
    (ready, candidate_dir): &(ReadyWikiCandidate, PathBuf),
) -> Result<Option<SelectionEntry>> {
    let candidate_relative = candidate_dir
        .strip_prefix(output_dir)
        .context("candidate is outside output directory")?
        .to_string_lossy()
        .into_owned();
    let expected_target = PathBuf::from(&candidate_relative).join(&ready.wiki);
    let previous_snapshot = storage::current_snapshot_version(data_dir, &ready.wiki)?;
    if active_candidate_target(output_dir, &ready.wiki)?.as_ref() == Some(&expected_target)
        && previous_snapshot.as_deref() == Some(ready.snapshot.as_str())
    {
        return Ok(None);
    }
    validate_ready_candidate(data_dir, candidate_dir, ready)?;
    let active = output_dir.join(&ready.wiki);
    let backup = transaction_dir.join("backups").join(&ready.wiki);
    let backup_relative = (active.exists() || active.is_symlink()).then(|| {
        backup
            .strip_prefix(output_dir)
            .expect("transaction backup remains inside output")
            .to_string_lossy()
            .into_owned()
    });
    Ok(Some(SelectionEntry {
        wiki: ready.wiki.clone(),
        snapshot: ready.snapshot.clone(),
        candidate_relative,
        previous_candidate_relative: active_candidate_relative(output_dir, &ready.wiki)?,
        previous_snapshot,
        backup_relative,
        workload_profile: ready.workload_profile.clone(),
    }))
}

fn activate_ready_candidates_with<F>(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    run_id: &str,
    snapshot_artifacts: F,
) -> Result<PublicationSelection>
where
    F: FnOnce(&Path, &str) -> Result<bool>,
{
    let candidates = latest_ready_candidates(data_dir, output_dir, lifecycle_path)?;
    let transaction_dir = selection_path(output_dir, run_id)?
        .parent()
        .context("selection path has no parent")?
        .to_path_buf();
    ensure!(
        !transaction_dir.exists(),
        "publication transaction already exists"
    );
    let entries = crate::in_parallel::map_in_order(&candidates, READY_CHECK_WORKERS, |candidate| {
        selection_entry(data_dir, output_dir, &transaction_dir, candidate)
    })
    .into_iter()
    .filter_map(Result::transpose)
    .collect::<Result<Vec<_>>>()?;
    fs::create_dir_all(transaction_dir.join("backups"))?;
    if let Err(error) = snapshot_artifacts(output_dir, run_id) {
        fs::remove_dir_all(&transaction_dir).with_context(|| {
            format!(
                "failed to remove incomplete publication transaction {}",
                transaction_dir.display()
            )
        })?;
        return Err(error).context("failed to snapshot the current publication");
    }
    let mut selection = PublicationSelection {
        schema_version: 1,
        run_id: run_id.to_string(),
        state: "activating".to_string(),
        entries,
    };
    let path = selection_path(output_dir, run_id)?;
    atomic_json(&path, &selection)?;
    let activation = (|| -> Result<()> {
        for entry in &selection.entries {
            let active = output_dir.join(&entry.wiki);
            move_active_to_backup(output_dir, &active, entry.backup_relative.as_deref())?;
            let temporary = output_dir.join(format!(".{}.select.{run_id}.tmp", entry.wiki));
            remove_selection_link(&temporary)?;
            let link_result = std::os::unix::fs::symlink(
                PathBuf::from(&entry.candidate_relative).join(&entry.wiki),
                &temporary,
            );
            link_result?;
            fs::rename(&temporary, &active)?;
            #[rustfmt::skip]
            set_current_snapshot_for_ready_candidate(data_dir, output_dir, &entry.wiki, &entry.snapshot, &entry.candidate_relative)?;
        }
        Ok(())
    })();
    if let Err(error) = activation {
        for entry in &selection.entries {
            let temporary = output_dir.join(format!(".{}.select.{run_id}.tmp", entry.wiki));
            remove_selection_link(&temporary)?;
        }
        let rollback_result = rollback_selection_files(data_dir, output_dir, &selection);
        rollback_result?;
        selection.state = "rolled_back".to_string();
        let journal_result = atomic_json(&path, &selection);
        journal_result?;
        remove_publication_artifact_backup(output_dir, run_id)?;
        return Err(error).context("failed to activate ready candidates");
    }
    selection.state = "selected".to_string();
    atomic_json(&path, &selection)?;
    Ok(selection)
}

fn validate_active_ready_candidates(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
) -> Result<()> {
    for (ready, candidate_dir) in latest_ready_candidates(data_dir, output_dir, lifecycle_path)? {
        let expected_target = candidate_dir
            .strip_prefix(output_dir)
            .context("candidate is outside output directory")?
            .join(&ready.wiki);
        ensure!(
            active_candidate_target(output_dir, &ready.wiki)?.as_ref() == Some(&expected_target)
                && storage::current_snapshot_version(data_dir, &ready.wiki)?.as_deref()
                    == Some(ready.snapshot.as_str()),
            "published candidate identity changed while planning repair"
        );
        validate_ready_candidate(data_dir, &candidate_dir, &ready)?;
    }
    Ok(())
}

pub(crate) fn prepare_ready_publication(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    run_id: &str,
) -> Result<()> {
    prepare_ready_publication_with_merge(
        data_dir,
        output_dir,
        lifecycle_path,
        run_id,
        crate::merge::merge_outputs,
    )
}

fn prepare_ready_publication_with_merge<F>(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    run_id: &str,
    merge_outputs: F,
) -> Result<()>
where
    F: FnOnce(&Path, Option<&str>) -> Result<()>,
{
    let started = Instant::now();
    artifact_receipt::ensure_publication_allowed(output_dir)?;
    if publication_is_immediate_noop(data_dir, output_dir, lifecycle_path)? {
        record_publication_noop(output_dir, run_id)?;
        crate::observability::record_stage_skipped("publication_prepare", None);
        let memory = crate::observability::MemorySnapshot::capture();
        info!(
            run_id,
            duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            rss_bytes = memory.rss_bytes,
            cgroup_current_bytes = memory.cgroup_current_bytes,
            "publication receipt digest is unchanged"
        );
        return Ok(());
    }
    let selection = activate_ready_candidates(data_dir, output_dir, lifecycle_path, run_id)?;
    if selection.entries.is_empty() {
        warn!(
            run_id,
            "publication identity changed without a newer wiki candidate; rebuilding publication artifacts"
        );
        validate_active_ready_candidates(data_dir, output_dir, lifecycle_path)
            .context("publication repair inputs are not reusable")?;
    }
    let snapshots = selection
        .entries
        .iter()
        .map(|entry| (entry.wiki.clone(), entry.snapshot.clone()))
        .collect::<BTreeMap<_, _>>();
    let result = (|| -> Result<()> {
        begin_selected_run(output_dir, run_id, &snapshots)?;
        merge_outputs(output_dir, Some(run_id))?;
        validate(data_dir, output_dir, lifecycle_path, run_id)
    })();
    if let Err(error) = result {
        rollback_selection_files(data_dir, output_dir, &selection)?;
        let restored_publication = restore_publication_artifacts(output_dir, run_id)?;
        if restored_publication {
            verify(output_dir, "publication-rollback")?;
        }
        let mut rolled_back = selection;
        rolled_back.state = "rolled_back".to_string();
        atomic_json(&selection_path(output_dir, run_id)?, &rolled_back)?;
        remove_publication_artifact_backup(output_dir, run_id)?;
        return Err(error).context("ready-candidate publication preparation failed");
    }
    Ok(())
}

pub(crate) fn rollback_ready_publication(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    run_id: &str,
) -> Result<()> {
    let path = selection_path(output_dir, run_id)?;
    let mut selection: PublicationSelection = read_json(&path)?;
    ensure!(
        selection.schema_version == 1
            && selection.run_id == run_id
            && selection.state == "selected",
        "publication selection is not active"
    );
    rollback_selection_files(data_dir, output_dir, &selection)?;
    if restore_publication_artifacts(output_dir, run_id)? {
        verify(output_dir, "publication-rollback")?;
        selection.state = "rolled_back".to_string();
        atomic_json(&path, &selection)?;
        remove_publication_artifact_backup(output_dir, run_id)?;
        return Ok(());
    }
    selection.state = "rolled_back".to_string();
    atomic_json(&path, &selection)?;
    begin_selected_run(output_dir, run_id, &BTreeMap::new())?;
    crate::merge::merge_outputs(output_dir, Some(run_id))?;
    validate(data_dir, output_dir, lifecycle_path, run_id)
}

/// Everything a commit does for one wiki. It touches only that wiki's files and
/// can be repeated, so an interrupted commit resumes safely.
fn commit_selected_entry(
    data_dir: &Path,
    output_dir: &Path,
    run_id: &str,
    entry: &SelectionEntry,
) -> Result<()> {
    ensure!(
        storage::current_snapshot_version(data_dir, &entry.wiki)?.as_deref()
            == Some(entry.snapshot.as_str()),
        "selected snapshot changed before publication commit"
    );
    let selected = output_dir.join(&entry.candidate_relative);
    let (selected_snapshot, selected_run_id) =
        candidate_identity(&selected).context("selected candidate identity is invalid")?;
    let generation =
        CandidateGeneration::new(output_dir, &entry.wiki, selected_snapshot, selected_run_id);
    let reason = "adopted legacy selected candidate";
    generation.adopt(GState::Ready, reason)?;
    let reason = "site publication passed validation";
    generation.transition(GState::Published, reason, Some(run_id))?;
    if let Some(previous) = entry.previous_candidate_relative.as_deref() {
        let previous = output_dir.join(previous);
        if let Some((snapshot, candidate_run_id)) = candidate_identity(&previous) {
            let previous =
                CandidateGeneration::new(output_dir, &entry.wiki, snapshot, candidate_run_id);
            let reason = "adopted legacy published candidate";
            previous.adopt(GState::Published, reason)?;
            let reason = "replacement site publication passed validation";
            previous.transition(GState::Superseded, reason, Some(run_id))?;
        }
    }
    let retired_candidates = retire_superseded_candidates(output_dir, entry, run_id)?;
    storage::retire_inactive_snapshots(data_dir, &entry.wiki)?;
    remove_committed_backup(output_dir, entry.backup_relative.as_deref())?;
    let index = ready_index_path(output_dir, &entry.wiki);
    if read_json::<ReadyCandidateIndex>(&index).is_ok_and(|existing| {
        existing.wiki == entry.wiki && existing.newest_valid_ready.snapshot > entry.snapshot
    }) {
        // Validate and repair the newer index against the active link.
        indexed_latest_ready_candidate(data_dir, output_dir, &entry.wiki)?;
        return Ok(());
    }
    let selected_ready: ReadyWikiCandidate = read_json(&selected.join("ready.json"))?;
    write_ready_index(
        data_dir,
        output_dir,
        &entry.wiki,
        &(selected_ready, selected.clone()),
    )?;
    info!(
        wiki = entry.wiki,
        retired_candidates, "retired superseded wiki candidates"
    );
    Ok(())
}

pub(crate) fn commit_ready_publication(
    data_dir: &Path,
    output_dir: &Path,
    run_id: &str,
) -> Result<()> {
    let path = selection_path(output_dir, run_id)?;
    let mut selection: PublicationSelection = read_json(&path)?;
    ensure!(
        selection.schema_version == 1
            && selection.run_id == run_id
            && matches!(selection.state.as_str(), "selected" | "committing"),
        "publication selection is not active"
    );
    verify(output_dir, run_id)?;
    let receipt: GateReceipt = read_json(&output_dir.join(RECEIPT_FILE))?;
    ensure!(
        receipt.run_id == run_id,
        "publication receipt belongs to another transaction"
    );
    if selection.state == "selected" {
        selection.state = "committing".to_string();
        atomic_json(&path, &selection)?;
    }
    crate::in_parallel::map_in_order(&selection.entries, READY_CHECK_WORKERS, |entry| {
        commit_selected_entry(data_dir, output_dir, run_id, entry)
    })
    .into_iter()
    .collect::<Result<Vec<()>>>()?;
    selection.state = "committed".to_string();
    atomic_json(&path, &selection)?;
    remove_publication_artifact_backup(output_dir, run_id)
}

fn reconcile_generation_as_published(
    output_dir: &Path,
    entry: &SelectionEntry,
    publication_run_id: &str,
) -> Result<()> {
    let selected = output_dir.join(&entry.candidate_relative);
    let (snapshot, candidate_run_id) =
        candidate_identity(&selected).context("selected candidate identity is invalid")?;
    let generation = CandidateGeneration::new(output_dir, &entry.wiki, snapshot, candidate_run_id);
    let record = generation.adopt(GState::Ready, "adopted recovered selected candidate")?;
    match record.state {
        GState::Ready => generation
            .transition(
                GState::Published,
                "later valid site publication incorporated this candidate",
                Some(publication_run_id),
            )
            .map(|_| ()),
        GState::Published => Ok(()),
        state => anyhow::bail!("live selected candidate is unexpectedly recorded as {state:?}"),
    }
}

fn reconcile_previous_generation(
    output_dir: &Path,
    entry: &SelectionEntry,
    publication_run_id: &str,
) -> Result<()> {
    let Some(previous) = entry.previous_candidate_relative.as_deref() else {
        return Ok(());
    };
    let previous = output_dir.join(previous);
    if !previous.is_dir() {
        return Ok(());
    }
    let Some((snapshot, candidate_run_id)) = candidate_identity(&previous) else {
        return Ok(());
    };
    let generation = CandidateGeneration::new(output_dir, &entry.wiki, snapshot, candidate_run_id);
    let record = generation.adopt(GState::Published, "adopted recovered rollback candidate")?;
    match record.state {
        GState::Ready | GState::Published => generation
            .transition(
                GState::Superseded,
                "later valid site publication superseded this candidate",
                Some(publication_run_id),
            )
            .map(|_| ()),
        GState::Superseded => Ok(()),
        GState::Retired => {
            anyhow::bail!("retired previous candidate is still inside the rollback window")
        }
        state => anyhow::bail!("previous candidate is unexpectedly recorded as {state:?}"),
    }
}

fn reconcile_later_publication(
    data_dir: &Path,
    output_dir: &Path,
    site_dist_dir: &Path,
    run_id: &str,
) -> Result<()> {
    let path = selection_path(output_dir, run_id)?;
    let mut selection: PublicationSelection = read_json(&path)?;
    validate_publication_selection(output_dir, run_id, &selection)?;
    ensure!(
        matches!(selection.state.as_str(), "selected" | "committing"),
        "publication selection is not recoverable by reconciliation"
    );
    verify(output_dir, "publication-recovery")?;
    ensure!(
        crate::fingerprint::current_site_matches_publication(output_dir, site_dist_dir)?,
        "current site does not match the publication gate"
    );
    let receipt: GateReceipt = read_json(&output_dir.join(RECEIPT_FILE))?;
    ensure!(
        receipt.run_id != selection.run_id,
        "reconciliation requires a later publication"
    );
    let journal_modified = modified_unix_nanos(&path)?;
    let committed_edges = committed_candidate_edges_after(output_dir, journal_modified)?;
    for entry in &selection.entries {
        let lineage = prove_recovery_candidate_lineage(output_dir, entry, &committed_edges)?;
        ensure!(
            active_candidate_relative(output_dir, &entry.wiki)?.as_deref()
                == Some(lineage.live_candidate_relative.as_str()),
            "live candidate changed before reconciliation"
        );
        ensure!(
            storage::current_snapshot_version(data_dir, &entry.wiki)?.as_deref()
                == Some(lineage.live_snapshot.as_str())
                && receipt.selected_snapshot_versions.get(&entry.wiki)
                    == Some(&lineage.live_snapshot),
            "live snapshot changed before reconciliation"
        );
        if lineage.selected_is_live() {
            reconcile_generation_as_published(output_dir, entry, &receipt.run_id)?;
            reconcile_previous_generation(output_dir, entry, &receipt.run_id)?;
        }
        let retired_candidates = retire_candidates_outside_rollback(
            output_dir,
            &entry.wiki,
            &lineage.live_candidate_relative,
            lineage.rollback_candidate_relative.as_deref(),
            &receipt.run_id,
        )?;
        storage::retire_inactive_snapshots(data_dir, &entry.wiki)?;
        remove_committed_backup(output_dir, entry.backup_relative.as_deref())?;
        info!(
            wiki = entry.wiki,
            recovered_transaction = run_id,
            incorporated_by = receipt.run_id,
            retired_candidates,
            "reconciled interrupted publication transaction"
        );
    }
    selection.state = "reconciled".to_string();
    atomic_json(&path, &selection)
}

fn rollback_unpublished_selection(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    site_dist_dir: &Path,
    run_id: &str,
    recovery_run_id: &str,
) -> Result<bool> {
    let path = selection_path(output_dir, run_id)?;
    let mut selection: PublicationSelection = read_json(&path)?;
    validate_publication_selection(output_dir, run_id, &selection)?;
    ensure!(
        matches!(selection.state.as_str(), "activating" | "selected"),
        "publication selection is not recoverable by rollback"
    );
    // A selection switches wiki links before it starts replacing derived
    // publication artifacts. If the old gate still authenticates every
    // artifact and the live site still authenticates that gate, preserve the
    // previous publication byte-for-byte. Regenerating it with the current
    // binary is not safe across algorithm or schema upgrades.
    rollback_selection_files(data_dir, output_dir, &selection)?;
    restore_publication_artifacts(output_dir, run_id)?;
    let previous_publication_is_intact = verify(output_dir, "publication-recovery")
        .and_then(|()| {
            ensure!(
                crate::fingerprint::current_site_matches_publication(output_dir, site_dist_dir,)?,
                "current site does not match the previous publication gate"
            );
            let gate: GateReceipt = read_json(&output_dir.join(RECEIPT_FILE))?;
            ensure!(
                selection.entries.iter().all(|entry| {
                    match entry.previous_snapshot.as_ref() {
                        Some(snapshot) => {
                            gate.selected_snapshot_versions.get(&entry.wiki) == Some(snapshot)
                        }
                        None => !gate.selected_snapshot_versions.contains_key(&entry.wiki),
                    }
                }),
                "previous publication gate does not cover every rollback snapshot"
            );
            Ok(())
        })
        .is_ok();
    if previous_publication_is_intact {
        verify(output_dir, "publication-recovery")?;
        ensure!(
            crate::fingerprint::current_site_matches_publication(output_dir, site_dist_dir)?,
            "previous publication changed while restoring wiki candidates"
        );
        selection.state = "rolled_back".to_string();
        atomic_json(&path, &selection)?;
        remove_publication_artifact_backup(output_dir, run_id)?;
        info!(
            transaction_run_id = run_id,
            "restored the authenticated previous publication without regenerating artifacts"
        );
        return Ok(false);
    }
    begin_selected_run(output_dir, recovery_run_id, &BTreeMap::new())?;
    crate::merge::merge_outputs(output_dir, Some(recovery_run_id))?;
    validate(data_dir, output_dir, lifecycle_path, recovery_run_id)?;
    selection.state = "rolled_back".to_string();
    atomic_json(&path, &selection)?;
    remove_publication_artifact_backup(output_dir, run_id)?;
    Ok(true)
}

fn resume_unpublished_selection(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    run_id: &str,
) -> Result<()> {
    let path = selection_path(output_dir, run_id)?;
    let selection: PublicationSelection = read_json(&path)?;
    validate_publication_selection(output_dir, run_id, &selection)?;
    ensure!(
        matches!(selection.state.as_str(), "activating" | "selected"),
        "publication selection is not recoverable by resume"
    );
    ensure!(
        selected_candidates_recoverable(data_dir, output_dir, &selection),
        "publication selection candidates are not recoverable"
    );
    for entry in &selection.entries {
        let active = output_dir.join(&entry.wiki);
        let selected_target = PathBuf::from(&entry.candidate_relative).join(&entry.wiki);
        let active_target = active_candidate_target(output_dir, &entry.wiki)?;
        if active_target.as_ref() != Some(&selected_target) {
            let previous_target = entry
                .previous_candidate_relative
                .as_deref()
                .map(|previous| PathBuf::from(previous).join(&entry.wiki));
            ensure!(
                active_target == previous_target,
                "live candidate changed before publication resume for {}",
                entry.wiki
            );
            remove_selection_link(&active)?;
            let temporary = output_dir.join(format!(".{}.resume.{run_id}.tmp", entry.wiki));
            remove_selection_link(&temporary)?;
            std::os::unix::fs::symlink(&selected_target, &temporary)?;
            fs::rename(&temporary, &active)?;
        }
        #[rustfmt::skip]
        set_current_snapshot_for_ready_candidate(data_dir, output_dir, &entry.wiki, &entry.snapshot, &entry.candidate_relative)?;
    }
    let snapshots = selection
        .entries
        .iter()
        .map(|entry| (entry.wiki.clone(), entry.snapshot.clone()))
        .collect::<BTreeMap<_, _>>();
    begin_selected_run(output_dir, run_id, &snapshots)?;
    crate::merge::merge_outputs(output_dir, Some(run_id))?;
    validate(data_dir, output_dir, lifecycle_path, run_id)
}

#[derive(Serialize)]
struct PublicationRecoveryQuarantine<'a> {
    schema_version: u8,
    quarantined_at_unix: u64,
    transaction_run_id: &'a str,
    reason: &'a str,
    audit: &'a PublicationRecoveryTransaction,
}

fn quarantine_ambiguous_publication(
    output_dir: &Path,
    transaction: &PublicationRecoveryTransaction,
) -> Result<()> {
    let path = output_dir
        .join("_quarantine")
        .join("publication-recovery")
        .join(&transaction.run_id)
        .join("recovery.json");
    atomic_json(
        &path,
        &PublicationRecoveryQuarantine {
            schema_version: 1,
            quarantined_at_unix: now_unix()?,
            transaction_run_id: &transaction.run_id,
            reason: "recovery evidence does not prove one safe transition",
            audit: transaction,
        },
    )
}

// Input retention replaces compute receipts with artifact-backed proofs.
// Update only the active reference, never a worker's newer candidate.
pub(crate) fn reconcile_retained_index(
    data_dir: &Path,
    output_dir: &Path,
    wiki: &str,
) -> Result<bool> {
    let path = ready_index_path(output_dir, wiki);
    let mut index: ReadyCandidateIndex = read_json(&path)?;
    let previous = &index.newest_valid_ready;
    if index.active_published.as_ref() != Some(previous)
        || active_candidate_relative(output_dir, wiki)?.as_ref()
            != Some(&previous.candidate_relative)
        || !crate::retention::receipt_path(data_dir, wiki, &previous.snapshot)?.is_file()
    {
        return Ok(false);
    }
    let dir = output_dir.join(&previous.candidate_relative);
    let ready: ReadyWikiCandidate = read_json(&dir.join("ready.json"))?;
    validate_ready_candidate_metadata(data_dir, &dir, &ready)?;
    let updated = resilient_ready_candidate_reference(data_dir, output_dir, &dir, &ready)?;
    ensure!(
        index.schema_version == READY_INDEX_SCHEMA_VERSION
            && index.wiki == wiki
            && ready.wiki == wiki
            && updated.run_id == previous.run_id
            && updated.snapshot == previous.snapshot
            && updated.workload_profile == previous.workload_profile,
        "retention cannot replace a different ready candidate"
    );
    // Historical migrations can replace a receipt in place. Leave those
    // transitions to migration discovery and strict publication preflight.
    if updated.ready_receipt_sha256 != previous.ready_receipt_sha256
        || updated == *previous
        || read_json::<ReadyCandidateIndex>(&path)? != index
    {
        return Ok(false);
    }
    index.active_published = Some(updated.clone());
    index.newest_valid_ready = updated;
    index.updated_at_unix = now_unix()?;
    atomic_json(&path, &index)?;
    Ok(true)
}

pub(crate) fn recover_publication_transactions(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    site_dist_dir: &Path,
    transaction_run_id: Option<&str>,
    recovery_run_id: &str,
) -> Result<PublicationRecoveryReport> {
    ensure!(
        valid_component(recovery_run_id),
        "unsafe publication recovery run ID"
    );
    let initial =
        audit_publication_recovery(data_dir, output_dir, site_dist_dir, transaction_run_id);
    let mut repaired = false;
    let mut site_rebuild_required = false;
    for planned in &initial.transactions {
        let current =
            audit_publication_recovery(data_dir, output_dir, site_dist_dir, Some(&planned.run_id));
        let transaction = current
            .transactions
            .first()
            .context("publication recovery re-audit returned no transaction")?;
        match transaction.classification {
            PublicationRecoveryClassification::NeedsCommit => {
                commit_ready_publication(data_dir, output_dir, &transaction.run_id)?;
                repaired = true;
            }
            PublicationRecoveryClassification::IncorporatedByLaterPublication => {
                reconcile_later_publication(
                    data_dir,
                    output_dir,
                    site_dist_dir,
                    &transaction.run_id,
                )?;
                repaired = true;
            }
            PublicationRecoveryClassification::NeedsResume => {
                let run_id = transaction.run_id.as_str();
                resume_unpublished_selection(data_dir, output_dir, lifecycle_path, run_id)?;
                repaired = true;
                site_rebuild_required = true;
            }
            PublicationRecoveryClassification::NeedsRollback => {
                site_rebuild_required |= rollback_unpublished_selection(
                    data_dir,
                    output_dir,
                    lifecycle_path,
                    site_dist_dir,
                    &transaction.run_id,
                    recovery_run_id,
                )?;
                repaired = true;
            }
            PublicationRecoveryClassification::Ambiguous => {
                quarantine_ambiguous_publication(output_dir, transaction)?;
                anyhow::bail!(
                    "publication transaction {} is ambiguous and was quarantined",
                    transaction.run_id
                );
            }
            PublicationRecoveryClassification::Committed
            | PublicationRecoveryClassification::RolledBack
            | PublicationRecoveryClassification::NoOp
            | PublicationRecoveryClassification::Reconciled => {}
        }
    }
    // Resume an interrupted post-commit purge before strict read-only preflight.
    if transaction_run_id.is_none() && output_dir.join(RECEIPT_FILE).is_file() {
        let gate: GateReceipt = read_json(&output_dir.join(RECEIPT_FILE))?;
        let wikis = gate.selected_snapshot_versions.keys().collect::<Vec<_>>();
        for wiki in crate::in_parallel::map_in_order(&wikis, READY_CHECK_WORKERS, |wiki| {
            Ok::<_, anyhow::Error>(
                ready_index_path(output_dir, wiki).is_file()
                    && reconcile_retained_index(data_dir, output_dir, wiki)?,
            )
        }) {
            repaired |= wiki?;
        }
    }
    let mut report =
        audit_publication_recovery(data_dir, output_dir, site_dist_dir, transaction_run_id);
    report.repaired = repaired;
    report.site_rebuild_required = site_rebuild_required;
    Ok(report)
}

fn load_lifecycle(path: &Path) -> Result<LifecycleRegistry> {
    let mut registry: LifecycleRegistry = read_json(path)?;
    ensure!(
        registry.schema_version == 1,
        "unsupported lifecycle schema version"
    );
    // Toolforge keeps its operational wiki list in a persistent lifecycle file
    // that can outlive a binary release. Supply newly introduced dataset
    // contracts from this binary's versioned defaults without replacing the
    // operator-managed wiki entries or existing contract values.
    let defaults: LifecycleRegistry =
        serde_json::from_str(include_str!("../config/wiki-lifecycle.json"))
            .context("failed to parse embedded lifecycle defaults")?;
    for (metric, contract) in defaults.publication_contract.datasets {
        registry
            .publication_contract
            .datasets
            .entry(metric)
            .or_insert(contract);
    }
    let expected: BTreeSet<_> = METRICS
        .iter()
        .map(|metric| metric.name.to_string())
        .collect();
    let actual: BTreeSet<_> = registry
        .publication_contract
        .datasets
        .keys()
        .cloned()
        .collect();
    ensure!(
        actual == expected,
        "publication dataset contracts do not match Rust metric contracts"
    );
    for (wiki, lifecycle) in &registry.wikis {
        ensure!(
            matches!(
                lifecycle.publication.as_str(),
                "published" | "hidden" | "retired"
            ),
            "wiki lifecycle entry {wiki} has invalid publication state"
        );
        ensure!(
            matches!(
                lifecycle.refresh.as_str(),
                "scheduled" | "manual" | "paused" | "qualification"
            ),
            "wiki lifecycle entry {wiki} has invalid refresh state"
        );
        ensure!(
            lifecycle.refresh != "qualification" || lifecycle.publication == "hidden",
            "wiki lifecycle entry {wiki} must be hidden during qualification"
        );
        ensure!(
            lifecycle.publication != "retired" || lifecycle.refresh == "paused",
            "retired wiki lifecycle entry {wiki} must be paused"
        );
        if let Some(retention) = &lifecycle.retention {
            retention
                .validate()
                .with_context(|| format!("invalid retention policy for {wiki}"))?;
        }
    }
    Ok(registry)
}

/// Remove, or only list, the input files that the published wikis no longer need.
pub(crate) fn retain_inputs(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    wikis: &[String],
    apply: bool,
) -> Result<Vec<crate::retention::RetentionReport>> {
    let registry = load_lifecycle(lifecycle_path)?;
    let gate: GateReceipt = read_json(&output_dir.join(RECEIPT_FILE))?;
    // Each wiki once: two workers must never clean the same files.
    let wikis = wikis.iter().collect::<BTreeSet<_>>();
    let wikis = wikis.into_iter().collect::<Vec<_>>();
    crate::in_parallel::map_in_order(&wikis, READY_CHECK_WORKERS, |wiki| {
        if inputs_still_needed(output_dir, wiki)? {
            info!(wiki, "input files kept for a newer candidate");
            return Ok(None);
        }
        let allowed = authorize_input_retention(data_dir, output_dir, &registry, &gate, wiki)?;
        let report = crate::retention::audit_or_apply(data_dir, allowed, apply)
            .with_context(|| format!("input cleanup failed for {wiki}"))?;
        if apply {
            reconcile_retained_index(data_dir, output_dir, wiki)?;
        }
        Ok(Some(report))
    })
    .into_iter()
    .filter_map(Result::transpose)
    .collect()
}

/// Whether a worker is preparing this wiki, or a candidate for the published month waits for
/// the next publication. Both need the same input files, which that publication then removes.
fn inputs_still_needed(output_dir: &Path, wiki: &str) -> Result<bool> {
    let lock = output_dir
        .join("_prepare-locks")
        .join(format!("{wiki}.lock"));
    if lock.is_dir() {
        return Ok(true);
    }
    let index_path = ready_index_path(output_dir, wiki);
    let Some(active) = active_candidate_relative(output_dir, wiki)? else {
        return Ok(false);
    };
    if !index_path.is_file() {
        return Ok(false);
    }
    let newest = read_json::<ReadyCandidateIndex>(&index_path)?.newest_valid_ready;
    let published_month = candidate_identity(Path::new(&active)).map(|(snapshot, _)| snapshot);
    Ok(newest.candidate_relative != active && published_month == Some(newest.snapshot.as_str()))
}

fn authorize_input_retention(
    data_dir: &Path,
    output_dir: &Path,
    registry: &LifecycleRegistry,
    gate: &GateReceipt,
    wiki: &str,
) -> Result<crate::retention::RetentionAuthorization> {
    let lifecycle = registry
        .wikis
        .get(wiki)
        .with_context(|| format!("retention wiki {wiki} is not registered"))?;
    ensure!(
        lifecycle.publication == "published",
        "retention purge requires a published wiki"
    );
    let policy = lifecycle
        .retention
        .clone()
        .with_context(|| format!("retention wiki {wiki} has no explicit policy"))?;
    policy.validate()?;
    ensure!(
        policy.purges_any_input(),
        "retention policy for {wiki} does not authorize an input purge"
    );
    let candidate_relative = active_candidate_relative(output_dir, wiki)?
        .with_context(|| format!("retention wiki {wiki} has no immutable active candidate"))?;
    let candidate_dir = output_dir.join(&candidate_relative);
    let ready_path = candidate_dir.join("ready.json");
    let ready: ReadyWikiCandidate = read_json(&ready_path)?;
    ensure!(ready.wiki == wiki, "active ready candidate wiki mismatch");
    validate_ready_candidate(data_dir, &candidate_dir, &ready)?;
    ensure!(
        storage::current_snapshot_version(data_dir, wiki)?.as_deref()
            == Some(ready.snapshot.as_str()),
        "active candidate and selected snapshot disagree for {wiki}"
    );
    ensure!(
        gate.selected_snapshot_versions.get(wiki) == Some(&ready.snapshot),
        "publication receipt does not select the active {wiki} snapshot"
    );
    let (_, ready_sha256) = storage::sha256_file(&ready_path)?;
    let source_plan = crate::snapshot_plan::plan_path(data_dir, wiki, &ready.snapshot)?;
    let (_, source_plan_sha256) = storage::sha256_file(&source_plan)
        .context("retention purge requires the canonical source plan")?;
    Ok(crate::retention::RetentionAuthorization {
        wiki: wiki.to_string(),
        snapshot: ready.snapshot,
        ready_sha256,
        source_plan_sha256,
        policy,
    })
}

fn expected_wikis(
    registry: &LifecycleRegistry,
    contract: &DatasetContract,
) -> Result<BTreeSet<String>> {
    let published: BTreeSet<_> = registry
        .wikis
        .iter()
        .filter(|(_, entry)| entry.publication == "published")
        .map(|(wiki, _)| wiki.clone())
        .collect();
    match (contract.coverage.as_deref(), contract.wikis.as_ref()) {
        (Some("all_published"), None) => Ok(published),
        (None, Some(wikis)) if !wikis.is_empty() && wikis.is_subset(&published) => {
            Ok(wikis.clone())
        }
        _ => anyhow::bail!("invalid publication dataset coverage contract"),
    }
}

#[cfg(test)]
fn kind_matches(kind: Kind, dtype: &DataType) -> bool {
    matches!(
        (kind, dtype),
        (Kind::String, DataType::String)
            | (Kind::I32, DataType::Int32)
            | (Kind::I64, DataType::Int64)
            | (Kind::U32, DataType::UInt32)
            | (Kind::F64, DataType::Float64)
    )
}

#[cfg(test)]
fn validate_schema(path: &Path, spec: &MetricSpec) -> Result<u64> {
    let mut reader = ParquetReader::new(File::open(path)?);
    let rows = reader.num_rows()? as u64;
    let frame = ParquetReader::new(File::open(path)?)
        .with_slice(Some((0, 0)))
        .finish()?;
    ensure!(
        frame.width() == spec.schema.len(),
        "{} has {} columns; expected {}",
        path.display(),
        frame.width(),
        spec.schema.len()
    );
    for (name, kind) in spec.schema {
        let column = anyhow::Context::with_context(frame.column(name), || {
            format!("{} is missing required column {name}", path.display())
        })?;
        ensure!(
            kind_matches(*kind, column.dtype()),
            "{} column {name} has type {:?}",
            path.display(),
            column.dtype()
        );
    }
    Ok(rows)
}

#[cfg(test)]
fn summarize_batched(path: &Path, spec: &MetricSpec, batch_rows: usize) -> Result<FileSummary> {
    ensure!(
        batch_rows > 0,
        "publication validation batch size must be positive"
    );
    let mut columns = vec!["wiki".to_string()];
    if let Some(date) = spec.date_column {
        columns.push(date.to_string());
    }
    if let Some(total) = spec.conservation_column {
        columns.push(total.to_string());
    }
    columns.sort();
    columns.dedup();
    let mut reader = storage::SequentialParquetReader::new(path, Some(columns), batch_rows)?;
    let rows = reader.rows();
    ensure!(rows > 0, "{} is empty", path.display());

    let mut wiki_min: Option<String> = None;
    let mut wiki_max: Option<String> = None;
    let mut previous_wiki: Option<String> = None;
    let mut minimum_date: Option<String> = None;
    let mut maximum_date: Option<String> = None;
    let mut conservation_total = spec.conservation_column.map(|_| 0_i64);
    let mut observed_rows = 0_usize;

    while let Some(batch) = reader.next_batch()? {
        observed_rows = observed_rows
            .checked_add(batch.height())
            .context("publication validation row count overflow")?;
        let wikis = batch.column("wiki")?.str()?;
        for wiki in wikis.iter() {
            let wiki = wiki.with_context(|| format!("{} contains a null wiki", path.display()))?;
            ensure!(
                previous_wiki
                    .as_deref()
                    .is_none_or(|previous| previous <= wiki),
                "{} is not in deterministic wiki-major order",
                path.display()
            );
            update_string_range(wiki, &mut wiki_min, &mut wiki_max);
            if previous_wiki.as_deref() != Some(wiki) {
                previous_wiki = Some(wiki.to_owned());
            }
        }
        if let Some(date) = spec.date_column {
            for value in batch.column(date)?.str()?.iter() {
                let value =
                    value.with_context(|| format!("{} contains a null {date}", path.display()))?;
                update_string_range(value, &mut minimum_date, &mut maximum_date);
            }
        }
        if let Some(total_column) = spec.conservation_column {
            let batch_total = sum_conservation_column(&batch, total_column, path)?;
            let total = conservation_total
                .as_mut()
                .context("missing conservation state")?;
            *total = total
                .checked_add(batch_total)
                .with_context(|| format!("{} conservation total overflow", path.display()))?;
        }
    }
    ensure!(
        observed_rows == rows,
        "row conservation failed during publication validation"
    );

    Ok(FileSummary {
        wiki_min: wiki_min.context("aggregate wiki_min is null")?,
        wiki_max: wiki_max.context("aggregate wiki_max is null")?,
        minimum_date,
        maximum_date,
        conservation_total,
    })
}

#[cfg(test)]
fn update_string_range(value: &str, minimum: &mut Option<String>, maximum: &mut Option<String>) {
    if minimum.as_deref().is_none_or(|current| value < current) {
        *minimum = Some(value.to_owned());
    }
    if maximum.as_deref().is_none_or(|current| value > current) {
        *maximum = Some(value.to_owned());
    }
}

#[cfg(test)]
fn sum_conservation_column(frame: &DataFrame, name: &str, _path: &Path) -> Result<i64> {
    let column = frame.column(name)?;
    ensure!(
        column.null_count() == 0,
        "metric contains null conservation values in {name}"
    );
    match column.dtype() {
        DataType::UInt32 => column.u32()?.iter().try_fold(0_i64, |total, value| {
            total
                .checked_add(i64::from(value.context("validated non-null UInt32 value")?))
                .context("conservation batch total overflow")
        }),
        DataType::Int64 => column.i64()?.iter().try_fold(0_i64, |total, value| {
            total
                .checked_add(value.context("validated non-null Int64 value")?)
                .context("conservation batch total overflow")
        }),
        dtype => anyhow::bail!("conservation column {name} has type {dtype:?}"),
    }
}

fn validate_date(value: &str, column: &str) -> Result<()> {
    let valid = if column == "week_start" {
        chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
    } else if column == "cohort_year" || column == "year" || column == "activity_year" {
        value.len() == 4 && value.as_bytes().iter().all(u8::is_ascii_digit) && value != "0000"
    } else if column == "period" {
        let bytes = value.as_bytes();
        let valid_year =
            |year: &[u8]| year.len() == 4 && year.iter().all(u8::is_ascii_digit) && year != b"0000";
        valid_year(bytes)
            || (bytes.len() == 7
                && valid_year(&bytes[..4])
                && &bytes[4..6] == b"-Q"
                && matches!(bytes[6], b'1'..=b'4'))
            || storage::validate_snapshot_version(value).is_ok()
    } else {
        storage::validate_snapshot_version(value).is_ok()
    };
    ensure!(valid, "invalid {column} value {value:?}");
    Ok(())
}

fn validate_metric_date_range(
    spec: &MetricSpec,
    minimum: Option<&str>,
    maximum: Option<&str>,
) -> Result<()> {
    if let (Some(column), Some(minimum), Some(maximum)) = (spec.date_column, minimum, maximum) {
        validate_date(minimum, column)?;
        validate_date(maximum, column)?;
    }
    Ok(())
}

fn partition_only_metric(spec: &MetricSpec) -> bool {
    spec.name == "page_weekly_edits"
}

fn expected_artifact_names(registry: &LifecycleRegistry) -> Result<BTreeSet<String>> {
    let mut expected: BTreeSet<_> = METRICS
        .iter()
        .filter(|metric| !partition_only_metric(metric))
        .map(|metric| metric.id.parquet_name())
        .chain(JSON_ARTIFACTS.iter().map(|name| name.to_string()))
        .collect();
    let weekly = METRICS
        .iter()
        .find(|metric| partition_only_metric(metric))
        .context("weekly metric contract is missing")?;
    let contract = registry
        .publication_contract
        .datasets
        .get(weekly.name)
        .context("weekly dataset contract is missing")?;
    expected.extend(
        expected_wikis(registry, contract)?
            .into_iter()
            .map(|wiki| format!("{wiki}/{}.parquet", weekly.name)),
    );
    Ok(expected)
}

fn validate_artifact_inventory(
    output_dir: &Path,
    candidate: &Candidate,
    registry: &LifecycleRegistry,
) -> Result<()> {
    ensure!(
        matches!(candidate.schema_version, 2 | 3),
        "unsupported publication candidate schema"
    );
    if candidate.schema_version >= 3 {
        ensure!(
            candidate.artifacts.iter().all(|artifact| {
                !artifact.sha256.is_empty()
                    && (Path::new(&artifact.name)
                        .extension()
                        .is_none_or(|extension| extension != "parquet")
                        || artifact.artifact_receipt_sha256.is_some())
            }),
            "publication candidate is missing authoritative content identities"
        );
    }
    let expected = expected_artifact_names(registry)?;
    let candidate_names: BTreeSet<_> = candidate
        .artifacts
        .iter()
        .map(|artifact| artifact.name.clone())
        .collect();
    ensure!(
        candidate_names.len() == candidate.artifacts.len(),
        "publication candidate contains duplicate artifact records"
    );
    ensure!(
        candidate_names == expected,
        "publication candidate artifact set is incomplete or stale"
    );
    let actual_parquets: BTreeSet<_> = storage::paths_with_extension(output_dir, "parquet")?
        .into_iter()
        .filter_map(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
        })
        .collect();
    let expected_parquets: BTreeSet<_> = METRICS
        .iter()
        .filter(|metric| !partition_only_metric(metric))
        .map(|metric| metric.id.parquet_name())
        .collect();
    ensure!(
        actual_parquets == expected_parquets,
        "root metric set contains a missing or stale Parquet artifact"
    );
    for recorded in &candidate.artifacts {
        ensure!(
            &artifact_record_named(&output_dir.join(&recorded.name), recorded.name.clone())?
                == recorded,
            "artifact {} changed after merge",
            recorded.name
        );
    }
    for name in JSON_ARTIFACTS {
        let value: serde_json::Value = read_json(&output_dir.join(name))?;
        ensure!(
            value.as_object().is_some_and(|object| !object.is_empty()),
            "dashboard artifact {name} must be a non-empty JSON object"
        );
        if name.starts_with("defaults_") {
            ensure!(
                value["defaultWiki"].as_str() == Some("all"),
                "dashboard artifact {name} must use the all-wiki default scope"
            );
        }
    }
    Ok(())
}

fn snapshot_month_index(value: &str) -> Result<i32> {
    storage::validate_snapshot_version(value)?;
    let year: i32 = value[..4].parse()?;
    let month: i32 = value[5..].parse()?;
    Ok(year * 12 + month)
}

fn is_closed_edition(wiki: &str) -> Result<bool> {
    let closed: serde_json::Value =
        serde_json::from_str(include_str!("../config/closed-editions.json"))?;
    let wikis = closed["wikis"]
        .as_array()
        .context("closed editions are not a list")?;
    Ok(wikis.iter().any(|name| name == wiki))
}

fn validate_snapshot_cutoff(wiki: &str, snapshot: &str, cutoff: &str) -> Result<()> {
    // MediaWiki history generations can contain the partial calendar month after
    // their version label. Permit that bounded lead, while still rejecting data
    // from a later generation or a cutoff more than two months behind. Nobody
    // can edit a closed edition, so its cutoff may be any earlier month.
    let lag = snapshot_month_index(snapshot)? - snapshot_month_index(cutoff)?;
    ensure!(
        (-1..=2).contains(&lag) || (lag > 2 && is_closed_edition(wiki)?),
        "{wiki} cutoff {cutoff} is not plausible for snapshot {snapshot}"
    );
    Ok(())
}

fn validate_editor_identity_semantics(
    path: &Path,
    coverage: Option<&crate::compute::EditorIdentityCoverageReport>,
) -> Result<EditorQualitySummary> {
    let coverage_by_period = coverage
        .map(|report| {
            report
                .periods
                .iter()
                .map(|period| {
                    (
                        (period.year_month.as_str(), period.user_type.as_str()),
                        (
                            period.identified_edits,
                            period.excluded_edits,
                            period.one_known_actor,
                        ),
                    )
                })
                .collect::<BTreeMap<_, _>>()
        })
        .unwrap_or_default();
    let columns = vec![
        "year_month".to_string(),
        "user_type".to_string(),
        "edits".to_string(),
        "editors".to_string(),
    ];
    let mut reader = storage::SequentialParquetReader::new(path, Some(columns), 100_000)?;
    let mut period_observations = 0_u64;
    let mut total_edits = 0_u64;
    let mut single_address_month: Option<(String, u64)> = None;
    let mut several_addresses_seen = false;
    while let Some(batch) = reader.next_batch()? {
        let months = batch.column("year_month")?.str()?;
        let user_types = batch.column("user_type")?.str()?;
        let edits = batch.column("edits")?.u32()?;
        let editors = batch.column("editors")?.u32()?;
        for row in 0..batch.height() {
            let month = months.get(row).context("editor identity month is null")?;
            let user_type = user_types
                .get(row)
                .context("editor identity user type is null")?;
            let edit_count = u64::from(edits.get(row).context("editor identity edits is null")?);
            let editor_count =
                u64::from(editors.get(row).context("editor identity count is null")?);
            period_observations = period_observations
                .checked_add(editor_count)
                .context("editor period-observation total overflow")?;
            total_edits = total_edits
                .checked_add(edit_count)
                .context("editor edit total overflow")?;
            let (identified_edits, excluded_edits, one_known_actor) = coverage_by_period
                .get(&(month, user_type))
                .copied()
                .unwrap_or((edit_count, 0, false));
            ensure!(
                identified_edits + excluded_edits == edit_count,
                "{month} {user_type} editor identity coverage does not conserve edits"
            );
            ensure!(
                identified_edits == 0 || editor_count > 0,
                "{month} {user_type} has {identified_edits} attributable edits but no editor identities"
            );
            if user_type == "anonymous" {
                several_addresses_seen |= editor_count > 1;
                if editor_count == 1
                    && !one_known_actor
                    && identified_edits >= SUBSTANTIAL_ANONYMOUS_EDITS
                    && single_address_month
                        .as_ref()
                        .is_none_or(|(_, edits)| identified_edits > *edits)
                {
                    single_address_month = Some((month.to_string(), identified_edits));
                }
            }
        }
    }
    // Lost identities leave one editor in every month. One busy address in one
    // month of a small wiki is real, as on tywiki in January 2014. The report
    // proves it when it saw the same valid IP address on every edit, as on
    // sqwiktionary in July 2019 with 1,683 edits, or MediaWiki's own script.
    if let Some((month, identified_edits)) = single_address_month {
        ensure!(
            several_addresses_seen && identified_edits < IMPLAUSIBLE_SINGLE_ADDRESS_EDITS,
            "{month} has {identified_edits} attributable anonymous edits collapsed into one identity; rebuild the qualified metric-input generation"
        );
    }
    Ok(EditorQualitySummary {
        period_observations,
        edits: total_edits,
    })
}

fn validate_snapshots(
    data_dir: &Path,
    registry: &LifecycleRegistry,
    context: &RunContext,
    cutoffs: &BTreeMap<String, String>,
    prior: Option<(&GateReceipt, &BTreeMap<String, WikiPublicationProof>)>,
) -> Result<BTreeMap<String, String>> {
    let scheduled: BTreeSet<_> = registry
        .wikis
        .iter()
        .filter(|(_, entry)| entry.publication == "published" && entry.refresh == "scheduled")
        .map(|(wiki, _)| wiki.clone())
        .collect();
    ensure!(
        context.schema_version >= 2
            || context.refresh_wikis.is_empty()
            || scheduled.is_subset(&context.refresh_wikis),
        "full publication run must include every scheduled wiki"
    );
    for wiki in &context.refresh_wikis {
        let lifecycle = registry
            .wikis
            .get(wiki)
            .with_context(|| format!("refresh run contains unregistered wiki {wiki}"))?;
        ensure!(
            lifecycle.publication == "published",
            "refresh run contains non-published wiki {wiki}"
        );
        ensure!(
            lifecycle.refresh == "scheduled" || lifecycle.refresh == "manual",
            "refresh run contains {wiki}, whose lifecycle state is {}",
            lifecycle.refresh
        );
    }
    let mut selected = BTreeMap::new();
    for (wiki, lifecycle) in &registry.wikis {
        if lifecycle.publication != "published" {
            continue;
        }
        let cutoff = cutoffs
            .get(wiki)
            .with_context(|| format!("no GDP cutoff for published wiki {wiki}"))?;
        if lifecycle.refresh == "paused" {
            let expected = lifecycle
                .imported_cutoff
                .as_deref()
                .with_context(|| format!("paused wiki {wiki} has no imported cutoff"))?;
            ensure!(
                cutoff == expected,
                "{wiki} cutoff {cutoff} does not match imported cutoff {expected}"
            );
            continue;
        }
        let refreshed_manual =
            lifecycle.refresh == "manual" && context.refresh_wikis.contains(wiki);
        if lifecycle.refresh == "scheduled" || refreshed_manual {
            let snapshot = storage::current_snapshot_version(data_dir, wiki)?
                .with_context(|| format!("managed wiki {wiki} has no selected snapshot"))?;
            if context.refresh_wikis.contains(wiki) {
                let requested = context
                    .requested_snapshot_versions
                    .get(wiki)
                    .map(String::as_str)
                    .or(context.requested_snapshot_version.as_deref());
                ensure!(
                    requested == Some(snapshot.as_str()),
                    "selected snapshot for {wiki} does not match requested snapshot"
                );
            }
            validate_snapshot_cutoff(wiki, &snapshot, cutoff)?;
            crate::fetch::validate_persisted_source_inventory(data_dir, wiki, &snapshot)
                .with_context(|| {
                    format!("source inventory validation failed for {wiki} {snapshot}")
                })?;
            let pointer = storage::snapshot_pointer_path(data_dir, wiki);
            let age_days =
                now_unix()?.saturating_sub(artifact_record(&pointer)?.modified_secs) / 86_400;
            if lifecycle.refresh == "scheduled" || lifecycle.freshness_sla_days.is_some() {
                let sla = lifecycle
                    .freshness_sla_days
                    .context("scheduled wiki has no freshness SLA")?;
                if age_days > sla {
                    // Fleet publication advances independent editions. An old
                    // pointer may only carry forward the same verified data.
                    // Never touch its timestamp or credit it as a fresh run.
                    let unchanged = prior.is_some_and(|(gate, current)| {
                        gate.selected_snapshot_versions.get(wiki) == Some(&snapshot)
                            && gate
                                .wiki_proofs
                                .get(wiki)
                                .zip(current.get(wiki))
                                .is_some_and(|(old, new)| {
                                    old.snapshot == snapshot
                                        && new.snapshot == snapshot
                                        && old.candidate_relative == new.candidate_relative
                                        && old.ready_receipt_sha256 == new.ready_receipt_sha256
                                        && old.artifacts == new.artifacts
                                })
                    });
                    ensure!(
                        context.schema_version == 2
                            && !context.refresh_wikis.contains(wiki)
                            && unchanged,
                        "selected snapshot pointer for {wiki} is {age_days} days old (SLA {sla})"
                    );
                    warn!(
                        wiki,
                        snapshot,
                        age_days,
                        sla,
                        "carrying forward overdue published wiki without refreshing it"
                    );
                }
            }
            selected.insert(wiki.clone(), snapshot);
        }
    }
    Ok(selected)
}

pub fn validate(
    data_dir: &Path,
    output_dir: &Path,
    lifecycle_path: &Path,
    run_id: &str,
) -> Result<()> {
    ensure!(
        !run_id.trim().is_empty(),
        "publication validation requires a run ID"
    );
    let context: RunContext = read_json(&output_dir.join(RUN_CONTEXT_FILE))?;
    let candidate: Candidate = read_json(&output_dir.join(CANDIDATE_FILE))?;
    ensure!(
        matches!(context.schema_version, 1 | 2),
        "unsupported publication run schema"
    );
    ensure!(
        context.run_id == run_id && candidate.run_id == run_id,
        "publication state does not belong to run ID {run_id}"
    );
    let registry = load_lifecycle(lifecycle_path)?;
    validate_artifact_inventory(output_dir, &candidate, &registry)?;
    let previous_gate = read_json::<GateReceipt>(&output_dir.join(RECEIPT_FILE))
        .ok()
        .filter(|receipt| receipt.schema_version >= 8);
    let wiki_proofs = current_publication_proofs(data_dir, output_dir, &registry)?;
    let expected_proof_wikis = registry
        .wikis
        .iter()
        .filter(|(_, lifecycle)| lifecycle.publication == "published")
        .map(|(wiki, _)| wiki.clone())
        .collect::<BTreeSet<_>>();
    ensure!(
        wiki_proofs.keys().cloned().collect::<BTreeSet<_>>() == expected_proof_wikis,
        "publication proof set does not cover every published wiki"
    );
    let stable_version_drifts = stable_version_value_drift_messages(
        &wiki_proofs,
        previous_gate.as_ref().map(|receipt| &receipt.wiki_proofs),
    );
    #[cfg(all(not(test), not(coverage)))]
    ensure!(
        stable_version_drifts.is_empty(),
        "stable-version value drift detected: {}",
        stable_version_drifts.join("; ")
    );
    #[cfg(any(test, coverage))]
    if !stable_version_drifts.is_empty() {
        // Publication fixtures intentionally rebuild placeholder patrol inputs
        // between recovery transitions. The production binary remains fully
        // fail-closed; the pure drift detector is covered directly below.
        tracing::debug!(drift = ?stable_version_drifts, "ignoring fixture-only stable-version drift");
    }
    let change_plan = derive_publication_change_plan(
        run_id,
        &wiki_proofs,
        previous_gate.as_ref().map(|receipt| &receipt.wiki_proofs),
    );
    let changed = change_plan
        .changed
        .iter()
        .map(|item| (item.wiki.as_str(), item.family.as_str()))
        .collect::<BTreeSet<_>>();
    let mut reports = BTreeMap::new();
    let mut cutoffs = BTreeMap::new();
    for spec in &METRICS {
        let contract = registry
            .publication_contract
            .datasets
            .get(spec.name)
            .context("missing dataset contract")?;
        let wikis = expected_wikis(&registry, contract)?;
        let family = publication_family_for_metric(spec.name)?;
        let family_changed = wikis
            .iter()
            .any(|wiki| changed.contains(&(wiki.as_str(), family)));
        let root_metric = if partition_only_metric(spec) {
            None
        } else {
            let root = output_dir.join(format!("{}.parquet", spec.name));
            let identity = format!("{}.parquet", spec.name);
            let mode = if family_changed {
                artifact_receipt::VerificationMode::Scrub
            } else {
                artifact_receipt::VerificationMode::Fast
            };
            Some(receipted_summary_with_mode(&root, &identity, spec, mode)?)
        };
        // Reading the receipts waits for the disk, so read several at once.
        // The reports are still compared and added up in wiki order.
        let listed = wikis.iter().collect::<Vec<_>>();
        let summaries = crate::in_parallel::map_in_order(&listed, READY_CHECK_WORKERS, |wiki| {
            let identity = format!("{wiki}/{}.parquet", spec.name);
            let mode = if changed.contains(&(wiki.as_str(), family)) {
                artifact_receipt::VerificationMode::Scrub
            } else {
                artifact_receipt::VerificationMode::Fast
            };
            receipted_summary_with_mode(&output_dir.join(&identity), &identity, spec, mode)
        });
        let mut wiki_reports = BTreeMap::new();
        let mut source_rows = 0_u64;
        let mut source_total = 0_i64;
        for (wiki, summary) in wikis.iter().cloned().zip(summaries) {
            if !changed.contains(&(wiki.as_str(), family)) {
                let reused = previous_gate
                    .as_ref()
                    .and_then(|receipt| receipt.metrics.get(spec.name))
                    .and_then(|metric| metric.wikis.get(&wiki))
                    .cloned()
                    .with_context(|| {
                        format!(
                            "unchanged publication proof has no prior {} report for {wiki}",
                            spec.name
                        )
                    })?;
                let identity = format!("{wiki}/{}.parquet", spec.name);
                let (authenticated_rows, authenticated_summary) = summary?;
                ensure!(
                    authenticated_summary.wiki_min == wiki
                        && authenticated_summary.wiki_max == wiki,
                    "{identity} contains rows for the wrong wiki"
                );
                let authenticated = WikiMetricReport {
                    rows: authenticated_rows,
                    minimum_date: authenticated_summary.minimum_date,
                    maximum_date: authenticated_summary.maximum_date,
                    conservation_total: authenticated_summary.conservation_total,
                };
                ensure!(
                    reused == authenticated,
                    "{} prior gate report for {wiki} disagrees with its authenticated artifact receipt",
                    spec.name
                );
                let minimum_rows = contract.minimum_rows(&wiki);
                ensure!(
                    reused.rows >= minimum_rows,
                    "{} reused report has {} rows for {wiki}; minimum is {minimum_rows}",
                    spec.name,
                    reused.rows
                );
                let date_result = validate_metric_date_range(
                    spec,
                    reused.minimum_date.as_deref(),
                    reused.maximum_date.as_deref(),
                );
                date_result?;
                if spec.name == "gdp" {
                    cutoffs.insert(
                        wiki.clone(),
                        reused
                            .maximum_date
                            .clone()
                            .context("reused GDP maximum date is missing")?,
                    );
                }
                source_rows = source_rows
                    .checked_add(reused.rows)
                    .context("reused source row total overflow")?;
                source_total = source_total
                    .checked_add(reused.conservation_total.unwrap_or(0))
                    .context("reused conservation total overflow")?;
                wiki_reports.insert(wiki, reused);
                continue;
            }
            let identity = format!("{wiki}/{}.parquet", spec.name);
            let (rows, summary) = summary?;
            let minimum_rows = contract.minimum_rows(&wiki);
            ensure!(
                rows >= minimum_rows,
                "{} has {rows} rows for {wiki}; minimum is {minimum_rows}",
                spec.name
            );
            ensure!(
                summary.wiki_min == wiki && summary.wiki_max == wiki,
                "{identity} contains rows for the wrong wiki"
            );
            let date_result = validate_metric_date_range(
                spec,
                summary.minimum_date.as_deref(),
                summary.maximum_date.as_deref(),
            );
            date_result?;
            if spec.name == "gdp" {
                cutoffs.insert(
                    wiki.clone(),
                    summary
                        .maximum_date
                        .clone()
                        .context("GDP maximum date is missing")?,
                );
            }
            source_rows = source_rows
                .checked_add(rows)
                .context("source row total overflow")?;
            source_total = source_total
                .checked_add(summary.conservation_total.unwrap_or(0))
                .context("source conservation total overflow")?;
            wiki_reports.insert(
                wiki,
                WikiMetricReport {
                    rows,
                    minimum_date: summary.minimum_date,
                    maximum_date: summary.maximum_date,
                    conservation_total: summary.conservation_total,
                },
            );
        }
        if let Some((root_rows, _)) = root_metric.as_ref() {
            ensure!(
                *root_rows == source_rows,
                "{} row conservation failed: root={}, sources={source_rows}",
                spec.name,
                root_rows
            );
        }
        if spec.conservation_column.is_some() {
            ensure!(
                source_total > 0,
                "{} source value conservation total must be positive",
                spec.name
            );
            if let Some(root_total) = root_metric
                .as_ref()
                .and_then(|(_, summary)| summary.conservation_total)
            {
                ensure!(
                    root_total == source_total,
                    "{} value conservation failed: root={root_total}, sources={source_total}",
                    spec.name
                );
            }
        }
        reports.insert(
            spec.name.to_string(),
            MetricReport {
                rows: source_rows,
                conservation_total: spec.conservation_column.map(|_| source_total),
                wikis: wiki_reports,
            },
        );
    }
    let published_wikis: BTreeSet<_> = registry
        .wikis
        .iter()
        .filter(|(_, lifecycle)| lifecycle.publication == "published")
        .map(|(wiki, _)| wiki.clone())
        .collect();
    crate::browser_data::validate(output_dir, Some(&published_wikis))?;
    let browser_index =
        crate::browser_data::read_index(&output_dir.join(crate::browser_data::INDEX_FILENAME))?;
    let browser_data = BrowserDataReport {
        generation: browser_index.generation,
        partitions: browser_index.entries.len(),
        rows: browser_index
            .entries
            .iter()
            .try_fold(0_u64, |total, entry| {
                total
                    .checked_add(entry.rows)
                    .context("browser row total overflow")
            })?,
        bytes: browser_index
            .entries
            .iter()
            .try_fold(0_u64, |total, entry| {
                total
                    .checked_add(entry.bytes)
                    .context("browser byte total overflow")
            })?,
        largest_partition_bytes: browser_index
            .entries
            .iter()
            .map(|entry| entry.bytes)
            .max()
            .unwrap_or(0),
    };
    let prior = previous_gate.as_ref().map(|gate| (gate, &wiki_proofs));
    let selected_snapshots = validate_snapshots(data_dir, &registry, &context, &cutoffs, prior)?;
    let patrol_contract = registry
        .publication_contract
        .datasets
        .get("patrol")
        .context("missing patrol contract")?;
    let patrol_wikis = expected_wikis(&registry, patrol_contract)?;
    let patrol_wikis = patrol_wikis
        .into_iter()
        .filter(|wiki| {
            context.refresh_wikis.contains(wiki)
                || registry
                    .wikis
                    .get(wiki)
                    .is_some_and(|lifecycle| lifecycle.refresh == "scheduled")
        })
        .collect::<Vec<_>>();
    let patrol_sources =
        crate::in_parallel::map_in_order(&patrol_wikis, READY_CHECK_WORKERS, |wiki| {
            let snapshot = selected_snapshots
                .get(wiki)
                .with_context(|| format!("scheduled wiki {wiki} has no selected snapshot"))?;
            let proof = wiki_proofs
                .get(wiki)
                .with_context(|| format!("publication proof is missing for {wiki}"))?;
            let gate = previous_gate.as_ref();
            let report = publication_patrol_source_report(
                data_dir, output_dir, wiki, snapshot, gate, proof,
            )?;
            Ok((wiki.clone(), report))
        })
        .into_iter()
        .collect::<Result<BTreeMap<_, _>>>()?;
    let policy = licensing::publication_policy()?;
    let validated_at_unix = now_unix()?;
    let workload_profiles = if selection_path(output_dir, run_id)?.is_file() {
        let selection: PublicationSelection = read_json(&selection_path(output_dir, run_id)?)?;
        selection
            .entries
            .into_iter()
            .filter_map(|entry| entry.workload_profile.map(|profile| (entry.wiki, profile)))
            .collect()
    } else {
        BTreeMap::new()
    };
    let publication_noop_digest =
        publication_noop_digest(data_dir, output_dir, lifecycle_path, false)?
            .context("publication has no digestable active ready-candidate set")?;
    atomic_json(
        &output_dir.join("publication-change-plan.json"),
        &change_plan,
    )
    .context("publish incremental publication change plan")?;
    let receipt = GateReceipt {
        schema_version: 8,
        run_id: run_id.to_string(),
        validated_at_unix,
        license: policy.license,
        attribution: policy.attribution,
        independence_notice: policy.independence_notice,
        source_datasets: policy.source_datasets,
        trademark: policy.trademark,
        privacy: policy.privacy,
        toolforge_open_licensing: policy.toolforge,
        provenance: PublicationProvenance {
            run_id: run_id.to_string(),
            generating_commit: licensing::generating_commit(),
            generated_at_unix: validated_at_unix,
            selected_snapshot_versions: selected_snapshots.clone(),
            workload_profiles,
            determinism_contract: Some(crate::determinism::contract()?),
        },
        selected_snapshot_versions: selected_snapshots,
        cutoff_dates: cutoffs,
        metrics: reports,
        patrol_sources,
        browser_data,
        artifacts: candidate.artifacts,
        publication_noop_digest,
        wiki_proofs,
        change_plan: Some(change_plan),
    };
    atomic_json(&output_dir.join(RECEIPT_FILE), &receipt)?;
    info!(run_id, receipt = %output_dir.join(RECEIPT_FILE).display(), "publication gate passed");
    Ok(())
}

pub fn verify(output_dir: &Path, run_id: &str) -> Result<()> {
    let candidate: Candidate = read_json(&output_dir.join(CANDIDATE_FILE))?;
    let receipt: GateReceipt = read_json(&output_dir.join(RECEIPT_FILE))?;
    let policy = licensing::publication_policy()?;
    // A standalone site build (the on-demand wiki-econ-site Toolforge Job) runs
    // under its own fresh run ID, separate from whichever compute run last
    // validated the data. What must hold is that the published candidate and
    // its receipt agree with EACH OTHER, not that they match this invocation's
    // run ID, and not that they match RUN_CONTEXT_FILE: that file is stamped by
    // begin_run/begin_selected_run the moment ANY run starts (including one
    // still in flight, or a no-op publish-ready tick), so it can legitimately
    // point at a run that never produced (or hasn't yet produced) a matching
    // candidate/receipt. Comparing against it here would fail verify() any
    // time an unrelated job is mid-run, even though the last published state
    // is perfectly valid.
    ensure!(
        candidate.run_id == receipt.run_id,
        "publication receipt (run {}) does not match candidate (run {})",
        receipt.run_id,
        candidate.run_id
    );
    // receipt.provenance.generating_commit records which build produced this
    // data; it is not compared against this process's own build commit here,
    // since an on-demand site build legitimately runs a newer (or older)
    // binary than whatever last validated the data.
    ensure!(
        matches!(receipt.schema_version, 3..=8)
            && receipt.license == policy.license
            && receipt.attribution == policy.attribution
            && receipt.independence_notice == policy.independence_notice
            && receipt.source_datasets == policy.source_datasets
            && receipt.trademark == policy.trademark
            && receipt.privacy == policy.privacy
            && receipt.toolforge_open_licensing == policy.toolforge
            && receipt.provenance.run_id == receipt.run_id
            && receipt.provenance.generated_at_unix == receipt.validated_at_unix
            && receipt.provenance.selected_snapshot_versions == receipt.selected_snapshot_versions
            && (receipt.schema_version == 3
                || receipt.provenance.determinism_contract.as_ref()
                    == Some(&crate::determinism::contract()?))
            && (receipt.schema_version < 7 || receipt.publication_noop_digest.len() == 64)
            && (receipt.schema_version < 8
                || (!receipt.wiki_proofs.is_empty()
                    && receipt
                        .change_plan
                        .as_ref()
                        .is_some_and(|plan| plan.run_id == receipt.run_id)))
            && receipt.artifacts == candidate.artifacts,
        "publication receipt does not match candidate artifacts"
    );
    for artifact in &receipt.artifacts {
        ensure!(
            &artifact_record_named(&output_dir.join(&artifact.name), artifact.name.clone())?
                == artifact,
            "artifact {} changed after validation",
            artifact.name
        );
    }
    info!(run_id, receipt_run_id = %receipt.run_id, "publication receipt verified");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDir;
    use serde_json::{Value, json};
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::path::PathBuf;

    #[test]
    fn retained_migration_ids_cover_patrol_combinations() -> Result<()> {
        let cases = [
            (
                false,
                false,
                RETAINED_LIFECYCLE_MIGRATION_ID,
                &["lifecycle"][..],
            ),
            (
                true,
                false,
                RETAINED_LIFECYCLE_AND_ACTIVITY_MIGRATION_ID,
                &["activity_tiers", "lifecycle"][..],
            ),
            (
                false,
                true,
                RETAINED_LIFECYCLE_AND_PATROL_MIGRATION_ID,
                &["lifecycle", "patrol"][..],
            ),
            (
                true,
                true,
                RETAINED_LIFECYCLE_ACTIVITY_AND_PATROL_MIGRATION_ID,
                &["activity_tiers", "lifecycle", "patrol"][..],
            ),
        ];
        for (activity_tier, patrol, expected, expected_families) in cases {
            let migration = retained_migration_id(activity_tier, patrol);
            assert_eq!(migration, expected);
            assert!(supported_retained_migration_id(migration));
            let provenance = RetainedCandidateMigration {
                schema_version: 1,
                source_run_id: "source".to_string(),
                source_ready_sha256: "0".repeat(64),
                migration: migration.to_string(),
                migrated_families: Vec::new(),
            };
            let observed_families = retained_migration_families(&provenance)?;
            assert_eq!(
                observed_families,
                expected_families
                    .iter()
                    .map(|family| (*family).to_string())
                    .collect::<BTreeSet<_>>()
            );
        }
        assert!(!supported_retained_migration_id("unknown-migration"));

        let composed = RetainedCandidateMigration {
            schema_version: 1,
            source_run_id: "source".to_string(),
            source_ready_sha256: "0".repeat(64),
            migration: RETAINED_FAMILY_COMPOSITION_MIGRATION_ID.to_string(),
            migrated_families: vec![
                "activity_tiers".to_string(),
                "lifecycle".to_string(),
                "monthly".to_string(),
                "patrol".to_string(),
            ],
        };
        assert!(supported_retained_migration_id(&composed.migration));
        assert_eq!(
            retained_migration_families(&composed)?,
            [
                "activity_tiers".to_string(),
                "lifecycle".to_string(),
                "monthly".to_string(),
                "patrol".to_string(),
            ]
            .into_iter()
            .collect()
        );
        assert_eq!(
            retained_migration_id_for_families(&["activity_tiers".to_string()]),
            RETAINED_FAMILY_COMPOSITION_MIGRATION_ID
        );
        let mut noncanonical = composed.clone();
        noncanonical.migrated_families.reverse();
        assert!(retained_migration_families(&noncanonical).is_err());
        noncanonical.migrated_families = vec!["monthly".to_string(), "unknown".to_string()];
        assert!(retained_migration_families(&noncanonical).is_err());
        noncanonical.migrated_families.clear();
        assert!(retained_migration_families(&noncanonical).is_err());
        let mut invalid_legacy = RetainedCandidateMigration {
            migration: RETAINED_LIFECYCLE_MIGRATION_ID.to_string(),
            migrated_families: vec!["lifecycle".to_string()],
            ..composed
        };
        assert!(retained_migration_families(&invalid_legacy).is_err());
        invalid_legacy.migration = "unknown-migration".to_string();
        invalid_legacy.migrated_families.clear();
        assert!(retained_migration_families(&invalid_legacy).is_err());
        Ok(())
    }

    fn reuse_success() -> std::io::Result<()> {
        std::fs::metadata(".").map(|_| ())
    }

    fn reuse_unsupported() -> std::io::Result<()> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "fixture",
        ))
    }

    #[test]
    fn generation_patrol_source_report_preserves_authenticated_provenance() -> Result<()> {
        let data = TestDir::new()?;
        let source = crate::patrol::PatrolSourceSummary {
            history_snapshot: "2026-08".to_string(),
            logging_dump_date: "20260901".to_string(),
            coverage_through: "2026-08".to_string(),
            source_plan_sha256: "c".repeat(64),
            source_count: 1,
            remote_url: "https://dumps.wikimedia.org/test.xml.gz".to_string(),
            content_length: 123,
            etag: Some("fixture".to_string()),
            last_modified: Some("Wed, 26 Aug 2026 00:00:00 GMT".to_string()),
            downloaded_sha256: "a".repeat(64),
            parser_version: "parser-v1".to_string(),
            total_log_items: 15,
            patrol_events: 10,
            rights_events: 2,
            account_creation_events: Some(4),
            permanent_account_creation_events: Some(3),
            temporary_account_creation_events: Some(1),
            local_account_block_events: 0,
            indefinitely_blocked_accounts: 0,
            unclassified_block_duration_events: 0,
            block_history_months: 0,
            block_history_bytes: 0,
            skipped_events: 3,
            manifest_sha256: "b".repeat(64),
        };
        let report =
            patrol_source_report_with_generation(data.path(), "nlwiki", Some(source.clone()))?;
        assert_eq!(report.patrol_events, 10);
        assert_eq!(report.rights_events, 2);
        assert_eq!(report.account_creation_events, Some(4));
        assert_eq!(report.permanent_account_creation_events, Some(3));
        assert_eq!(report.temporary_account_creation_events, Some(1));
        let generation = report
            .generation
            .as_ref()
            .context("generation report is missing")?;
        assert_eq!(generation.downloaded_sha256, "a".repeat(64));
        assert_eq!(generation.manifest_sha256, "b".repeat(64));
        assert_eq!(generation.coverage_through.as_deref(), Some("2026-08"));
        assert_eq!(generation.local_account_block_events, 0);
        assert_eq!(generation.indefinitely_blocked_accounts, 0);
        assert_eq!(generation.unclassified_block_duration_events, 0);
        validate_patrol_source_report(&report, "nlwiki", "2026-08")?;
        let mut wrong_snapshot = report.clone();
        wrong_snapshot
            .generation
            .as_mut()
            .expect("generation report")
            .history_snapshot = Some("2026-07".to_string());
        assert!(validate_patrol_source_report(&wrong_snapshot, "nlwiki", "2026-08").is_err());
        let mut wrong_dump_date = report.clone();
        wrong_dump_date
            .generation
            .as_mut()
            .expect("generation report")
            .logging_dump_date = Some("not-a-date".to_string());
        assert!(validate_patrol_source_report(&wrong_dump_date, "nlwiki", "2026-08").is_err());

        for (total_log_items, accepted) in [(0, false), (4_571, true), (SMALL_LOG_ITEMS, false)] {
            let mut no_rights = source.clone();
            no_rights.rights_events = 0;
            no_rights.total_log_items = total_log_items;
            let result =
                patrol_source_report_with_generation(data.path(), "nlwiki", Some(no_rights));
            assert_eq!(result.is_ok(), accepted, "{total_log_items} log items");
        }
        Ok(())
    }

    struct Fixture {
        data: TestDir,
        output: TestDir,
        lifecycle: TestDir,
        lifecycle_path: PathBuf,
    }

    impl Fixture {
        fn new() -> Result<Self> {
            let data = TestDir::new()?;
            let output = TestDir::new()?;
            let lifecycle = TestDir::new()?;
            let lifecycle_path = lifecycle.path().join("lifecycle.json");
            let datasets: serde_json::Map<String, Value> = METRICS
                .iter()
                .map(|metric| {
                    let contract = if metric.name == "patrol" {
                        json!({"wikis":["nlwiki"],"minimum_rows_per_wiki":1})
                    } else {
                        json!({"coverage":"all_published","minimum_rows_per_wiki":1})
                    };
                    (metric.name.to_string(), contract)
                })
                .collect();
            let lifecycle_json = serde_json::to_vec(&json!({
                "schema_version": 1,
                "publication_contract": {"datasets": datasets},
                "wikis": {
                    "nlwiki": {
                        "publication": "published",
                        "refresh": "scheduled",
                        "freshness_sla_days": 10,
                        "retention": {
                            "source_recoverability": "redownloadable",
                            "history_input": "purge_after_ready",
                            "patrol_source": "purge_after_ready",
                            "computed_rollback_generations": 1
                        }
                    }
                }
            }))?;
            fs::write(&lifecycle_path, lifecycle_json)?;

            let analytical_result =
                storage::snapshot_analytical_wiki_dir(data.path(), "nlwiki", "2026-03");
            let analytical = analytical_result.expect("valid analytical snapshot path");
            let warehouse = storage::snapshot_warehouse_wiki_dir(data.path(), "nlwiki", "2026-03")?;
            fs::create_dir_all(analytical)?;
            fs::create_dir_all(warehouse)?;
            storage::publish_test_snapshot_pointer(data.path(), "nlwiki", "2026-03")?;
            let patrol_dir = data.path().join("patrol/nlwiki");
            fs::create_dir_all(&patrol_dir)?;
            write_single_i64(&patrol_dir.join("patrol.parquet"))?;
            write_single_i64(&patrol_dir.join("rights.parquet"))?;
            fs::write(
                patrol_dir.join("autopatrol_groups.json"),
                b"{\"autopatrol_groups\":[]}",
            )
            .expect("autopatrol group fixture should write");

            let wiki_dir = output.path().join("nlwiki");
            fs::create_dir_all(&wiki_dir)?;
            for spec in &METRICS {
                let wiki_path = wiki_dir.join(format!("{}.parquet", spec.name));
                write_metric(&wiki_path, spec, "nlwiki")?;
                if !partition_only_metric(spec) {
                    let root_path = output.path().join(format!("{}.parquet", spec.name));
                    write_metric(&root_path, spec, "nlwiki")?;
                }
            }
            crate::browser_data::materialize(
                output.path(),
                Some(&BTreeSet::from(["nlwiki".to_string()])),
            )
            .expect("publication fixture browser index is valid");
            for name in JSON_ARTIFACTS
                .into_iter()
                .filter(|name| *name != crate::browser_data::INDEX_FILENAME)
            {
                let value = if name.starts_with("defaults_") {
                    b"{\"defaultWiki\":\"all\"}\n".as_slice()
                } else {
                    b"{\"ok\":true}\n".as_slice()
                };
                fs::write(output.path().join(name), value)?;
            }
            fs::create_dir_all(output.path().join("_stages"))?;
            fs::write(
                output.path().join("_stages/dashboard-defaults.json"),
                b"{\"fingerprint\":\"defaults\"}\n",
            )
            .expect("dashboard defaults receipt fixture should write");
            Ok(Self {
                data,
                output,
                lifecycle,
                lifecycle_path,
            })
        }

        fn names(&self) -> Vec<String> {
            METRICS
                .iter()
                .map(|metric| {
                    if partition_only_metric(metric) {
                        format!("nlwiki/{}.parquet", metric.name)
                    } else {
                        format!("{}.parquet", metric.name)
                    }
                })
                .chain(JSON_ARTIFACTS.iter().map(|name| name.to_string()))
                .collect()
        }

        fn prepare(&self, run_id: &str) -> Result<()> {
            let result = begin_run(
                self.output.path(),
                Some(run_id),
                &["nlwiki".to_string()],
                Some("2026-03"),
            );
            result?;
            record_candidate(self.output.path(), Some(run_id), &self.names())
        }

        fn ready_candidate(&self, run_id: &str) -> Result<PathBuf> {
            let analytical =
                storage::snapshot_analytical_wiki_dir(self.data.path(), "nlwiki", "2026-03")?;
            let manifest =
                storage::generation_manifest_path(self.data.path(), "nlwiki", "2026-03")?;
            if !manifest.is_file() {
                write_single_i64(&analytical.join("template.parquet"))?;
                storage::write_test_generation_manifest_from_files(
                    self.data.path(),
                    "nlwiki",
                    "2026-03",
                )
                .expect("candidate generation manifest should be writable");
            }
            let snapshot = "2026-03";
            let data_dir = self.data.path();
            let (plan, _) =
                crate::snapshot_plan::SnapshotPlan::load_or_resolve(data_dir, "nlwiki", snapshot)?;
            let source_sizes = vec![Some(1); plan.sources.len()];
            crate::workload_profile::load_or_select(self.data.path(), &plan, &source_sizes)?;
            self.ready_candidate_from_current_generation(run_id)
        }

        fn ready_candidate_from_current_generation(&self, run_id: &str) -> Result<PathBuf> {
            let candidate = wiki_candidate_dir(self.output.path(), "nlwiki", "2026-03", run_id)?;
            let candidate_wiki = candidate.join("nlwiki");
            fs::create_dir_all(&candidate_wiki)?;
            for spec in &METRICS {
                fs::copy(
                    self.output
                        .path()
                        .join("nlwiki")
                        .join(format!("{}.parquet", spec.name)),
                    candidate_wiki.join(format!("{}.parquet", spec.name)),
                )
                .expect("candidate metric should copy");
            }
            crate::compute::record_candidate_fingerprint_for_test(
                "nlwiki",
                "2026-03",
                self.data.path(),
                &candidate,
            )
            .expect("candidate compute fingerprint should record");
            crate::patrol::record_candidate_fingerprint_for_test(
                "nlwiki",
                "2026-03",
                self.data.path(),
                &candidate,
            )
            .expect("candidate patrol fingerprint should record");
            mark_wiki_candidate_ready(
                self.data.path(),
                self.output.path(),
                &self.lifecycle_path,
                "nlwiki",
                "2026-03",
                run_id,
            )
        }

        fn rewrite_candidate_lifecycle_to_v3(&self, run_id: &str) -> Result<PathBuf> {
            let candidate = wiki_candidate_dir(self.output.path(), "nlwiki", "2026-03", run_id)?;
            #[rustfmt::skip]
        crate::compute::downgrade_lifecycle_candidate_to_v3_for_test("nlwiki", "2026-03", self.data.path(), &candidate)?;
            let ready_path = candidate.join("ready.json");
            let mut ready: ReadyWikiCandidate = read_json(&ready_path)?;
            let lifecycle_artifacts: BTreeSet<_> = crate::metric_registry::MetricFamily::Lifecycle
                .metrics()
                .iter()
                .map(|metric| format!("nlwiki/{metric}.parquet"))
                .collect();
            for artifact in &mut ready.artifacts {
                if lifecycle_artifacts.contains(&artifact.path) {
                    *artifact = prepared_artifact(&candidate, &candidate.join(&artifact.path))?;
                }
            }
            atomic_json(&ready_path, &ready)?;
            Ok(candidate)
        }

        fn rewrite_candidate_activity_tiers_to_v5(&self, run_id: &str) -> Result<PathBuf> {
            let candidate = wiki_candidate_dir(self.output.path(), "nlwiki", "2026-03", run_id)?;
            const LEGACY_ALGORITHM: &str = "activity-tiers-v5-exclusive-period-user-type";
            let metric_path = candidate.join("nlwiki/gdp_activity_tiers.parquet");
            let artifact_identity = artifact_receipt::read(&metric_path)?.receipt.identity;
            let mut metric = ParquetReader::new(File::open(&metric_path)?).finish()?;
            metric.drop_in_place("reverted_edits")?;
            ParquetWriter::new(File::create(&metric_path)?).finish(&mut metric)?;
            #[rustfmt::skip]
            artifact_receipt::scan_and_write(&metric_path, &artifact_identity, LEGACY_ALGORITHM, "retained-activity-tier-migration-fixture")?;
            let family = crate::metric_registry::MetricFamily::ActivityTiers;
            let inputs =
                crate::compute::compute_stage_inputs("nlwiki", self.data.path(), Some("2026-03"))?;
            let outputs = family
                .metrics()
                .iter()
                .map(|metric| {
                    crate::fingerprint::TrackedPath::new(
                        format!("output/nlwiki/{metric}.parquet"),
                        candidate.join("nlwiki").join(format!("{metric}.parquet")),
                    )
                })
                .collect::<Vec<_>>();
            #[rustfmt::skip]
            crate::fingerprint::record(&crate::compute::family_stage_receipt(&candidate, "nlwiki", family), crate::fingerprint::StageSpec {
                    stage: "compute_activity_tiers",
                    scope: "nlwiki",
                    selected_snapshot: Some("2026-03"),
                    algorithm_version: LEGACY_ALGORITHM,
                },
                &inputs,
                &outputs,
            ).expect("legacy activity tier receipts should be writable");
            let ready_path = candidate.join("ready.json");
            let mut ready: ReadyWikiCandidate = read_json(&ready_path)?;
            let activity_artifacts: BTreeSet<_> =
                crate::metric_registry::MetricFamily::ActivityTiers
                    .metrics()
                    .iter()
                    .map(|metric| format!("nlwiki/{metric}.parquet"))
                    .collect();
            for artifact in &mut ready.artifacts {
                if activity_artifacts.contains(&artifact.path) {
                    *artifact = prepared_artifact(&candidate, &candidate.join(&artifact.path))?;
                }
            }
            atomic_json(&ready_path, &ready)?;
            Ok(candidate)
        }

        fn rewrite_candidate_monthly_to_v5(&self, run_id: &str) -> Result<PathBuf> {
            const LEGACY_ALGORITHM: &str = "monthly-stateless-v5-exact-period-inequality";
            let candidate = wiki_candidate_dir(self.output.path(), "nlwiki", "2026-03", run_id)?;
            let gdp_path = candidate.join("nlwiki/gdp.parquet");
            let mut gdp = ParquetReader::new(File::open(&gdp_path)?).finish()?;
            let edits_type = gdp.column("total_edits")?.dtype().clone();
            let zero_edits = Series::new("total_edits".into(), [0_i64]).cast(&edits_type)?;
            gdp.replace("total_edits", zero_edits.into())?;
            ParquetWriter::new(File::create(&gdp_path)?).finish(&mut gdp)?;

            let family = crate::metric_registry::MetricFamily::Monthly;
            for metric in family.metrics() {
                let path = candidate.join("nlwiki").join(format!("{metric}.parquet"));
                let document = artifact_receipt::read(&path)?;
                #[rustfmt::skip]
                artifact_receipt::scan_and_write(&path, &document.receipt.identity, LEGACY_ALGORITHM, "retained-monthly-v5-migration-fixture")?;
            }
            let report_path = crate::compute::editor_identity_report_path(&candidate, "nlwiki");
            let mut report: crate::compute::EditorIdentityCoverageReport = read_json(&report_path)?;
            report.algorithm_version = LEGACY_ALGORITHM.to_string();
            atomic_json(&report_path, &report)?;

            let inputs =
                crate::compute::compute_stage_inputs("nlwiki", self.data.path(), Some("2026-03"))?;
            let mut outputs = family
                .metrics()
                .iter()
                .map(|metric| {
                    crate::fingerprint::TrackedPath::new(
                        format!("output/nlwiki/{metric}.parquet"),
                        candidate.join("nlwiki").join(format!("{metric}.parquet")),
                    )
                })
                .collect::<Vec<_>>();
            outputs.push(crate::fingerprint::TrackedPath::new(
                format!("output/nlwiki/{}", crate::compute::EDITOR_IDENTITY_REPORT),
                report_path,
            ));
            let stage_receipt = crate::compute::family_stage_receipt(&candidate, "nlwiki", family);
            let stage_spec = crate::fingerprint::StageSpec {
                stage: "compute_monthly",
                scope: "nlwiki",
                selected_snapshot: Some("2026-03"),
                algorithm_version: LEGACY_ALGORITHM,
            };
            #[rustfmt::skip]
            crate::fingerprint::record(&stage_receipt, stage_spec, &inputs, &outputs)?;

            let ready_path = candidate.join("ready.json");
            let mut ready: ReadyWikiCandidate = read_json(&ready_path)?;
            for artifact in &mut ready.artifacts {
                if family
                    .metrics()
                    .iter()
                    .any(|metric| artifact.path == format!("nlwiki/{metric}.parquet"))
                {
                    *artifact = prepared_artifact(&candidate, &candidate.join(&artifact.path))?;
                }
            }
            ready.editor_identity_coverage = Some(report);
            atomic_json(&ready_path, &ready)?;
            Ok(candidate)
        }

        fn rewrite_candidate_patrol_to_v5(&self, run_id: &str) -> Result<PathBuf> {
            const LEGACY_ALGORITHM: &str = "patrol-metrics-v5-complete-snapshot-months";
            let candidate = wiki_candidate_dir(self.output.path(), "nlwiki", "2026-03", run_id)?;
            let output = candidate.join("nlwiki/patrol.parquet");
            #[rustfmt::skip]
            artifact_receipt::scan_and_write(&output, "output/nlwiki/patrol.parquet", LEGACY_ALGORITHM, "retained-patrol-v5-migration-fixture")?;
            let tracked_output =
                crate::fingerprint::TrackedPath::new("output/nlwiki/patrol.parquet", &output);
            #[rustfmt::skip]
            crate::fingerprint::record(&candidate.join("_stages/patrol_compute/nlwiki.json"), crate::fingerprint::StageSpec {
                stage: "patrol_compute",
                scope: "nlwiki",
                selected_snapshot: Some("2026-03"),
                algorithm_version: LEGACY_ALGORITHM,
            }, &[], &[tracked_output])?;

            let ready_path = candidate.join("ready.json");
            let mut ready: ReadyWikiCandidate = read_json(&ready_path)?;
            for artifact in &mut ready.artifacts {
                if artifact.path == "nlwiki/patrol.parquet" {
                    *artifact = prepared_artifact(&candidate, &output)?;
                }
            }
            atomic_json(&ready_path, &ready)?;
            Ok(candidate)
        }

        fn published_site(&self, run_id: &str) -> Result<(TestDir, PathBuf)> {
            self.prepare(run_id)?;
            validate(
                self.data.path(),
                self.output.path(),
                &self.lifecycle_path,
                run_id,
            )
            .expect("published site fixture gate should validate");
            let site_root = TestDir::new()?;
            let site = site_root.path().join("site");
            let dist = site_root.path().join("dist");
            fs::create_dir_all(site.join("src"))?;
            fs::create_dir_all(site.join("data-build"))?;
            fs::create_dir_all(&dist)?;
            fs::write(site.join("src/index.md"), "# Publication recovery")?;
            fs::write(site.join("data-build/manifest.sh"), "true")?;
            fs::write(site.join("observablehq.config.js"), "export default {}")?;
            fs::write(site.join("package.json"), "{}")?;
            fs::write(site.join("site-footer.js"), "export const siteFooter = ''")?;
            fs::write(
                site_root.path().join("package.json"),
                "{\"workspaces\":[\"site\"]}",
            )
            .expect("published site workspace fixture should write");
            fs::write(site_root.path().join("package-lock.json"), "{}")?;
            fs::write(dist.join("index.html"), "published")?;
            crate::fingerprint::record_site(self.output.path(), &site, &dist)?;
            Ok((site_root, dist))
        }
    }

    fn preflight_site_fixture() -> Result<(TestDir, PathBuf)> {
        let site_root = TestDir::new()?;
        let site = site_root.path().join("site");
        fs::create_dir_all(site.join("src"))?;
        fs::create_dir_all(site.join("data-build"))?;
        fs::write(site.join("src/index.md"), "# Preflight")?;
        fs::write(site.join("data-build/manifest.sh"), "true")?;
        fs::write(site.join("observablehq.config.js"), "export default {}")?;
        fs::write(site.join("package.json"), "{}")?;
        fs::write(site.join("site-footer.js"), "export const siteFooter = ''")?;
        fs::write(site_root.path().join("package.json"), "{}")?;
        fs::write(site_root.path().join("package-lock.json"), "{}")?;
        let dist = site.join("dist");
        Ok((site_root, dist))
    }

    #[test]
    fn publication_preflight_prefers_the_configured_site_source() {
        let site_dist = Path::new("/data/project/wiki-economics/site-dist");
        let attested_site = PathBuf::from("/data/project/wiki-economics/site-sources/current/site");
        assert_eq!(
            preflight_site_source_dir(site_dist, Some(attested_site.clone())),
            attested_site
        );
        assert_eq!(
            preflight_site_source_dir(site_dist, None),
            PathBuf::from("/data/project/wiki-economics")
        );
    }

    fn write_single_i64(path: &Path) -> Result<()> {
        let mut frame = DataFrame::new_infer_height(vec![Column::new("value".into(), [1_i64])])?;
        ParquetWriter::new(File::create(path)?).finish(&mut frame)?;
        Ok(())
    }

    #[test]
    fn candidate_reuse_prefers_reflink_then_hard_link_then_copy() -> Result<()> {
        assert_eq!(
            select_candidate_reuse(reuse_success, reuse_unsupported, reuse_unsupported)?,
            CandidateReuseMethod::Reflink
        );
        assert_eq!(
            select_candidate_reuse(reuse_unsupported, reuse_success, reuse_unsupported)?,
            CandidateReuseMethod::HardLink
        );
        assert_eq!(
            select_candidate_reuse(reuse_unsupported, reuse_unsupported, reuse_success)?,
            CandidateReuseMethod::Copy
        );
        assert!(
            select_candidate_reuse(reuse_unsupported, reuse_unsupported, reuse_unsupported)
                .is_err()
        );

        let root = TestDir::new()?;
        let source = root.path().join("source");
        let target = root.path().join("target");
        fs::write(&source, b"receipt-covered immutable bytes")?;
        let method = reuse_candidate_file(&source, &target)?;
        assert!(matches!(
            method,
            CandidateReuseMethod::Reflink
                | CandidateReuseMethod::HardLink
                | CandidateReuseMethod::Copy
        ));
        assert_eq!(fs::read(target)?, fs::read(source)?);
        Ok(())
    }

    #[test]
    fn publication_artifact_backup_restores_the_verified_gate_bytes() {
        let fixture = Fixture::new().expect("backup fixture should initialize");
        fixture
            .prepare("backup-baseline")
            .expect("baseline publication should prepare");
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "backup-baseline",
        )
        .expect("baseline publication should validate");
        let run_id = "backup-restore";
        fs::create_dir_all(
            selection_path(fixture.output.path(), run_id)
                .expect("backup selection path should resolve")
                .parent()
                .expect("backup test transaction has a parent"),
        )
        .expect("backup transaction directory should be created");
        assert!(
            snapshot_publication_artifacts(fixture.output.path(), run_id)
                .expect("verified publication should be backed up")
        );
        let gdp = fixture.output.path().join("gdp.parquet");
        let expected = fs::read(&gdp).expect("baseline GDP should be readable");
        let replacement = fixture.output.path().join(".gdp.replacement.tmp");
        fs::write(&replacement, b"corrupt replacement")
            .expect("corrupt replacement should be written");
        fs::rename(&replacement, &gdp).expect("GDP should be atomically replaced");
        assert!(verify(fixture.output.path(), "corrupt-backup-test").is_err());
        fs::write(
            fixture
                .output
                .path()
                .join(format!(".publication.restore.{run_id}.0.tmp")),
            b"abandoned restore",
        )
        .expect("abandoned restore temporary should be written");
        assert!(
            restore_publication_artifacts(fixture.output.path(), run_id)
                .expect("publication backup should restore")
        );
        assert_eq!(
            fs::read(&gdp).expect("restored GDP should be readable"),
            expected
        );
        verify(fixture.output.path(), "restored-backup-test")
            .expect("restored publication should authenticate");
        remove_publication_artifact_backup(fixture.output.path(), run_id)
            .expect("publication backup should be removable");
        assert!(
            !publication_backup_dir(fixture.output.path(), run_id)
                .expect("publication backup path should resolve")
                .exists()
        );

        let failed_run = "backup-manifest-failure";
        fs::create_dir_all(
            selection_path(fixture.output.path(), failed_run)
                .expect("failed-backup selection path should resolve")
                .parent()
                .expect("failed-backup transaction has a parent"),
        )
        .expect("failed-backup transaction directory should be created");
        let failure = snapshot_publication_artifacts_with(
            fixture.output.path(),
            failed_run,
            |manifest_path| {
                fs::create_dir(manifest_path)?;
                Ok(())
            },
        );
        assert!(failure.is_err());
        fs::remove_dir_all(
            selection_path(fixture.output.path(), failed_run)
                .expect("failed-backup selection path should resolve")
                .parent()
                .expect("failed-backup transaction has a parent"),
        )
        .expect("failed-backup transaction should be removable");
    }

    #[test]
    fn candidate_merge_contract_validation_is_fail_closed_and_actionable() {
        let fixture = Fixture::new().expect("merge-contract fixture should initialize");
        let ready_path = fixture
            .ready_candidate("contract-errors")
            .expect("merge-contract candidate should become ready");
        let candidate_dir = ready_path
            .parent()
            .expect("ready receipt should have a candidate directory");
        let ready: ReadyWikiCandidate =
            read_json(&ready_path).expect("ready receipt should be readable");

        let mut with_unknown = ready.clone();
        with_unknown.artifacts.push(PreparedArtifact {
            path: "unregistered.bin".to_string(),
            bytes: 0,
            rows: 0,
            sha256: String::new(),
            receipt_identity: String::new(),
            receipt_sha256: String::new(),
        });
        ready_candidate_merge_contracts(candidate_dir, &with_unknown)
            .expect("unregistered and per-wiki-only artifacts should be ignored");

        let merged_position = ready
            .artifacts
            .iter()
            .position(|artifact| {
                MetricId::from_artifact_identity(&artifact.path).is_some_and(|metric| {
                    metric.definition().publication_scope == PublicationScope::MergedAndPerWiki
                })
            })
            .expect("fixture should contain a merged artifact");

        let mut mismatched = ready.clone();
        mismatched.artifacts[merged_position].sha256 = "0".repeat(64);
        assert!(ready_candidate_merge_contracts(candidate_dir, &mismatched).is_err());

        let mut duplicated = ready.clone();
        duplicated
            .artifacts
            .push(duplicated.artifacts[merged_position].clone());
        assert!(ready_candidate_merge_contracts(candidate_dir, &duplicated).is_err());

        atomic_json(&ready_path, &duplicated).expect("duplicate ready receipt should be writable");
        let reference = ready_candidate_reference(
            fixture.data.path(),
            fixture.output.path(),
            candidate_dir,
            &duplicated,
        )
        .expect("duplicate candidate should still have a structural ready reference");
        atomic_json(
            &ready_index_path(fixture.output.path(), "nlwiki"),
            &ReadyCandidateIndex {
                schema_version: READY_INDEX_SCHEMA_VERSION,
                wiki: "nlwiki".to_string(),
                newest_valid_ready: reference,
                active_published: None,
                updated_at_unix: now_unix().expect("test timestamp should resolve"),
            },
        )
        .expect("duplicate candidate index should be writable");
        let (_site_root, site_dist) =
            preflight_site_fixture().expect("preflight site fixture should initialize");
        let report = publication_preflight_with_mode(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            PublicationPreflightMode::Strict,
        )
        .expect("invalid merge contract should produce a preflight report");
        assert!(!report.eligible);
        assert!(
            report
                .blockers
                .iter()
                .any(|blocker| blocker.contains("candidate merge contract is invalid"))
        );

        let omitted_metric =
            MetricId::from_artifact_identity(&ready.artifacts[merged_position].path)
                .expect("merged artifact should have a metric identity");
        let mut missing = ready.clone();
        missing.artifacts.retain(|artifact| {
            MetricId::from_artifact_identity(&artifact.path) != Some(omitted_metric)
        });
        assert!(ready_candidate_merge_contracts(candidate_dir, &missing).is_err());

        let artifact_path = candidate_dir.join(&ready.artifacts[merged_position].path);
        fs::write(&artifact_path, b"corrupt artifact")
            .expect("candidate artifact should be corruptible");
        assert!(ready_candidate_merge_contracts(candidate_dir, &ready).is_err());

        let mut blockers = Vec::new();
        let mut contracts = BTreeMap::new();
        assert!(!collect_ready_candidate_merge_contracts(
            "nlwiki",
            Err(anyhow::anyhow!("fixture contract failure")),
            &mut blockers,
            &mut contracts,
        ));
        assert!(contracts.is_empty());
        assert!(blockers[0].contains("candidate merge contract is invalid"));
    }

    #[test]
    fn explicit_publication_rollback_restores_the_artifact_backup() {
        let fixture = Fixture::new().expect("explicit rollback fixture should initialize");
        fixture
            .prepare("rollback-baseline")
            .expect("baseline publication should prepare");
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "rollback-baseline",
        )
        .expect("baseline publication should validate");
        let expected_gate = fs::read(fixture.output.path().join(RECEIPT_FILE))
            .expect("baseline gate should be readable");
        fixture
            .ready_candidate("rollback-candidate")
            .expect("replacement candidate should become ready");
        activate_ready_candidates(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "explicit-rollback",
        )
        .expect("candidate should activate");
        let replacement = fixture.output.path().join(".gdp.rollback.tmp");
        fs::write(&replacement, b"replacement").expect("replacement artifact should be written");
        fs::rename(&replacement, fixture.output.path().join("gdp.parquet"))
            .expect("published GDP should be atomically replaced");
        rollback_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "explicit-rollback",
        )
        .expect("explicit rollback should restore the old publication");
        assert_eq!(
            fs::read(fixture.output.path().join(RECEIPT_FILE))
                .expect("restored gate should be readable"),
            expected_gate
        );

        let failed = Fixture::new().expect("backup failure fixture should initialize");
        failed
            .prepare("failure-baseline")
            .expect("failure baseline should prepare");
        validate(
            failed.data.path(),
            failed.output.path(),
            &failed.lifecycle_path,
            "failure-baseline",
        )
        .expect("failure baseline should validate");
        failed
            .ready_candidate("failure-candidate")
            .expect("failure candidate should become ready");
        let error = activate_ready_candidates_with(
            failed.data.path(),
            failed.output.path(),
            &failed.lifecycle_path,
            "snapshot-failure",
            |_, _| anyhow::bail!("injected publication backup failure"),
        )
        .expect_err("backup failure must abort activation");
        assert!(error.to_string().contains("failed to snapshot"));
        assert!(
            !selection_path(failed.output.path(), "snapshot-failure")
                .expect("failed selection path should resolve")
                .parent()
                .expect("failed selection has a parent")
                .exists()
        );

        let cleanup_failure = Fixture::new().expect("cleanup failure fixture should initialize");
        cleanup_failure
            .ready_candidate("cleanup-failure-candidate")
            .expect("cleanup failure candidate should become ready");
        let transaction_dir = selection_path(cleanup_failure.output.path(), "cleanup-failure")
            .expect("cleanup-failure selection should resolve")
            .parent()
            .expect("cleanup-failure selection has a parent")
            .to_path_buf();
        let error = activate_ready_candidates_with(
            cleanup_failure.data.path(),
            cleanup_failure.output.path(),
            &cleanup_failure.lifecycle_path,
            "cleanup-failure",
            |_, _| {
                fs::remove_dir_all(&transaction_dir)?;
                fs::write(&transaction_dir, b"cleanup blocker")?;
                anyhow::bail!("injected publication backup failure")
            },
        )
        .expect_err("transaction cleanup failure must propagate");
        assert!(error.to_string().contains("failed to remove incomplete"));
        fs::remove_file(transaction_dir).expect("cleanup blocker should be removable");

        let prepare_failure = Fixture::new().expect("prepare failure fixture should initialize");
        prepare_failure
            .prepare("prepare-failure-baseline")
            .expect("prepare failure baseline should prepare");
        validate(
            prepare_failure.data.path(),
            prepare_failure.output.path(),
            &prepare_failure.lifecycle_path,
            "prepare-failure-baseline",
        )
        .expect("prepare failure baseline should validate");
        let baseline_gate = fs::read(prepare_failure.output.path().join(RECEIPT_FILE))
            .expect("prepare failure baseline gate should be readable");
        prepare_failure
            .ready_candidate("prepare-failure-candidate")
            .expect("prepare failure candidate should become ready");
        let output_path = prepare_failure.output.path().to_path_buf();
        let error = prepare_ready_publication_with_merge(
            prepare_failure.data.path(),
            prepare_failure.output.path(),
            &prepare_failure.lifecycle_path,
            "prepare-failure",
            move |_, _| {
                let replacement = output_path.join(".gdp.prepare-failure.tmp");
                fs::write(&replacement, b"partial merge")?;
                fs::rename(&replacement, output_path.join("gdp.parquet"))?;
                anyhow::bail!("injected merge failure")
            },
        )
        .expect_err("merge failure must roll back the publication");
        assert!(error.to_string().contains("publication preparation failed"));
        assert_eq!(
            fs::read(prepare_failure.output.path().join(RECEIPT_FILE))
                .expect("prepare failure gate should be restored"),
            baseline_gate
        );
    }

    #[test]
    fn publication_preflight_reports_changed_families_without_selecting_candidates() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.prepare("baseline")?;
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "baseline",
        )
        .expect("baseline publication fixture should validate");
        fixture.ready_candidate("candidate")?;
        let (_site_root, site_dist) = preflight_site_fixture()?;

        let report = publication_preflight_with_mode(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            PublicationPreflightMode::Strict,
        )
        .expect("publication preflight should succeed");
        assert!(report.eligible);
        assert!(report.would_change);
        assert_eq!(
            report.current_publication_run_id.as_deref(),
            Some("baseline")
        );
        assert!(report.changed.iter().any(|change| change.wiki == "nlwiki"));
        assert!(
            !fixture
                .output
                .path()
                .join("_publication_transactions")
                .exists()
        );
        let report_path = fixture.output.path().join("preflight.json");
        run_publication_preflight_command(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            Some(&report_path),
            false,
        )
        .expect("eligible preflight should write its report");
        assert!(report_path.is_file());
        Ok(())
    }

    #[test]
    fn a_wiki_blocker_defers_or_blocks_according_to_the_mode() -> Result<()> {
        // The point of DeferUnavailable: a wiki that is not publishable yet must
        // not hold back the rest of the site. Strict keeps all-or-nothing.
        let mut blockers: Vec<String> = Vec::new();
        let mut deferred: Vec<PublicationDeferral> = Vec::new();

        assert!(!record_wiki_blockers(
            "frwiki",
            PublicationPreflightMode::Strict,
            Vec::new(),
            &mut blockers,
            &mut deferred,
        ));
        assert!(blockers.is_empty() && deferred.is_empty());

        assert!(record_wiki_blockers(
            "frwiki",
            PublicationPreflightMode::Strict,
            vec!["frwiki has no readable ready index".to_string()],
            &mut blockers,
            &mut deferred,
        ));
        assert_eq!(
            blockers.len(),
            1,
            "strict mode blocks the whole publication"
        );
        assert!(deferred.is_empty(), "strict mode defers nothing");

        let mut blockers: Vec<String> = Vec::new();
        let mut deferred: Vec<PublicationDeferral> = Vec::new();
        assert!(record_wiki_blockers(
            "afwiki",
            PublicationPreflightMode::DeferUnavailable,
            vec![
                "afwiki has no readable ready index".to_string(),
                "afwiki candidate failed authentication".to_string(),
            ],
            &mut blockers,
            &mut deferred,
        ));
        assert!(
            blockers.is_empty(),
            "a deferred wiki must not become a global blocker"
        );
        assert_eq!(deferred.len(), 1);
        assert_eq!(deferred[0].wiki, "afwiki");
        assert_eq!(
            deferred[0].reason,
            "afwiki has no readable ready index; afwiki candidate failed authentication",
            "a deferral must preserve every reason, joined readably"
        );
        Ok(())
    }

    #[test]
    fn a_snapshot_downgrade_blocks_in_both_modes() -> Result<()> {
        // Deferring is for candidates that are not ready yet. A candidate that
        // would move the published snapshot backwards is an integrity violation
        // and must never be deferred into silent staleness.
        let fixture = Fixture::new()?;
        fixture.prepare("baseline")?;
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "baseline",
        )
        .expect("baseline publication fixture should validate");
        fixture.ready_candidate("candidate")?;
        let (_site_root, site_dist) = preflight_site_fixture()?;

        let index: ReadyCandidateIndex =
            read_json(&ready_index_path(fixture.output.path(), "nlwiki"))?;
        let mut gate: Value = read_json(&fixture.output.path().join(RECEIPT_FILE))?;
        gate["wiki_proofs"]["nlwiki"]["snapshot"] = json!("2027-01");
        for (family, identity) in &index.newest_valid_ready.core_family_receipt_identities {
            gate["wiki_proofs"]["nlwiki"]["families"][family]["receipt_identity"] = json!(identity);
        }
        gate["wiki_proofs"]["nlwiki"]["families"]["patrol"]["receipt_identity"] =
            json!(index.newest_valid_ready.patrol_receipt_identity);
        atomic_json(&fixture.output.path().join(RECEIPT_FILE), &gate)?;

        for mode in [
            PublicationPreflightMode::Strict,
            PublicationPreflightMode::DeferUnavailable,
        ] {
            let report = publication_preflight_with_mode(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                &site_dist,
                mode,
            )
            .expect("a downgrade should still produce a preflight report");
            assert!(!report.eligible, "a downgrade blocks in {mode:?}");
            assert!(
                report
                    .blockers
                    .iter()
                    .any(|blocker| blocker.contains("downgrade")),
                "a downgrade is a global blocker in {mode:?}, not a deferral"
            );
            assert!(
                report.deferred.is_empty(),
                "a downgrade must not be deferred in {mode:?}"
            );
            assert!(
                !report.reused.is_empty(),
                "the wiki is still reported so the operator sees what was reused ({mode:?})"
            );
        }
        Ok(())
    }

    #[test]
    fn deferring_every_published_wiki_is_not_eligible() -> Result<()> {
        // Deferral must not become a way to spend a 6 GiB / 4 CPU publisher slot
        // on a run that changes nothing.
        let fixture = Fixture::new()?;
        fixture.prepare("baseline")?;
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "baseline",
        )
        .expect("baseline publication fixture should validate");
        let (_site_root, site_dist) = preflight_site_fixture()?;

        // nlwiki is the only published wiki and has no ready index yet.
        let report = publication_preflight_with_mode(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            PublicationPreflightMode::DeferUnavailable,
        )
        .expect("deferring an unready wiki still produces a report");
        assert_eq!(report.deferred.len(), 1, "the only wiki is deferred");
        assert_eq!(report.deferred[0].wiki, "nlwiki");
        assert!(
            !report.eligible,
            "a run that deferred every wiki must not report itself eligible"
        );
        assert!(!report.would_change);
        Ok(())
    }

    #[test]
    fn one_unready_wiki_does_not_hold_back_a_ready_one() -> Result<()> {
        // The end-to-end property progressive publication depends on: a second
        // published wiki whose candidate is not ready is deferred, while the
        // ready wiki is still selected and the run stays eligible.
        let fixture = Fixture::new()?;
        fixture.prepare("baseline")?;
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "baseline",
        )
        .expect("baseline publication fixture should validate");
        fixture.ready_candidate("candidate")?;

        let mut registry: Value = read_json(&fixture.lifecycle_path)?;
        registry["wikis"]["afwiki"] = json!({
            "publication": "published",
            "refresh": "scheduled",
            "freshness_sla_days": 10,
            "retention": {
                "source_recoverability": "redownloadable",
                "history_input": "purge_after_ready",
                "patrol_source": "purge_after_ready",
                "computed_rollback_generations": 1
            }
        });
        atomic_json(&fixture.lifecycle_path, &registry)?;
        let (_site_root, site_dist) = preflight_site_fixture()?;

        let strict = publication_preflight_with_mode(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            PublicationPreflightMode::Strict,
        )
        .expect("strict preflight must still produce a report");
        assert!(
            !strict.eligible,
            "strict mode lets one unready wiki block the whole site"
        );
        assert!(strict.deferred.is_empty(), "strict mode defers nothing");

        let partial = publication_preflight_with_mode(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            PublicationPreflightMode::DeferUnavailable,
        )
        .expect("deferral preflight must still produce a report");
        assert!(
            partial.eligible,
            "an unready wiki must not block the ready one: {:?}",
            partial.blockers
        );
        assert_eq!(partial.deferred.len(), 1, "exactly the unready wiki defers");
        assert_eq!(partial.deferred[0].wiki, "afwiki");
        assert!(
            partial.deferred[0]
                .reason
                .contains("no readable ready index")
        );
        assert!(
            partial
                .wikis
                .iter()
                .any(|wiki| wiki.wiki == "nlwiki" && wiki.candidate_snapshot.is_some()),
            "the ready wiki must still be selected: {:?}",
            partial.wikis
        );
        assert!(
            partial.would_change,
            "the ready wiki still changes the site"
        );
        Ok(())
    }

    #[test]
    fn a_candidate_whose_artifact_stops_authenticating_defers_the_wiki() -> Result<()> {
        // A candidate whose artifact no longer authenticates is not publishable.
        // This is the shape of the 2026-09-29 afwiki failure, where one wiki's
        // candidate could not be authenticated: the failure is per-wiki, so
        // deferral must keep it from blocking the other fifteen.
        let fixture = Fixture::new()?;
        fixture.prepare("baseline")?;
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "baseline",
        )
        .expect("baseline publication fixture should validate");
        // `ready_candidate` returns the ready receipt; the candidate directory
        // holding the artifacts is its parent.
        let candidate = fixture.ready_candidate("candidate")?;
        let candidate_dir = candidate
            .parent()
            .expect("ready receipt has a parent candidate directory")
            .to_path_buf();

        // Corrupt the per-wiki artifact after the candidate was marked ready.
        let weekly = candidate_dir
            .join("nlwiki")
            .join("page_weekly_edits.parquet");
        fs::write(&weekly, b"not a parquet file")
            .expect("per-wiki artifact should be overwritable");

        let (_site_root, site_dist) = preflight_site_fixture()?;
        let partial = publication_preflight_with_mode(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            PublicationPreflightMode::DeferUnavailable,
        )
        .expect("an unauthenticatable family still produces a report");
        let strict = publication_preflight_with_mode(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            PublicationPreflightMode::Strict,
        )
        .expect("strict preflight must still produce a report");

        assert_eq!(
            partial.deferred.len(),
            1,
            "the wiki with an unauthenticatable family is deferred: {:?}",
            partial.deferred
        );
        assert_eq!(partial.deferred[0].wiki, "nlwiki");
        assert!(
            partial.deferred[0]
                .reason
                .contains("newest ready candidate failed authentication"),
            "the deferral names the failing stage"
        );
        assert!(
            strict
                .blockers
                .iter()
                .any(|blocker| blocker.contains("newest ready candidate failed authentication")),
            "strict mode blocks on the same state: {:?}",
            strict.blockers
        );
        assert!(strict.deferred.is_empty(), "strict mode defers nothing");
        assert!(partial.wikis.is_empty(), "the wiki is not selected");
        Ok(())
    }

    #[test]
    fn the_preflight_command_reports_deferrals_and_retains_its_report() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.prepare("baseline")?;
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "baseline",
        )
        .expect("baseline publication fixture should validate");
        let (_site_root, site_dist) = preflight_site_fixture()?;

        // Deferral mode: the retained report must show the wiki and its reason.
        let deferred_path = fixture.output.path().join("deferred-preflight.json");
        run_publication_preflight_command(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            Some(&deferred_path),
            true,
        )
        .expect_err("a run that deferred every wiki cannot publish");
        assert!(deferred_path.is_file(), "the report is retained either way");
        let deferred: Value = read_json(&deferred_path)?;
        assert_eq!(deferred["eligible"], json!(false));
        assert_eq!(deferred["deferred"][0]["wiki"], json!("nlwiki"));
        assert!(
            deferred["deferred"][0]["reason"]
                .as_str()
                .is_some_and(|reason| reason.contains("no readable ready index")),
            "the retained report must carry the deferral reason"
        );

        // Strict mode on the same state reports a global blocker instead.
        let strict_path = fixture.output.path().join("strict-preflight.json");
        run_publication_preflight_command(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            Some(&strict_path),
            false,
        )
        .expect_err("strict mode blocks when a wiki has no ready index");
        let strict: Value = read_json(&strict_path)?;
        assert_eq!(strict["eligible"], json!(false));
        assert_eq!(strict["deferred"].as_array().map(Vec::len), Some(0));
        assert!(
            strict["blockers"]
                .as_array()
                .is_some_and(|blockers| blockers.iter().any(|blocker| {
                    blocker
                        .as_str()
                        .is_some_and(|text| text.contains("no readable ready index"))
                })),
            "strict mode must report a global blocker instead of a deferral"
        );
        Ok(())
    }

    #[test]
    fn publication_preflight_deduplicates_cross_wiki_merge_contract_blockers() {
        let contract = CandidateMergeContract {
            parquet_schema: vec![artifact_receipt::FieldIdentity {
                name: "wiki".to_string(),
                data_type: "String".to_string(),
            }],
            algorithm_version: "monthly-v1".to_string(),
        };
        let incompatible_contract = CandidateMergeContract {
            algorithm_version: "monthly-v2".to_string(),
            ..contract.clone()
        };
        let mut contracts = BTreeMap::new();
        let mut incompatible = BTreeSet::new();
        let mut blockers = Vec::new();
        record_candidate_merge_contract(
            &mut contracts,
            &mut incompatible,
            &mut blockers,
            "afwiki",
            MetricId::Gdp,
            contract.clone(),
        );
        record_candidate_merge_contract(
            &mut contracts,
            &mut incompatible,
            &mut blockers,
            "arwiki",
            MetricId::Gdp,
            contract,
        );
        assert!(blockers.is_empty());
        record_candidate_merge_contract(
            &mut contracts,
            &mut incompatible,
            &mut blockers,
            "frwiki",
            MetricId::Gdp,
            incompatible_contract.clone(),
        );
        record_candidate_merge_contract(
            &mut contracts,
            &mut incompatible,
            &mut blockers,
            "nlwiki",
            MetricId::Gdp,
            incompatible_contract,
        );
        assert_eq!(blockers.len(), 1);
        assert!(blockers[0].contains("incompatible merge schemas or algorithm versions"));
        assert!(blockers[0].contains("afwiki"));
        assert!(blockers[0].contains("frwiki"));
    }

    #[test]
    fn publication_preflight_names_recovery_scrub_index_and_downgrade_blockers() -> Result<()> {
        let (_site_root, site_dist) = preflight_site_fixture()?;

        let blocked = Fixture::new()?;
        blocked.prepare("baseline")?;
        validate(
            blocked.data.path(),
            blocked.output.path(),
            &blocked.lifecycle_path,
            "baseline",
        )
        .expect("baseline publication must validate");
        blocked.ready_candidate("candidate")?;
        atomic_json(
            &blocked
                .output
                .path()
                .join("_publication_transactions/broken/selection.json"),
            &json!({"not": "a valid transaction"}),
        )
        .expect("invalid transaction fixture must be written");
        atomic_json(
            &blocked.output.path().join("_scrubs/status.json"),
            &crate::artifact_receipt::ScrubStatus {
                schema_version: 1,
                state: "failed".to_string(),
                run_id: "scrub-failed".to_string(),
                updated_at_unix: 1,
                report_sha256: None,
                error: Some("corrupt artifact".to_string()),
                failure_details: Vec::new(),
            },
        )
        .expect("failed scrub fixture must be written");
        fs::remove_file(blocked.output.path().join(RECEIPT_FILE))?;
        let blocked_report = publication_preflight_with_mode(
            blocked.data.path(),
            blocked.output.path(),
            &blocked.lifecycle_path,
            &site_dist,
            PublicationPreflightMode::Strict,
        )
        .expect("blocked preflight must still produce a report");
        assert!(!blocked_report.eligible);
        assert_eq!(blocked_report.blockers.len(), 3);
        assert!(
            run_publication_preflight_command(
                blocked.data.path(),
                blocked.output.path(),
                &blocked.lifecycle_path,
                &site_dist,
                None,
                false,
            )
            .is_err()
        );

        let lifecycle_states = Fixture::new()?;
        lifecycle_states.prepare("baseline")?;
        validate(
            lifecycle_states.data.path(),
            lifecycle_states.output.path(),
            &lifecycle_states.lifecycle_path,
            "baseline",
        )
        .expect("lifecycle baseline must validate");
        let mut registry: Value = read_json(&lifecycle_states.lifecycle_path)?;
        registry["wikis"]["nlwiki"]["refresh"] = json!("paused");
        registry["wikis"]["nlwiki"]["imported_cutoff"] = json!("2026-03");
        registry["wikis"]["hiddenwiki"] = json!({
            "publication": "hidden",
            "refresh": "qualification"
        });
        atomic_json(&lifecycle_states.lifecycle_path, &registry)?;
        let states_report = publication_preflight_with_mode(
            lifecycle_states.data.path(),
            lifecycle_states.output.path(),
            &lifecycle_states.lifecycle_path,
            &site_dist,
            PublicationPreflightMode::Strict,
        )
        .expect("paused and hidden lifecycle entries should be handled");
        assert!(states_report.eligible);
        assert_eq!(states_report.wikis.len(), 1);
        assert!(!states_report.reused.is_empty());

        enum IndexFailure {
            InvalidIndex,
            MissingIndex,
            InvalidCandidate,
        }
        for failure in [
            IndexFailure::InvalidIndex,
            IndexFailure::MissingIndex,
            IndexFailure::InvalidCandidate,
        ] {
            let fixture = Fixture::new()?;
            fixture.prepare("baseline")?;
            validate(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                "baseline",
            )
            .expect("index failure baseline must validate");
            fixture.ready_candidate("candidate")?;
            let index_path = ready_index_path(fixture.output.path(), "nlwiki");
            match failure {
                IndexFailure::InvalidIndex => {
                    let mut index: Value = read_json(&index_path)?;
                    index["wiki"] = json!("ptwiki");
                    atomic_json(&index_path, &index)?;
                }
                IndexFailure::MissingIndex => fs::remove_file(&index_path)?,
                IndexFailure::InvalidCandidate => {
                    let mut index: Value = read_json(&index_path)?;
                    index["newest_valid_ready"]["ready_receipt_sha256"] = json!("0".repeat(64));
                    atomic_json(&index_path, &index)?;
                }
            }
            let report = publication_preflight_with_mode(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                &site_dist,
                PublicationPreflightMode::Strict,
            )
            .expect("index failures should become preflight blockers");
            assert!(!report.eligible);
            assert!(
                report
                    .blockers
                    .iter()
                    .any(|blocker| blocker.contains("nlwiki"))
            );
        }

        let downgrade = Fixture::new()?;
        downgrade.prepare("baseline")?;
        validate(
            downgrade.data.path(),
            downgrade.output.path(),
            &downgrade.lifecycle_path,
            "baseline",
        )
        .expect("downgrade baseline must validate");
        downgrade.ready_candidate("candidate")?;
        let index: ReadyCandidateIndex =
            read_json(&ready_index_path(downgrade.output.path(), "nlwiki"))?;
        let mut gate: Value = read_json(&downgrade.output.path().join(RECEIPT_FILE))?;
        gate["wiki_proofs"]["nlwiki"]["snapshot"] = json!("2027-01");
        for (family, identity) in &index.newest_valid_ready.core_family_receipt_identities {
            gate["wiki_proofs"]["nlwiki"]["families"][family]["receipt_identity"] = json!(identity);
        }
        gate["wiki_proofs"]["nlwiki"]["families"]["patrol"]["receipt_identity"] =
            json!(index.newest_valid_ready.patrol_receipt_identity);
        atomic_json(&downgrade.output.path().join(RECEIPT_FILE), &gate)?;
        let downgrade_report = publication_preflight_with_mode(
            downgrade.data.path(),
            downgrade.output.path(),
            &downgrade.lifecycle_path,
            &site_dist,
            PublicationPreflightMode::Strict,
        )
        .expect("downgrade should become a preflight blocker");
        assert!(!downgrade_report.eligible);
        assert!(!downgrade_report.reused.is_empty());
        assert!(
            downgrade_report
                .blockers
                .iter()
                .any(|blocker| blocker.contains("downgrade"))
        );

        let missing_site_dist = lifecycle_states.output.path().join("missing-site/dist");
        assert!(
            publication_preflight_with_mode(
                lifecycle_states.data.path(),
                lifecycle_states.output.path(),
                &lifecycle_states.lifecycle_path,
                &missing_site_dist,
                PublicationPreflightMode::Strict,
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn publication_rejects_collapsed_anonymous_editor_identities() -> Result<()> {
        let root = TestDir::new()?;
        let path = root.path().join("gdp_user_type_share.parquet");
        let collapsed_columns = vec![
            Column::new("year_month".into(), ["2025-06"]),
            Column::new("user_type".into(), ["anonymous"]),
            Column::new("edits".into(), [SUBSTANTIAL_ANONYMOUS_EDITS as u32]),
            Column::new("editors".into(), [1_u32]),
        ];
        let mut collapsed = DataFrame::new_infer_height(collapsed_columns)?;
        ParquetWriter::new(File::create(&path)?).finish(&mut collapsed)?;
        assert!(validate_editor_identity_semantics(&path, None).is_err());

        let valid_columns = vec![
            Column::new("year_month".into(), ["2025-06", "2025-07"]),
            Column::new("user_type".into(), ["anonymous", "registered"]),
            Column::new("edits".into(), [SUBSTANTIAL_ANONYMOUS_EDITS as u32, 5_u32]),
            Column::new("editors".into(), [2_u32, 1_u32]),
        ];
        let mut valid = DataFrame::new_infer_height(valid_columns)?;
        ParquetWriter::new(File::create(&path)?).finish(&mut valid)?;
        validate_editor_identity_semantics(&path, None)?;

        // One busy address is accepted only beside months with several.
        for (edits, accepted) in [
            (IMPLAUSIBLE_SINGLE_ADDRESS_EDITS - 1, true),
            (IMPLAUSIBLE_SINGLE_ADDRESS_EDITS, false),
        ] {
            let mut busy = DataFrame::new_infer_height(vec![
                Column::new("year_month".into(), ["2025-06", "2025-07"]),
                Column::new("user_type".into(), ["anonymous", "anonymous"]),
                Column::new("edits".into(), [edits as u32, 5_u32]),
                Column::new("editors".into(), [1_u32, 2_u32]),
            ])?;
            ParquetWriter::new(File::create(&path)?).finish(&mut busy)?;
            assert_eq!(
                validate_editor_identity_semantics(&path, None).is_ok(),
                accepted
            );
        }

        let mut suppressed = DataFrame::new_infer_height(vec![
            Column::new("year_month".into(), ["2025-08"]),
            Column::new("user_type".into(), ["anonymous"]),
            Column::new("edits".into(), [SUBSTANTIAL_ANONYMOUS_EDITS as u32]),
            Column::new("editors".into(), [0_u32]),
        ])
        .expect("suppressed identity fixture should be valid");
        ParquetWriter::new(File::create(&path)?).finish(&mut suppressed)?;
        let mut coverage = crate::compute::EditorIdentityCoverageReport {
            schema_version: 1,
            wiki: "nlwiki".to_string(),
            snapshot: Some("2025-08".to_string()),
            algorithm_version: "test-monthly-algorithm".to_string(),
            total_edits: SUBSTANTIAL_ANONYMOUS_EDITS,
            identified_edits: 0,
            excluded_edits: SUBSTANTIAL_ANONYMOUS_EDITS,
            periods: vec![crate::compute::EditorIdentityCoveragePeriod {
                year_month: "2025-08".to_string(),
                user_type: "anonymous".to_string(),
                total_edits: SUBSTANTIAL_ANONYMOUS_EDITS,
                identified_edits: 0,
                excluded_edits: SUBSTANTIAL_ANONYMOUS_EDITS,
                one_known_actor: false,
            }],
        };
        validate_editor_identity_semantics(&path, Some(&coverage))?;
        coverage.periods[0].excluded_edits -= 1;
        assert!(validate_editor_identity_semantics(&path, Some(&coverage)).is_err());

        // Any number of edits is accepted from an address that is proven.
        let mut busy = DataFrame::new_infer_height(vec![
            Column::new("year_month".into(), ["2025-08"]),
            Column::new("user_type".into(), ["anonymous"]),
            Column::new("edits".into(), [IMPLAUSIBLE_SINGLE_ADDRESS_EDITS as u32]),
            Column::new("editors".into(), [1_u32]),
        ])?;
        ParquetWriter::new(File::create(&path)?).finish(&mut busy)?;
        coverage.periods[0].total_edits = IMPLAUSIBLE_SINGLE_ADDRESS_EDITS;
        coverage.periods[0].identified_edits = IMPLAUSIBLE_SINGLE_ADDRESS_EDITS;
        coverage.periods[0].excluded_edits = 0;
        assert!(validate_editor_identity_semantics(&path, Some(&coverage)).is_err());
        coverage.periods[0].one_known_actor = true;
        validate_editor_identity_semantics(&path, Some(&coverage))?;
        Ok(())
    }

    fn string_value(name: &str) -> &str {
        match name {
            "wiki" => "nlwiki",
            "year_month" => "2026-03",
            "period" => "2001",
            "period_start" => "2026-01",
            "period_end" => "2026-12",
            "period_type" => "year",
            "activity_tier" => "1-12 edits",
            "week_start" => "2026-03-02",
            "cohort_year" | "year" => "2026",
            "activity_year" => "2026",
            _ => "value",
        }
    }

    fn write_metric_with_editor_count(
        path: &Path,
        spec: &MetricSpec,
        editor_count: u32,
    ) -> Result<()> {
        let columns = spec
            .schema
            .iter()
            .map(|(name, kind)| match kind {
                Kind::String => Column::new((*name).into(), [string_value(name)]),
                Kind::I32 => Column::new((*name).into(), [1_i32]),
                Kind::I64 => Column::new((*name).into(), [1_i64]),
                Kind::U32 => Column::new(
                    (*name).into(),
                    [if *name == "previous_week_edits" {
                        0_u32
                    } else if *name == "editors" {
                        editor_count
                    } else {
                        1_u32
                    }],
                ),
                Kind::F64 => Column::new((*name).into(), [1_f64]),
            })
            .collect();
        let mut frame = DataFrame::new(1, columns)?;
        ParquetWriter::new(File::create(path)?).finish(&mut frame)?;
        Ok(())
    }

    fn write_metric(path: &Path, spec: &MetricSpec, _wiki: &str) -> Result<()> {
        write_metric_with_editor_count(path, spec, 1)
    }

    #[test]
    fn legacy_parquet_boundaries_migrate_once_to_authoritative_receipts() -> Result<()> {
        let directory = TestDir::new()?;
        let metric = directory.path().join("gdp.parquet");
        let spec = METRICS
            .iter()
            .find(|spec| spec.name == "gdp")
            .context("GDP metric contract")?;

        write_metric(&metric, spec, "nlwiki")?;
        let record = artifact_record_named(&metric, "gdp.parquet")?;
        assert_eq!(record.sha256.len(), 64);
        assert!(record.artifact_receipt_sha256.is_some());
        let existing_prepared = prepared_artifact(directory.path(), &metric)?;
        validate_prepared_artifact(directory.path(), &existing_prepared)?;
        assert_eq!(validate_schema(&metric, spec)?, 1);

        let original_metric = fs::read(&metric)?;
        let mut corrupt_metric = original_metric.clone();
        corrupt_metric[0] ^= 1;
        fs::write(&metric, corrupt_metric)?;
        assert!(prepared_artifact(directory.path(), &metric).is_err());
        assert!(validate_prepared_artifact(directory.path(), &existing_prepared).is_err());
        assert!(receipted_summary(&metric, "gdp.parquet", spec).is_err());
        fs::write(&metric, original_metric)?;

        fs::remove_file(artifact_receipt::sidecar_path(&metric)?)?;
        let prepared = prepared_artifact(directory.path(), &metric)?;
        validate_prepared_artifact(directory.path(), &prepared)?;

        let mut legacy = prepared.clone();
        legacy.receipt_sha256.clear();
        validate_prepared_artifact(directory.path(), &legacy)?;
        legacy.rows += 1;
        assert!(validate_prepared_artifact(directory.path(), &legacy).is_err());

        fs::remove_file(artifact_receipt::sidecar_path(&metric)?)?;
        let (rows, summary) = receipted_summary(&metric, "gdp.parquet", spec)?;
        assert_eq!(rows, 1);
        assert_eq!(summary.wiki_min, "nlwiki");

        let document = artifact_receipt::read(&metric)?;
        let mut short_schema = document.receipt.clone();
        short_schema.parquet_schema.pop();
        artifact_receipt::write(&metric, short_schema)?;
        assert!(receipted_summary(&metric, "gdp.parquet", spec).is_err());

        let mut wrong_schema = document.receipt.clone();
        wrong_schema.parquet_schema[0].data_type = "UInt64".to_string();
        artifact_receipt::write(&metric, wrong_schema)?;
        assert!(receipted_summary(&metric, "gdp.parquet", spec).is_err());
        artifact_receipt::write(&metric, document.receipt)?;

        let patrol = directory.path().join("patrol-source.parquet");
        write_single_i64(&patrol)?;
        assert_eq!(
            receipted_rows(
                &patrol,
                "patrol-source/nlwiki/patrol.parquet",
                "patrol-source-v1",
            )
            .expect("legacy patrol source migrates"),
            1
        );
        assert!(artifact_receipt::sidecar_path(&patrol)?.is_file());
        assert_eq!(
            receipted_rows(
                &patrol,
                "patrol-source/nlwiki/patrol.parquet",
                "patrol-source-v1",
            )
            .expect("receipted patrol source verifies"),
            1
        );

        let patrol_bytes = fs::read(&patrol)?;
        let mut corrupt_patrol = patrol_bytes.clone();
        corrupt_patrol[0] ^= 1;
        fs::write(&patrol, corrupt_patrol)?;
        assert!(
            receipted_rows(
                &patrol,
                "patrol-source/nlwiki/patrol.parquet",
                "patrol-source-v1"
            )
            .is_err()
        );
        fs::write(&patrol, patrol_bytes)?;

        let invalid = directory.path().join("invalid.parquet");
        fs::write(&invalid, "not parquet")?;
        assert!(artifact_record_named(&invalid, "invalid.parquet").is_err());
        assert!(prepared_artifact(directory.path(), &invalid).is_err());
        assert!(receipted_summary(&invalid, "gdp.parquet", spec).is_err());
        assert!(receipted_rows(&invalid, "patrol-source/nlwiki/invalid.parquet", "v1").is_err());
        Ok(())
    }

    #[test]
    fn publication_summary_reduces_projected_batches_deterministically() -> Result<()> {
        let directory = TestDir::new()?;
        let path = directory.path().join("weekly.parquet");
        let mut frame = DataFrame::new(
            3,
            vec![
                Column::new("wiki".into(), ["ptwiki", "frwiki", "nlwiki"]),
                Column::new(
                    "week_start".into(),
                    ["2026-07-13", "2026-07-27", "2026-07-20"],
                ),
                Column::new("edits".into(), [3_u32, 5_u32, 7_u32]),
                // This unrelated payload proves the validator projects only
                // the columns required by the publication contract.
                Column::new("unused".into(), ["large", "payload", "column"]),
            ],
        )
        .expect("publication summary fixture must be constructible");
        ParquetWriter::new(File::create(&path)?).finish(&mut frame)?;
        assert!(summarize_batched(&path, &METRICS[9], 1).is_err());

        let mut frame = DataFrame::new(
            3,
            vec![
                Column::new("wiki".into(), ["frwiki", "nlwiki", "ptwiki"]),
                Column::new(
                    "week_start".into(),
                    ["2026-07-27", "2026-07-20", "2026-07-13"],
                ),
                Column::new("edits".into(), [5_u32, 7_u32, 3_u32]),
                Column::new("unused".into(), ["payload", "column", "large"]),
            ],
        )
        .expect("sorted publication summary fixture must be constructible");
        ParquetWriter::new(File::create(&path)?).finish(&mut frame)?;

        let summary = summarize_batched(&path, &METRICS[9], 1)?;
        assert_eq!(summary.wiki_min, "frwiki");
        assert_eq!(summary.wiki_max, "ptwiki");
        assert_eq!(summary.minimum_date.as_deref(), Some("2026-07-13"));
        assert_eq!(summary.maximum_date.as_deref(), Some("2026-07-27"));
        assert_eq!(summary.conservation_total, Some(15));
        assert!(summarize_batched(&path, &METRICS[9], 0).is_err());

        let wiki_only_path = directory.path().join("wiki-only.parquet");
        let mut wiki_only =
            DataFrame::new_infer_height(vec![Column::new("wiki".into(), ["nlwiki"])])?;
        ParquetWriter::new(File::create(&wiki_only_path)?).finish(&mut wiki_only)?;
        let wiki_only_spec = MetricSpec {
            id: crate::metric_registry::MetricId::BusinessFunnel,
            name: "wiki_only",
            family: crate::metric_registry::MetricFamily::Lifecycle,
            algorithm_version: "test-only",
            date_column: None,
            conservation_column: None,
            schema: &[("wiki", Kind::String)],
            ordering: crate::metric_registry::OrderingContract::WikiMajor,
            publication_scope: crate::metric_registry::PublicationScope::MergedAndPerWiki,
            browser_partitioning: crate::metric_registry::BrowserPartitioning::RustDefaultsOnly,
            population_scope: "test_population",
            aggregation: &[],
        };
        let wiki_only_summary = summarize_batched(&wiki_only_path, &wiki_only_spec, 1)?;
        assert_eq!(wiki_only_summary.minimum_date, None);
        assert_eq!(wiki_only_summary.conservation_total, None);

        let nullable = df!("edits" => &[Some(1_u32), None])?;
        assert!(sum_conservation_column(&nullable, "edits", &path).is_err());
        let signed = df!("edits" => &[2_i64, -1_i64])?;
        assert_eq!(sum_conservation_column(&signed, "edits", &path)?, 1);
        let unsupported = df!("edits" => &[1_f64])?;
        assert!(sum_conservation_column(&unsupported, "edits", &path).is_err());
        Ok(())
    }

    #[test]
    fn publication_gate_validates_and_rechecks_a_complete_run() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.prepare("run-good")?;

        let mut legacy_candidate: Candidate =
            read_json(&fixture.output.path().join(CANDIDATE_FILE))?;
        legacy_candidate.schema_version = 2;
        let registry = load_lifecycle(&fixture.lifecycle_path)?;
        validate_artifact_inventory(fixture.output.path(), &legacy_candidate, &registry)?;

        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "run-good",
        )
        .expect("complete publication fixture should validate");
        verify(fixture.output.path(), "run-good")?;

        let receipt: Value = read_json(&fixture.output.path().join(RECEIPT_FILE))?;
        let standalone_plan: PublicationChangePlan =
            read_json(&fixture.output.path().join("publication-change-plan.json"))?;
        assert_eq!(receipt["schema_version"], 8);
        assert_eq!(standalone_plan.run_id, "run-good");
        assert_eq!(
            receipt["wiki_proofs"]["nlwiki"]["candidate_run_id"],
            "legacy-import"
        );
        assert_eq!(
            receipt["change_plan"]["changed"].as_array().map(Vec::len),
            Some(5)
        );
        assert_eq!(
            receipt["publication_noop_digest"].as_str().map(str::len),
            Some(64)
        );
        assert_eq!(
            receipt["provenance"]["determinism_contract"]["contract_version"],
            "pipeline-byte-determinism-v1"
        );
        assert!(
            receipt["browser_data"]["partitions"]
                .as_u64()
                .is_some_and(|value| value > 0)
        );
        assert_eq!(receipt["run_id"], "run-good");
        assert_eq!(receipt["license"]["spdx_identifier"], "MIT");
        assert_eq!(receipt["provenance"]["run_id"], "run-good");
        assert_eq!(
            receipt["provenance"]["selected_snapshot_versions"]["nlwiki"],
            "2026-03"
        );
        assert_eq!(
            receipt["toolforge_open_licensing"]["open_data_license_spdx"],
            "MIT"
        );
        assert!(
            receipt["source_datasets"]
                .as_array()
                .is_some_and(|v| !v.is_empty())
        );
        assert!(receipt["artifacts"].as_array().is_some_and(|artifacts| {
            artifacts
                .iter()
                .all(|artifact| artifact["license_spdx"] == "MIT")
        }));
        assert_eq!(receipt["cutoff_dates"]["nlwiki"], "2026-03");
        assert_eq!(
            receipt["metrics"]["page_weekly_edits"]["conservation_total"],
            1
        );
        assert_eq!(receipt["patrol_sources"]["nlwiki"]["rights_events"], 1);
        let receipt_path = fixture.output.path().join(RECEIPT_FILE);
        let mut tampered_receipt = receipt.clone();
        tampered_receipt["attribution"] = Value::String("tampered".to_string());
        atomic_json(&receipt_path, &tampered_receipt)?;
        assert!(verify(fixture.output.path(), "run-good").is_err());
        atomic_json(&receipt_path, &receipt)?;
        verify(fixture.output.path(), "run-good")?;

        let mut missing_summary = receipt.clone();
        missing_summary["metrics"]["gdp"]["wikis"]
            .as_object_mut()
            .expect("GDP wiki reports should be an object")
            .remove("nlwiki");
        atomic_json(&receipt_path, &missing_summary)?;
        begin_run(
            fixture.output.path(),
            Some("run-missing-summary"),
            &[],
            None,
        )
        .expect("missing-summary run should initialize");
        record_candidate(
            fixture.output.path(),
            Some("run-missing-summary"),
            &fixture.names(),
        )
        .expect("missing-summary candidate should record");
        let error = validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "run-missing-summary",
        )
        .expect_err("a missing prior report must fail closed");
        assert!(format!("{error:#}").contains("has no prior gdp report"));
        atomic_json(&receipt_path, &receipt)?;

        let wiki_gdp = fixture.output.path().join("nlwiki/gdp.parquet");
        let original_document = artifact_receipt::read(&wiki_gdp)?;
        let mut invalid_schema = original_document.receipt.clone();
        invalid_schema.parquet_schema.pop();
        artifact_receipt::write(&wiki_gdp, invalid_schema)?;
        let registry = load_lifecycle(&fixture.lifecycle_path)?;
        let current_proofs =
            current_publication_proofs(fixture.data.path(), fixture.output.path(), &registry)?;
        let current_monthly = current_proofs["nlwiki"].families["monthly"].clone();
        let mut forged_unchanged = receipt.clone();
        forged_unchanged["wiki_proofs"]["nlwiki"]["families"]["monthly"] =
            serde_json::to_value(current_monthly)?;
        atomic_json(&receipt_path, &forged_unchanged)?;
        begin_run(
            fixture.output.path(),
            Some("run-invalid-unchanged-receipt"),
            &[],
            None,
        )
        .expect("invalid unchanged run should initialize");
        record_candidate(
            fixture.output.path(),
            Some("run-invalid-unchanged-receipt"),
            &fixture.names(),
        )
        .expect("invalid unchanged candidate should record");
        assert!(
            validate(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                "run-invalid-unchanged-receipt",
            )
            .is_err()
        );
        artifact_receipt::write(&wiki_gdp, original_document.receipt)?;
        atomic_json(&receipt_path, &receipt)?;

        let mut tampered_summary = receipt.clone();
        tampered_summary["metrics"]["gdp"]["wikis"]["nlwiki"]["rows"] = json!(2);
        atomic_json(&receipt_path, &tampered_summary)?;
        begin_run(
            fixture.output.path(),
            Some("run-tampered-summary"),
            &[],
            None,
        )
        .expect("tampered-summary run should initialize");
        record_candidate(
            fixture.output.path(),
            Some("run-tampered-summary"),
            &fixture.names(),
        )
        .expect("tampered-summary candidate should record");
        let error = validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "run-tampered-summary",
        )
        .expect_err("a prior report that disagrees with its receipt must fail closed");
        assert!(format!("{error:#}").contains("authenticated artifact receipt"));
        atomic_json(&receipt_path, &receipt)?;

        begin_run(fixture.output.path(), Some("run-merge-only"), &[], None)?;
        let merge_candidate = record_candidate(
            fixture.output.path(),
            Some("run-merge-only"),
            &fixture.names(),
        );
        merge_candidate?;
        let merge_validation = validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "run-merge-only",
        );
        merge_validation?;
        let incremental: GateReceipt = read_json(&fixture.output.path().join(RECEIPT_FILE))?;
        let plan = incremental
            .change_plan
            .as_ref()
            .context("incremental gate must contain a change plan")?;
        assert!(plan.changed.is_empty());
        assert_eq!(plan.reused.len(), 5);

        let registry = load_lifecycle(&fixture.lifecycle_path)?;
        let merge_only = RunContext {
            schema_version: 1,
            run_id: "merge-only".to_string(),
            started_at_unix: now_unix()?,
            refresh_wikis: BTreeSet::new(),
            requested_snapshot_version: None,
            requested_snapshot_versions: BTreeMap::new(),
        };
        let cutoffs = BTreeMap::from([("nlwiki".to_string(), "2026-03".to_string())]);
        assert_eq!(
            validate_snapshots(fixture.data.path(), &registry, &merge_only, &cutoffs, None)?
                .get("nlwiki")
                .map(String::as_str),
            Some("2026-03")
        );
        let data = fixture.data.path();
        let pointer = storage::snapshot_pointer_path(data, "nlwiki");
        File::open(pointer)?
            .set_modified(SystemTime::now() - std::time::Duration::from_secs(30 * 86400))?;
        let prior = Some((&incremental, &incremental.wiki_proofs));
        assert!(validate_snapshots(data, &registry, &merge_only, &cutoffs, prior).is_err());
        let mut fleet = RunContext {
            schema_version: 2,
            ..merge_only
        };
        validate_snapshots(data, &registry, &fleet, &cutoffs, prior)?;
        let mut changed = incremental.wiki_proofs.clone();
        changed
            .get_mut("nlwiki")
            .expect("published fixture")
            .artifacts
            .clear();
        let drift = Some((&incremental, &changed));
        assert!(validate_snapshots(data, &registry, &fleet, &cutoffs, drift).is_err());
        fleet.refresh_wikis.insert("nlwiki".to_string());
        fleet.requested_snapshot_version = Some("2026-03".to_string());
        assert!(validate_snapshots(data, &registry, &fleet, &cutoffs, prior).is_err());
        assert!(fixture.lifecycle.path().is_dir());
        Ok(())
    }

    #[test]
    fn changed_artifact_and_change_plan_failures_stop_publication() -> Result<()> {
        let invalid_artifact = Fixture::new()?;
        let wiki_gdp = invalid_artifact.output.path().join("nlwiki/gdp.parquet");
        let document = artifact_receipt::read(&wiki_gdp)?;
        let mut invalid_schema = document.receipt;
        invalid_schema.parquet_schema.pop();
        artifact_receipt::write(&wiki_gdp, invalid_schema)?;
        invalid_artifact.prepare("invalid-changed-artifact")?;
        assert!(
            validate(
                invalid_artifact.data.path(),
                invalid_artifact.output.path(),
                &invalid_artifact.lifecycle_path,
                "invalid-changed-artifact",
            )
            .is_err()
        );

        let blocked_plan = Fixture::new()?;
        blocked_plan.prepare("blocked-change-plan")?;
        fs::create_dir(
            blocked_plan
                .output
                .path()
                .join("publication-change-plan.json"),
        )
        .expect("blocking change-plan directory should be created");
        let error = validate(
            blocked_plan.data.path(),
            blocked_plan.output.path(),
            &blocked_plan.lifecycle_path,
            "blocked-change-plan",
        )
        .expect_err("change-plan publication failure must fail the gate");
        assert!(format!("{error:#}").contains("publish incremental publication change plan"));
        Ok(())
    }

    #[test]
    fn publication_change_plan_invalidates_only_the_changed_wiki_family() {
        let families = [
            "monthly",
            "activity_tiers",
            "lifecycle",
            "page_week",
            "patrol",
        ];
        let wikis = ["dewiki", "frwiki", "itwiki", "nlwiki", "ptwiki", "svwiki"];
        let previous = wikis
            .into_iter()
            .map(|wiki| {
                let families = families
                    .into_iter()
                    .map(|family| {
                        (
                            family.to_string(),
                            FamilyPublicationProof {
                                receipt_identity: format!("{wiki}-{family}-receipt"),
                                algorithm_version: format!("{family}-v1"),
                            },
                        )
                    })
                    .collect();
                (
                    wiki.to_string(),
                    WikiPublicationProof {
                        snapshot: "2026-07".to_string(),
                        candidate_run_id: format!("prepare-{wiki}"),
                        candidate_relative: format!("_candidates/{wiki}/2026-07/prepare-{wiki}"),
                        ready_receipt_sha256: format!("ready-{wiki}"),
                        retention_source_ready_sha256: None,
                        families,
                        artifacts: BTreeMap::new(),
                        quality_signals: None,
                    },
                )
            })
            .collect::<BTreeMap<_, _>>();
        let mut current = previous.clone();
        current
            .get_mut("itwiki")
            .expect("itwiki proof")
            .families
            .get_mut("lifecycle")
            .expect("lifecycle family")
            .receipt_identity = "itwiki-lifecycle-recomputed".to_string();

        let plan = derive_publication_change_plan("publish-incremental", &current, Some(&previous));
        assert_eq!(
            plan.changed,
            vec![PublicationChange {
                wiki: "itwiki".to_string(),
                family: "lifecycle".to_string(),
            }]
        );
        assert_eq!(plan.reused.len(), wikis.len() * families.len() - 1);
    }

    #[test]
    fn stable_algorithm_versions_reject_same_snapshot_value_drift() {
        let previous = BTreeMap::from([(
            "dewiki".to_string(),
            WikiPublicationProof {
                snapshot: "2026-08".to_string(),
                candidate_run_id: "previous".to_string(),
                candidate_relative: "_candidates/dewiki/2026-08/previous".to_string(),
                ready_receipt_sha256: "ready-previous".to_string(),
                retention_source_ready_sha256: None,
                families: BTreeMap::from([(
                    "lifecycle".to_string(),
                    FamilyPublicationProof {
                        receipt_identity: "value-before".to_string(),
                        algorithm_version: "lifecycle-v4".to_string(),
                    },
                )]),
                artifacts: BTreeMap::new(),
                quality_signals: None,
            },
        )]);
        let mut current = previous.clone();
        current
            .get_mut("dewiki")
            .expect("dewiki proof")
            .families
            .get_mut("lifecycle")
            .expect("lifecycle proof")
            .receipt_identity = "value-after".to_string();

        let messages = stable_version_value_drift_messages(&current, Some(&previous));
        assert_eq!(messages.len(), 1);
        assert!(messages[0].contains("dewiki/lifecycle"));
        assert!(messages[0].contains("bump the algorithm version"));

        current.get_mut("dewiki").expect("dewiki proof").snapshot = "2026-09".to_string();
        assert!(stable_version_value_drift_messages(&current, Some(&previous)).is_empty());

        current.get_mut("dewiki").expect("dewiki proof").snapshot = "2026-08".to_string();
        current
            .get_mut("dewiki")
            .expect("dewiki proof")
            .families
            .get_mut("lifecycle")
            .expect("lifecycle proof")
            .algorithm_version = "lifecycle-v5".to_string();
        assert!(stable_version_value_drift_messages(&current, Some(&previous)).is_empty());
        assert!(stable_version_value_drift_messages(&current, None).is_empty());

        let mut with_unseen_proofs = current.clone();
        with_unseen_proofs.insert("frwiki".to_string(), current["dewiki"].clone());
        with_unseen_proofs
            .get_mut("dewiki")
            .expect("dewiki proof")
            .families
            .insert(
                "patrol".to_string(),
                FamilyPublicationProof {
                    receipt_identity: "patrol-value".to_string(),
                    algorithm_version: "patrol-v1".to_string(),
                },
            );
        assert!(
            stable_version_value_drift_messages(&with_unseen_proofs, Some(&previous)).is_empty()
        );
    }

    #[test]
    fn candidate_fingerprint_authentication_errors_are_reported() {
        let reference = ReadyCandidateReference {
            candidate_relative: "_candidates/nlwiki/2026-03/run".to_string(),
            snapshot: "2026-03".to_string(),
            run_id: "run".to_string(),
            core_family_receipt_identities: BTreeMap::new(),
            patrol_receipt_identity: String::new(),
            workload_profile: None,
            ready_receipt_sha256: String::new(),
        };
        let previous = WikiPublicationProof {
            snapshot: "2026-03".to_string(),
            candidate_run_id: "previous".to_string(),
            candidate_relative: "_candidates/nlwiki/2026-03/previous".to_string(),
            ready_receipt_sha256: String::new(),
            retention_source_ready_sha256: None,
            families: BTreeMap::new(),
            artifacts: BTreeMap::new(),
            quality_signals: None,
        };
        let mut blockers = Vec::new();
        record_candidate_fingerprint_drift(
            "nlwiki",
            &reference,
            &previous,
            &[],
            Err(anyhow::anyhow!("receipt changed")),
            &mut blockers,
        );
        assert_eq!(blockers.len(), 1);
        assert!(blockers[0].contains("candidate value fingerprints could not be authenticated"));
        assert!(blockers[0].contains("receipt changed"));
    }

    #[test]
    #[rustfmt::skip]
    fn scheduled_fingerprint_check_reports_ok_snapshot_change_and_drift() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.prepare("fingerprint-check")?;
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "fingerprint-check")?;
        let report_path = fixture.output.path().join("fingerprint-report.json");
        let report = fingerprint_check(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            Some(&report_path))?;
        assert_eq!(report.status, "ok");
        assert!(report.same_snapshot);
        assert!(report_path.is_file());

        let gate_path = fixture.output.path().join(RECEIPT_FILE);
        let mut changed_gate: GateReceipt = read_json(&gate_path)?;
        changed_gate
            .wiki_proofs
            .get_mut("nlwiki")
            .expect("fixture proof")
            .snapshot = "2026-04".to_string();
        fs::write(&gate_path, serde_json::to_vec(&changed_gate)?)?;
        let snapshot_changed = fingerprint_check(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            None)?;
        assert_eq!(snapshot_changed.status, "snapshot_changed");
        assert!(!snapshot_changed.same_snapshot);

        changed_gate
            .wiki_proofs
            .get_mut("nlwiki")
            .expect("fixture proof")
            .snapshot = "2026-03".to_string();
        changed_gate
            .wiki_proofs
            .get_mut("nlwiki")
            .expect("fixture proof")
            .families
            .values_mut()
            .next()
            .expect("fixture family")
            .receipt_identity = "drifted-value".to_string();
        fs::write(&gate_path, serde_json::to_vec(&changed_gate)?)?;
        let drift = fingerprint_check(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            None,
        )
        .expect_err("stable-version drift must block the scheduled check");
        assert!(drift.to_string().contains("fingerprint drift"));
        Ok(())
    }

    #[test]
    fn receipt_composition_matches_an_independent_semantic_scrub() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.prepare("receipt-composition")?;
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "receipt-composition",
        )
        .expect("receipt-composition gate should validate");
        let gate: GateReceipt = read_json(&fixture.output.path().join(RECEIPT_FILE))?;
        let scrub = artifact_receipt::scrub_published(fixture.output.path())?;

        for artifact in scrub
            .artifacts
            .iter()
            .filter(|artifact| artifact.path.starts_with("nlwiki/"))
        {
            let metric = Path::new(&artifact.path)
                .file_stem()
                .and_then(|name| name.to_str())
                .context("scrubbed metric path")?;
            let report = gate
                .metrics
                .get(metric)
                .and_then(|metric| metric.wikis.get("nlwiki"))
                .with_context(|| format!("gate has no nlwiki report for {metric}"))?;
            assert_eq!(artifact.rows, report.rows, "row mismatch for {metric}");
            assert_eq!(artifact.minimum_date, report.minimum_date);
            assert_eq!(artifact.maximum_date, report.maximum_date);
            let spec = METRICS
                .iter()
                .find(|spec| spec.name == metric)
                .context("metric contract")?;
            if let Some(column) = spec.conservation_column {
                assert_eq!(
                    artifact.conservation_totals.get(column).copied(),
                    report.conservation_total.map(i128::from),
                    "conservation mismatch for {metric}"
                );
            }
        }
        Ok(())
    }

    #[test]
    fn legacy_active_ready_candidate_is_authenticated_without_rewriting_it() -> Result<()> {
        let fixture = Fixture::new()?;
        let ready_path = fixture.ready_candidate("legacy-active")?;
        let candidate_dir = ready_path
            .parent()
            .context("legacy ready receipt should have a candidate directory")?;

        fs::remove_dir_all(fixture.output.path().join("nlwiki"))?;
        std::os::unix::fs::symlink(
            candidate_dir
                .join("nlwiki")
                .strip_prefix(fixture.output.path())?,
            fixture.output.path().join("nlwiki"),
        )
        .expect("current candidate symlink should be installed");

        let registry = load_lifecycle(&fixture.lifecycle_path)?;
        let current_proof = current_wiki_publication_proof(
            fixture.data.path(),
            fixture.output.path(),
            &registry,
            "nlwiki",
        )
        .expect("current family receipts should produce a publication proof");
        assert_eq!(current_proof.families.len(), 5);

        let mut legacy: ReadyWikiCandidate = read_json(&ready_path)?;
        let current_reference = ready_candidate_reference(
            fixture.data.path(),
            fixture.output.path(),
            candidate_dir,
            &legacy,
        )
        .expect("current family receipts should produce a ready reference");
        let mut incomplete_algorithms = crate::compute::family_receipt_algorithms(
            "nlwiki",
            &legacy.snapshot,
            fixture.data.path(),
            candidate_dir,
        )
        .expect("current family receipts should expose algorithm versions");
        incomplete_algorithms.remove(crate::metric_registry::MetricFamily::Monthly.name());
        assert!(
            current_family_publication_proofs(current_reference, &incomplete_algorithms)
                .unwrap_err()
                .to_string()
                .contains("has no algorithm version")
        );

        let mut invalid_artifacts = legacy.artifacts.clone();
        invalid_artifacts[0].receipt_sha256 = "0".repeat(64);
        assert!(artifact_backed_family_proofs(candidate_dir, &invalid_artifacts).is_err());

        for artifact in &mut legacy.artifacts {
            artifact.receipt_identity.clear();
            artifact.receipt_sha256.clear();
        }
        atomic_json(&ready_path, &legacy)?;
        for family in crate::metric_registry::MetricFamily::CORE {
            fs::remove_file(
                candidate_dir
                    .join("_stages/compute")
                    .join(family.name())
                    .join("nlwiki.json"),
            )
            .expect("legacy active candidate family receipt should be removable");
        }
        let legacy_ready_bytes = fs::read(&ready_path)?;

        let reference =
            active_ready_reference(fixture.data.path(), fixture.output.path(), "nlwiki")?
                .context("legacy active candidate should have an authenticated reference")?;
        assert_eq!(reference.run_id, "legacy-active");
        assert_eq!(fs::read(&ready_path)?, legacy_ready_bytes);

        let proof = current_wiki_publication_proof(
            fixture.data.path(),
            fixture.output.path(),
            &registry,
            "nlwiki",
        )
        .expect("legacy active candidate should produce a publication proof");
        assert!(proof.artifacts.values().all(|artifact| {
            !artifact.receipt_identity.is_empty() && artifact.receipt_sha256.len() == 64
        }));

        fixture.ready_candidate("new-ready")?;
        let index: ReadyCandidateIndex =
            read_json(&ready_index_path(fixture.output.path(), "nlwiki"))?;
        assert_eq!(index.newest_valid_ready.run_id, "new-ready");
        assert_eq!(
            index
                .active_published
                .context("ready index should retain the authenticated active baseline")?
                .run_id,
            "legacy-active"
        );
        let immediate_noop = publication_is_immediate_noop(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
        );
        let immediate_noop = immediate_noop.context("legacy replacement should be digestable")?;
        assert!(!immediate_noop);
        assert_eq!(fs::read(ready_path)?, legacy_ready_bytes);
        Ok(())
    }

    #[test]
    fn failed_deep_scrub_blocks_the_next_publication() -> Result<()> {
        let fixture = Fixture::new()?;
        artifact_receipt::record_scrub_failure(
            fixture.output.path(),
            "scrub-failed",
            &anyhow::anyhow!("independent semantic mismatch"),
        )
        .expect("failed scrub status should persist");
        let error = prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "publish-blocked",
        )
        .expect_err("failed scrub must block publication");
        assert!(format!("{error:#}").contains("scrub-failed"));
        Ok(())
    }

    #[test]
    fn ready_candidate_selection_rolls_back_without_touching_the_live_site() -> Result<()> {
        let fixture = Fixture::new()?;
        let ready = fixture.ready_candidate("candidate-1")?;
        assert!(ready.is_file());
        let mut legacy_ready: ReadyWikiCandidate = read_json(&ready)?;
        assert!(legacy_ready.quality_signals.is_some());
        legacy_ready.workload_profile = None;
        let candidate_dir = ready
            .parent()
            .context("ready receipt should have a parent")?;
        validate_ready_candidate(fixture.data.path(), candidate_dir, &legacy_ready)?;
        let original_wiki_dir = fixture.output.path().join("nlwiki");
        assert!(!original_wiki_dir.is_symlink());
        std::os::unix::fs::symlink(
            "stale-target",
            fixture.output.path().join(".nlwiki.select.publish-1.tmp"),
        )
        .expect("stale selection link fixture should be writable");

        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "publish-1",
        )
        .expect("ready publication should select candidate");
        assert!(original_wiki_dir.is_symlink());
        verify(fixture.output.path(), "publish-1")?;

        rollback_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "publish-1",
        )
        .expect("ready publication rollback should restore prior data");
        assert!(original_wiki_dir.is_dir());
        assert!(!original_wiki_dir.is_symlink());
        assert_eq!(
            storage::current_snapshot_version(fixture.data.path(), "nlwiki")?.as_deref(),
            Some("2026-03")
        );
        let selection: PublicationSelection =
            read_json(&selection_path(fixture.output.path(), "publish-1")?)?;
        assert_eq!(selection.state, "rolled_back");
        Ok(())
    }

    #[test]
    fn preparation_repairs_a_valid_but_lagging_index() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("candidate-a")?;
        let path = ready_index_path(fixture.output.path(), "nlwiki");
        let older = fs::read(&path)?;
        let ready_path = fixture.ready_candidate("candidate-b")?;
        fs::write(&path, older)?;
        let plan = plan_wiki_preparation(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "retry",
        )
        .expect("rediscover the complete candidate after an interrupted index write");
        assert_eq!(plan, WikiPreparationPlan::NoOp { ready_path });
        let repaired: ReadyCandidateIndex = read_json(&path)?;
        assert_eq!(repaired.newest_valid_ready.run_id, "candidate-b");
        Ok(())
    }

    #[test]
    fn preparation_planner_noops_or_seeds_only_reusable_stages() -> Result<()> {
        let fixture = Fixture::new()?;
        assert_eq!(
            plan_wiki_preparation(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-04",
                "new-snapshot",
            )
            .expect("new snapshot should require a build"),
            WikiPreparationPlan::Build {
                same_snapshot_candidate: false,
                compute_reused: false,
                patrol_reused: false,
            }
        );

        fs::create_dir_all(
            fixture
                .output
                .path()
                .join("_candidates/nlwiki/2026-03/incomplete"),
        )
        .expect("incomplete candidate fixture should write");
        let ready = fixture.ready_candidate("candidate-reusable")?;
        let state_path = crate::generation_lifecycle::state_path(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "candidate-reusable",
        )
        .expect("candidate state path should resolve");
        fs::remove_file(state_path).expect("candidate state should be removable");
        crate::generation_lifecycle::begin(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "candidate-reusable",
        )
        .expect("candidate lifecycle should restart");
        let invalid_ready = fixture.ready_candidate("zz-invalid")?;
        let invalid_dir = invalid_ready
            .parent()
            .context("invalid candidate should have a directory")?;
        let invalid_compute = invalid_dir.join("_stages/compute/monthly/nlwiki.json");
        let mut invalid_receipt: Value = read_json(&invalid_compute)?;
        invalid_receipt["algorithm_version"] = Value::String("superseded-algorithm".to_string());
        atomic_json(&invalid_compute, &invalid_receipt)?;
        let ready_index = ready_index_path(fixture.output.path(), "nlwiki");
        fs::remove_file(&ready_index).expect("ready index should be removable");
        assert_eq!(
            plan_wiki_preparation(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "noop-check",
            )
            .expect("unchanged snapshot should be reusable"),
            WikiPreparationPlan::NoOp { ready_path: ready }
        );
        let repaired: ReadyCandidateIndex =
            read_json(&ready_index).expect("no-op discovery should repair the ready index");
        assert_eq!(repaired.newest_valid_ready.run_id, "candidate-reusable");
        assert!(
            repaired
                .newest_valid_ready
                .core_family_receipt_identities
                .values()
                .all(|identity| !identity.is_empty())
        );
        assert!(
            !repaired
                .newest_valid_ready
                .patrol_receipt_identity
                .is_empty()
        );

        let source = wiki_candidate_dir(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "candidate-reusable",
        )
        .expect("candidate source path should resolve");
        let compute_receipt = source.join("_stages/compute/monthly/nlwiki.json");
        let mut receipt: Value = read_json(&compute_receipt)?;
        receipt["algorithm_version"] = Value::String("superseded-algorithm".to_string());
        atomic_json(&compute_receipt, &receipt)?;
        let failed_target =
            wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", "failed-copy")?;
        fs::write(&failed_target, b"block candidate directory")?;
        assert!(
            plan_wiki_preparation(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "failed-copy",
            )
            .is_err()
        );
        fs::remove_file(failed_target)?;

        let plan = plan_wiki_preparation(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "partial-reuse",
        )
        .expect("patrol-only reuse should plan");
        assert_eq!(
            plan,
            WikiPreparationPlan::Build {
                same_snapshot_candidate: true,
                compute_reused: false,
                patrol_reused: true,
            }
        );
        let target =
            wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", "partial-reuse")?;
        assert!(target.join("nlwiki/patrol.parquet").is_file());
        assert!(target.join("_stages/patrol_compute/nlwiki.json").is_file());
        assert!(!target.join("nlwiki/gdp.parquet").exists());

        fixture.ready_candidate("candidate-compute")?;
        crate::patrol::record_candidate_fingerprint_for_test(
            "nlwiki",
            "2026-03",
            fixture.data.path(),
            &source,
        )
        .expect("reusable patrol fingerprint should follow the generation fixture");
        let compute_source = wiki_candidate_dir(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "candidate-compute",
        )
        .expect("compute candidate path should resolve");
        let patrol_receipt = compute_source.join("_stages/patrol_compute/nlwiki.json");
        let mut patrol_value: Value = read_json(&patrol_receipt)?;
        patrol_value["algorithm_version"] = Value::String("superseded-patrol".to_string());
        atomic_json(&patrol_receipt, &patrol_value)?;
        assert_eq!(
            plan_wiki_preparation(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "combined-reuse",
            )
            .expect("independently reusable stages should combine"),
            WikiPreparationPlan::Build {
                same_snapshot_candidate: true,
                compute_reused: true,
                patrol_reused: true,
            }
        );
        let combined =
            wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", "combined-reuse")?;
        assert!(combined.join("nlwiki/gdp.parquet").is_file());
        assert!(combined.join("nlwiki/patrol.parquet").is_file());
        assert!(
            plan_wiki_preparation(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "candidate-reusable",
            )
            .is_err()
        );

        let copy_root = fixture.output.path().join("copy-error");
        fs::create_dir_all(&copy_root)?;
        let copy_target = fixture.output.path().join("copy-target");
        fs::create_dir_all(&copy_target)?;
        let abandoned_temporary =
            copy_target.join(format!(".missing.{}.reuse.tmp", std::process::id()));
        fs::write(&abandoned_temporary, b"abandoned")?;
        assert!(
            copy_candidate_files(&copy_root, &copy_target, &[copy_root.join("missing")],).is_err()
        );
        assert!(!abandoned_temporary.exists());
        Ok(())
    }

    #[test]
    fn preparation_planner_recovers_receipted_work_from_an_interrupted_candidate() {
        let fixture = Fixture::new().expect("interrupted candidate fixture should initialize");
        let ready = fixture
            .ready_candidate("interrupted-source")
            .expect("interrupted candidate should become ready before fault injection");
        let source = ready
            .parent()
            .expect("interrupted candidate should have a parent")
            .to_path_buf();
        fs::remove_file(&ready).expect("ready receipt fault injection should succeed");

        let plan = plan_wiki_preparation(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "resumed-candidate",
        )
        .expect("interrupted candidate should resume from receipts");
        assert_eq!(
            plan,
            WikiPreparationPlan::Build {
                same_snapshot_candidate: true,
                compute_reused: true,
                patrol_reused: true,
            }
        );
        let resumed = wiki_candidate_dir(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "resumed-candidate",
        )
        .expect("resumed candidate path should resolve");
        assert!(source.join("_stages/compute/monthly/nlwiki.json").is_file());
        assert!(resumed.join("nlwiki/page_weekly_edits.parquet").is_file());
        assert!(resumed.join("nlwiki/patrol.parquet").is_file());
        assert!(
            resumed
                .join("_stages/compute/monthly/nlwiki.json")
                .is_file()
        );
        assert!(resumed.join("_stages/patrol_compute/nlwiki.json").is_file());
        assert!(!resumed.join("ready.json").exists());
    }

    #[test]
    fn qualification_planner_recovers_core_before_a_late_patrol_dump() {
        let fixture = Fixture::new().expect("qualification recovery fixture should initialize");
        let empty_plan = plan_wiki_qualification_preparation(
            fixture.data.path(),
            fixture.output.path(),
            "dewiki",
            "2026-04",
            "empty-qualification",
        )
        .expect("a first qualification run should require a build");
        assert_eq!(
            empty_plan,
            WikiPreparationPlan::Build {
                same_snapshot_candidate: false,
                compute_reused: false,
                patrol_reused: false,
            }
        );
        prepare_hidden_qualification_fixture(&fixture, "waiting-for-patrol");
        let waiting = wiki_qualification_dir(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "waiting-for-patrol",
        )
        .expect("waiting qualification path should resolve");
        crate::compute::record_candidate_fingerprint_for_test(
            "nlwiki",
            "2026-03",
            fixture.data.path(),
            &waiting,
        )
        .expect("core family receipts should record");
        fs::remove_file(waiting.join("_stages/patrol_compute/nlwiki.json"))
            .expect("late-patrol fixture must not retain its patrol stage receipt");

        let plan = plan_wiki_qualification_preparation(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "patrol-retry",
        )
        .expect("core-only qualification work should resume");
        assert_eq!(
            plan,
            WikiPreparationPlan::Build {
                same_snapshot_candidate: true,
                compute_reused: true,
                patrol_reused: false,
            }
        );
        let resumed =
            wiki_qualification_dir(fixture.output.path(), "nlwiki", "2026-03", "patrol-retry")
                .expect("resumed qualification path should resolve");
        assert!(resumed.join("nlwiki/gdp.parquet").is_file());
        assert!(resumed.join("nlwiki/page_weekly_edits.parquet").is_file());
        assert!(!resumed.join("_stages/patrol_compute/nlwiki.json").exists());
        assert!(!resumed.join("qualification.json").exists());

        crate::patrol::record_candidate_fingerprint_for_test(
            "nlwiki",
            "2026-03",
            fixture.data.path(),
            &waiting,
        )
        .expect("patrol receipt should record once its source is available");
        let complete = plan_wiki_qualification_preparation(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "complete-retry",
        )
        .expect("independently complete qualification work should be reusable");
        assert_eq!(
            complete,
            WikiPreparationPlan::Build {
                same_snapshot_candidate: true,
                compute_reused: true,
                patrol_reused: true,
            }
        );
    }

    #[test]
    fn forced_candidate_rebuild_starts_one_new_immutable_generation() {
        let fixture = Fixture::new().expect("candidate rebuild fixture should initialize");
        begin_wiki_candidate_rebuild(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "forced-rebuild-1",
        )
        .expect("a fresh rebuild generation should start");
        assert!(
            crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "forced-rebuild-1",
            )
            .expect("generation state should load")
            .is_some()
        );
        assert!(
            begin_wiki_candidate_rebuild(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "forced-rebuild-1",
            )
            .is_err()
        );
        assert!(
            begin_wiki_candidate_rebuild(
                fixture.output.path(),
                "../unsafe",
                "2026-03",
                "forced-rebuild-2",
            )
            .is_err()
        );
    }

    #[test]
    fn ready_index_recovery_fails_when_every_candidate_is_unauthenticated() {
        let fixture = Fixture::new().expect("recovery fixture should initialize");
        let ready_path = fixture
            .ready_candidate("only-invalid")
            .expect("invalid candidate fixture should write");
        let candidate_dir = ready_path
            .parent()
            .expect("candidate ready receipt should have a parent");
        let monthly_receipt = candidate_dir.join("_stages/compute/monthly/nlwiki.json");
        let mut receipt: Value =
            read_json(&monthly_receipt).expect("monthly receipt should be readable");
        receipt["algorithm_version"] = Value::String("superseded-algorithm".to_string());
        atomic_json(&monthly_receipt, &receipt).expect("monthly receipt should be corruptible");

        let error =
            discover_latest_ready_candidate(fixture.data.path(), fixture.output.path(), "nlwiki")
                .expect_err("recovery must fail when every candidate is unauthenticated");
        assert!(format!("{error:#}").contains("no authenticated ready candidate found"));
    }

    #[test]
    fn preparation_planner_adopts_fingerprinted_legacy_outputs() -> Result<()> {
        let fixture = Fixture::new()?;
        // Reuse the fixture helper to finish the selected input generation, then
        // remove its candidate so the only reusable metrics are the legacy
        // `output/<wiki>` directory created before candidate publication.
        fixture.ready_candidate("generation-fixture")?;
        fs::remove_dir_all(fixture.output.path().join("_candidates/nlwiki"))?;
        crate::compute::record_candidate_fingerprint_for_test(
            "nlwiki",
            "2026-03",
            fixture.data.path(),
            fixture.output.path(),
        )
        .expect("legacy compute receipt should be recordable");
        crate::patrol::record_candidate_fingerprint_for_test(
            "nlwiki",
            "2026-03",
            fixture.data.path(),
            fixture.output.path(),
        )
        .expect("legacy patrol receipt should be recordable");

        assert_eq!(
            plan_wiki_preparation(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "legacy-adoption",
            )
            .expect("fingerprinted legacy outputs should be adoptable"),
            WikiPreparationPlan::Build {
                same_snapshot_candidate: true,
                compute_reused: true,
                patrol_reused: true,
            }
        );
        let adopted = wiki_candidate_dir(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "legacy-adoption",
        )
        .expect("adopted candidate path should resolve");
        assert!(adopted.join("nlwiki/page_weekly_edits.parquet").is_file());
        assert!(adopted.join("nlwiki/patrol.parquet").is_file());
        for family in ["monthly", "activity_tiers", "lifecycle", "page_week"] {
            assert!(
                adopted
                    .join("_stages/compute")
                    .join(family)
                    .join("nlwiki.json")
                    .is_file()
            );
        }
        assert!(adopted.join("_stages/patrol_compute/nlwiki.json").is_file());
        Ok(())
    }

    #[test]
    fn preparation_planner_rebuilds_compute_while_bootstrapping_workload_profile() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("profile-source")?;
        let profile =
            crate::workload_profile::profile_path(fixture.data.path(), "nlwiki", "2026-03")
                .expect("workload profile path should resolve");
        fs::remove_file(profile)?;

        let plan = plan_wiki_preparation(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "profile-bootstrap",
        )
        .expect("missing workload profile should conservatively invalidate compute reuse");
        assert_eq!(
            plan,
            WikiPreparationPlan::Build {
                same_snapshot_candidate: true,
                compute_reused: false,
                patrol_reused: true,
            }
        );
        let target = wiki_candidate_dir(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "profile-bootstrap",
        )
        .expect("bootstrap candidate path should resolve");
        assert!(target.join("nlwiki/gdp.parquet").is_file());
        assert!(target.join("nlwiki/patrol.parquet").is_file());
        assert!(!target.join("nlwiki/page_weekly_edits.parquet").exists());
        assert!(
            crate::compute::record_candidate_fingerprint_for_test(
                "nlwiki",
                "2026-03",
                fixture.data.path(),
                &target,
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn ready_index_reference_reports_missing_compute_and_patrol_receipts() -> Result<()> {
        let fixture = Fixture::new()?;
        let ready_path = fixture.ready_candidate("receipt-errors")?;
        let candidate = ready_path
            .parent()
            .context("ready receipt should have a candidate directory")?
            .to_path_buf();
        let ready: ReadyWikiCandidate = read_json(&candidate.join("ready.json"))?;

        fs::remove_file(candidate.join("_stages/compute/monthly/nlwiki.json"))?;
        let compute_error = ready_candidate_reference(
            fixture.data.path(),
            fixture.output.path(),
            &candidate,
            &ready,
        )
        .expect_err("missing compute-family receipt must fail the ready index");
        assert!(
            compute_error
                .to_string()
                .contains("does not have an authenticated compute-family receipt set")
        );

        crate::compute::record_candidate_fingerprint_for_test(
            "nlwiki",
            "2026-03",
            fixture.data.path(),
            &candidate,
        )
        .expect("complete compute-family receipts should be recordable");
        fs::remove_file(candidate.join("_stages/patrol_compute/nlwiki.json"))?;
        let patrol_error = ready_candidate_reference(
            fixture.data.path(),
            fixture.output.path(),
            &candidate,
            &ready,
        )
        .expect_err("missing patrol receipt must fail the ready index");
        assert!(patrol_error.to_string().contains("reusable patrol receipt"));
        Ok(())
    }

    #[test]
    fn ready_candidate_commit_retires_superseded_candidates_and_backup() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("candidate-1")?;
        fixture.ready_candidate("candidate-2")?;

        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "publish-2",
        )
        .expect("candidate should prepare for commit");
        let selection_file = selection_path(fixture.output.path(), "publish-2")?;
        let mut interrupted: PublicationSelection = read_json(&selection_file)?;
        interrupted.state = "committing".to_string();
        interrupted.entries[0].previous_candidate_relative =
            Some("_candidates/nlwiki/invalid/run".to_string());
        atomic_json(&selection_file, &interrupted)?;
        let future = fixture
            .output
            .path()
            .join("_candidates/nlwiki/2026-04/pending");
        fs::create_dir_all(&future)?;
        fs::write(future.join("ready.json"), b"still being prepared")?;
        let index_path = ready_index_path(fixture.output.path(), "nlwiki");
        let mut stale: ReadyCandidateIndex = read_json(&index_path)?;
        stale.newest_valid_ready.snapshot = "2026-04".to_string();
        atomic_json(&index_path, &stale)?;
        commit_ready_publication(fixture.data.path(), fixture.output.path(), "publish-2")?;
        assert!(future.join("ready.json").is_file());
        assert_eq!(
            read_json::<ReadyCandidateIndex>(&index_path)?
                .newest_valid_ready
                .snapshot,
            "2026-03"
        );

        let active = fixture.output.path().join("nlwiki");
        assert!(active.is_symlink());
        assert!(
            fixture
                .output
                .path()
                .join("_candidates/nlwiki/2026-03/candidate-2")
                .is_dir()
        );
        assert!(
            !fixture
                .output
                .path()
                .join("_candidates/nlwiki/2026-03/candidate-1")
                .exists()
        );
        assert_eq!(
            crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "candidate-1",
            )
            .expect("retired candidate state should load")
            .context("retired candidate state should remain")?
            .state,
            crate::generation_lifecycle::GenerationState::Retired
        );
        let selection: PublicationSelection =
            read_json(&selection_path(fixture.output.path(), "publish-2")?)?;
        assert_eq!(selection.state, "committed");
        assert!(
            !fixture
                .output
                .path()
                .join("_publication_transactions/publish-2/backups/nlwiki")
                .exists()
        );

        let page_weekly = fixture
            .output
            .path()
            .join("nlwiki/page_weekly_edits.parquet");
        let page_weekly_before = fs::read(&page_weekly)?;
        let candidate_before = fs::read(fixture.output.path().join(CANDIDATE_FILE))?;
        let receipt_before = fs::read(fixture.output.path().join(RECEIPT_FILE))?;

        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "publish-noop",
        )
        .expect("unchanged candidate publication should prepare");
        let no_op: PublicationSelection =
            read_json(&selection_path(fixture.output.path(), "publish-noop")?)?;
        assert!(no_op.entries.is_empty());
        assert_eq!(no_op.state, "no_op");
        assert_eq!(fs::read(&page_weekly)?, page_weekly_before);
        assert_eq!(
            fs::read(fixture.output.path().join(CANDIDATE_FILE))?,
            candidate_before
        );
        assert_eq!(
            fs::read(fixture.output.path().join(RECEIPT_FILE))?,
            receipt_before
        );
        assert!(
            commit_ready_publication(fixture.data.path(), fixture.output.path(), "publish-noop")
                .is_err()
        );

        let repair_target = fixture.output.path().join("gdp.parquet");
        fs::write(&repair_target, b"interrupted publication debris")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "publish-repair",
        )
        .expect("damaged published inventory should rebuild transactionally");
        commit_ready_publication(fixture.data.path(), fixture.output.path(), "publish-repair")
            .expect("repaired publication should commit");
        assert_ne!(fs::read(&repair_target)?, b"interrupted publication debris");

        let candidate_2 =
            wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", "candidate-2")?;
        let candidate_3 =
            wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", "candidate-3")?;
        fs::create_dir_all(candidate_3.join("nlwiki"))?;
        for spec in &METRICS {
            let source = candidate_2
                .join("nlwiki")
                .join(format!("{}.parquet", spec.name));
            let target = candidate_3
                .join("nlwiki")
                .join(format!("{}.parquet", spec.name));
            fs::copy(&source, &target).expect("new candidate metric should copy");
            fs::copy(
                crate::artifact_receipt::sidecar_path(&source)?,
                crate::artifact_receipt::sidecar_path(&target)?,
            )
            .expect("new candidate receipt should copy");
        }
        fs::copy(
            candidate_2
                .join("nlwiki")
                .join(crate::compute::EDITOR_IDENTITY_REPORT),
            candidate_3
                .join("nlwiki")
                .join(crate::compute::EDITOR_IDENTITY_REPORT),
        )
        .expect("cloned candidate identity coverage should copy");
        for relative in [
            "_stages/compute/monthly/nlwiki.json",
            "_stages/compute/activity_tiers/nlwiki.json",
            "_stages/compute/lifecycle/nlwiki.json",
            "_stages/compute/page_week/nlwiki.json",
            "_stages/patrol_compute/nlwiki.json",
        ] {
            let target = candidate_3.join(relative);
            fs::create_dir_all(target.parent().context("cloned receipt parent")?)?;
            fs::copy(candidate_2.join(relative), target)?;
        }
        let mut cloned: ReadyWikiCandidate = read_json(&candidate_2.join("ready.json"))?;
        cloned.run_id = "candidate-3".to_string();
        cloned.ready_at_unix += 1;
        atomic_json(&candidate_3.join("ready.json"), &cloned)?;
        write_ready_index(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            &(cloned, candidate_3.clone()),
        )
        .expect("manually cloned ready candidate should update its index");
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "publish-symlink-backup",
        )
        .expect("symlink-backed candidate should prepare");
        commit_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            "publish-symlink-backup",
        )
        .expect("symlink-backed candidate should commit");
        assert_eq!(
            crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "candidate-2",
            )
            .expect("rollback candidate state should load")
            .context("rollback candidate state should remain")?
            .state,
            crate::generation_lifecycle::GenerationState::Superseded
        );
        assert!(candidate_2.is_dir());
        assert_eq!(
            crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "candidate-3",
            )
            .expect("published candidate state should load")
            .context("published candidate state should exist")?
            .state,
            crate::generation_lifecycle::GenerationState::Published
        );
        Ok(())
    }

    #[test]
    fn retained_monthly_v5_candidate_migrates_only_the_monthly_family() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("retained-monthly-v5-source")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "retained-monthly-v5-initial-publication",
        )
        .expect("initial current-schema publication should prepare");
        commit_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            "retained-monthly-v5-initial-publication",
        )
        .expect("initial current-schema publication should commit");

        let source_candidate =
            fixture.rewrite_candidate_monthly_to_v5("retained-monthly-v5-source")?;
        let source_ready_path = source_candidate.join("ready.json");
        let source_ready: ReadyWikiCandidate = read_json(&source_ready_path)?;
        let (_, authorized_source_sha256) = storage::sha256_file(&source_ready_path)?;
        #[rustfmt::skip]
        let source_monthly_migration_required = crate::retained_monthly_migration::migration_required("nlwiki", "2026-03", &source_ready.run_id, &source_candidate)?;
        assert!(source_monthly_migration_required);
        #[rustfmt::skip]
        let non_monthly_families_current_without_profile = crate::compute::retained_candidate_non_monthly_families_current("nlwiki", "2026-03", &source_candidate, None)?;
        assert!(!non_monthly_families_current_without_profile);
        let activity_receipt = crate::compute::family_stage_receipt(
            &source_candidate,
            "nlwiki",
            crate::metric_registry::MetricFamily::ActivityTiers,
        );
        let activity_receipt_bytes = fs::read(&activity_receipt)?;
        fs::remove_file(&activity_receipt)?;
        let missing_activity_receipt_is_current =
            crate::compute::retained_candidate_non_monthly_families_current(
                "nlwiki",
                "2026-03",
                &source_candidate,
                source_ready.workload_profile.as_ref(),
            );
        fs::write(&activity_receipt, activity_receipt_bytes)?;
        assert!(!missing_activity_receipt_is_current?);
        assert!(
            crate::retained_monthly_migration::migration_required(
                "",
                "2026-03",
                &source_ready.run_id,
                &source_candidate,
            )
            .is_err()
        );
        assert!(
            crate::retained_monthly_migration::migration_required(
                "nlwiki",
                "2026-13",
                &source_ready.run_id,
                &source_candidate,
            )
            .is_err()
        );

        let incomplete_target = TestDir::new()?;
        assert!(
            crate::retained_monthly_migration::migrate_candidate(
                "nlwiki",
                "2026-03",
                &source_ready.run_id,
                &source_candidate,
                incomplete_target.path(),
            )
            .is_err()
        );

        let generation_manifest_path =
            storage::generation_manifest_path(fixture.data.path(), "nlwiki", "2026-03")?;
        let stale_generation_manifest = fs::read(&generation_manifest_path)?;
        for command in [
            crate::Commands::RetentionAudit {
                lifecycle: fixture.lifecycle_path.clone(),
                wikis: vec!["nlwiki".to_string()],
            },
            crate::Commands::RetentionApply {
                lifecycle: fixture.lifecycle_path.clone(),
                // Naming a wiki twice cleans it once.
                wikis: vec!["nlwiki".to_string(); 2],
            },
        ] {
            crate::run_with_ops(
                crate::Cli {
                    data_dir: fixture.data.path().to_path_buf(),
                    output_dir: fixture.output.path().to_path_buf(),
                    run_id: None,
                    command,
                },
                &crate::RealOps,
            )
            .expect("retention should authorize and purge the exact ready source");
        }
        assert!(!generation_manifest_path.is_file());

        #[rustfmt::skip]
        let migrated_ready_path = migrate_retained_candidate(fixture.data.path(), fixture.output.path(), &fixture.lifecycle_path, "nlwiki", "2026-03", "retained-monthly-v6-migrated")?;
        let migrated_candidate = migrated_ready_path
            .parent()
            .context("migrated ready receipt should have a candidate directory")?;
        let migrated_ready: ReadyWikiCandidate = read_json(&migrated_ready_path)?;
        let migration = migrated_ready
            .migrated_from_retained_candidate
            .as_ref()
            .context("monthly migration lineage should be recorded")?;
        assert_eq!(migration.source_run_id, source_ready.run_id);
        assert_eq!(migration.source_ready_sha256, authorized_source_sha256);
        assert_eq!(
            migration.migration,
            crate::retained_monthly_migration::MIGRATION_ID
        );
        assert!(ready_index_has_current_core_receipts(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
        )?);
        fs::write(&generation_manifest_path, stale_generation_manifest)?;
        assert!(
            storage::ensure_generation_manifest(fixture.data.path(), "nlwiki", "2026-03").is_err(),
            "the retained snapshot's stale manifest should lack its purged marker inventory"
        );
        #[rustfmt::skip]
        crate::retained_monthly_migration::validate_migration("nlwiki", "2026-03", &source_ready.run_id, &source_candidate, migrated_candidate)?;
        validate_ready_candidate(fixture.data.path(), migrated_candidate, &migrated_ready)?;
        #[rustfmt::skip]
        let migrated_monthly_migration_required = crate::retained_monthly_migration::migration_required("nlwiki", "2026-03", &migrated_ready.run_id, migrated_candidate)?;
        assert!(!migrated_monthly_migration_required);

        let gdp = ParquetReader::new(File::open(migrated_candidate.join("nlwiki/gdp.parquet"))?)
            .finish()?;
        assert_eq!(gdp.column("bytes_per_edit")?.f64()?.get(0), None);
        assert_eq!(gdp.column("bytes_per_editor")?.f64()?.get(0), Some(1.0));
        assert_eq!(gdp.column("revert_rate")?.f64()?.get(0), None);
        assert!(generation_manifest_path.is_file());
        assert!(
            storage::ensure_generation_manifest(fixture.data.path(), "nlwiki", "2026-03").is_err()
        );
        Ok(())
    }

    #[test]
    fn retained_candidate_composes_monthly_activity_lifecycle_and_patrol_repairs() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("retained-family-composition-source")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "retained-family-composition-initial-publication",
        )
        .expect("initial publication should prepare");
        commit_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            "retained-family-composition-initial-publication",
        )
        .expect("initial publication should commit");

        fixture.rewrite_candidate_monthly_to_v5("retained-family-composition-source")?;
        fixture.rewrite_candidate_lifecycle_to_v3("retained-family-composition-source")?;
        fixture.rewrite_candidate_activity_tiers_to_v5("retained-family-composition-source")?;
        let source_candidate =
            fixture.rewrite_candidate_patrol_to_v5("retained-family-composition-source")?;
        let source_ready: ReadyWikiCandidate = read_json(&source_candidate.join("ready.json"))?;

        for command in [
            crate::Commands::RetentionAudit {
                lifecycle: fixture.lifecycle_path.clone(),
                wikis: vec!["nlwiki".to_string()],
            },
            crate::Commands::RetentionApply {
                lifecycle: fixture.lifecycle_path.clone(),
                wikis: vec!["nlwiki".to_string()],
            },
        ] {
            crate::run_with_ops(
                crate::Cli {
                    data_dir: fixture.data.path().to_path_buf(),
                    output_dir: fixture.output.path().to_path_buf(),
                    run_id: None,
                    command,
                },
                &crate::RealOps,
            )
            .expect("retention should authorize and purge the exact migrated source");
        }

        #[rustfmt::skip]
        let migrated_ready_path = migrate_retained_candidate(fixture.data.path(), fixture.output.path(), &fixture.lifecycle_path, "nlwiki", "2026-03", "retained-family-composition-migrated")?;
        let migrated_candidate = migrated_ready_path
            .parent()
            .context("composed migration ready receipt should have a candidate directory")?;
        let migrated_ready: ReadyWikiCandidate = read_json(&migrated_ready_path)?;
        let migration = migrated_ready
            .migrated_from_retained_candidate
            .as_ref()
            .context("composed retained migration should record its lineage")?;
        assert_eq!(migration.source_run_id, source_ready.run_id);
        assert_eq!(
            migration.migration,
            RETAINED_FAMILY_COMPOSITION_MIGRATION_ID
        );
        assert_eq!(
            migration.migrated_families,
            ["activity_tiers", "lifecycle", "monthly", "patrol"]
                .map(str::to_string)
                .to_vec()
        );
        validate_ready_candidate(fixture.data.path(), migrated_candidate, &migrated_ready)?;
        assert!(
            !storage::generation_manifest_path(fixture.data.path(), "nlwiki", "2026-03")?.is_file()
        );
        Ok(())
    }

    #[test]
    fn retained_v3_candidate_migration_reuses_receipted_outputs_without_reingest() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("retained-v3-source")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "retained-v3-initial-publication",
        )
        .expect("initial current-schema publication should prepare");
        commit_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            "retained-v3-initial-publication",
        )
        .expect("initial current-schema publication should commit");

        #[rustfmt::skip]
        let source_v4_candidate = wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", "retained-v3-source")?;
        let failed_downgrade_temp = source_v4_candidate
            .join("nlwiki/labor_churn.parquet")
            .with_extension("parquet.v3-migration-fixture.tmp");
        fs::create_dir(&failed_downgrade_temp)?;
        let failed_downgrade = crate::compute::downgrade_lifecycle_candidate_to_v3_for_test(
            "nlwiki",
            "2026-03",
            fixture.data.path(),
            &source_v4_candidate,
        );
        fs::remove_dir(&failed_downgrade_temp)?;
        assert!(failed_downgrade.is_err());

        let source_candidate = fixture.rewrite_candidate_lifecycle_to_v3("retained-v3-source")?;
        #[rustfmt::skip]
        assert!(!crate::retained_activity_migration::activity_tier_migration_required("nlwiki", "2026-03", &source_candidate).expect("current activity tier receipts should remain current"));
        let source_ready_path = source_candidate.join("ready.json");
        let source_ready: ReadyWikiCandidate = read_json(&source_ready_path)?;
        assert!(ready_candidate_merge_contracts(&source_candidate, &source_ready).is_err());

        let migrate_families_to = |target_candidate: &Path| {
            crate::compute::migrate_retained_candidate_families(
                "nlwiki",
                "2026-03",
                &source_ready.run_id,
                fixture.data.path(),
                &source_candidate,
                target_candidate,
            )
        };
        for (family, expected_error) in [
            (
                crate::metric_registry::MetricFamily::Monthly,
                "monthly family",
            ),
            (
                crate::metric_registry::MetricFamily::Lifecycle,
                "lifecycle v3 candidate",
            ),
        ] {
            let receipt_path =
                crate::compute::family_stage_receipt(&source_candidate, "nlwiki", family);
            let original_receipt = fs::read(&receipt_path)?;
            let mut altered_receipt: Value = serde_json::from_slice(&original_receipt)?;
            altered_receipt["algorithm_version"] = json!("incompatible-test-algorithm");
            atomic_json(&receipt_path, &altered_receipt)?;
            let error = migrate_families_to(&source_candidate)
                .expect_err("an incompatible family receipt must fail");
            fs::write(&receipt_path, original_receipt)?;
            assert!(error.to_string().contains(expected_error));
        }

        let write_failure_root = TestDir::new()?;
        let write_failure_wiki = write_failure_root.path().join("nlwiki");
        fs::create_dir_all(&write_failure_wiki)?;
        #[rustfmt::skip]
        fs::copy(source_candidate.join("nlwiki/labor_churn.parquet"), write_failure_wiki.join("labor_churn.parquet"))?;
        fs::set_permissions(&write_failure_wiki, std::fs::Permissions::from_mode(0o555))?;
        let write_failure = migrate_families_to(write_failure_root.path());
        fs::set_permissions(&write_failure_wiki, std::fs::Permissions::from_mode(0o755))?;
        assert!(write_failure.is_err());

        let source_candidate =
            fixture.rewrite_candidate_activity_tiers_to_v5("retained-v3-source")?;
        let source_ready: ReadyWikiCandidate = read_json(&source_ready_path)?;
        let (_, authorized_source_sha256) = storage::sha256_file(&source_ready_path)?;

        let staged_root = TestDir::new()?;
        let staged_candidate = staged_root.path().join("candidate");
        let staged_wiki = staged_candidate.join("nlwiki");
        fs::create_dir_all(&staged_wiki)?;
        let first_activity_metric = crate::metric_registry::MetricFamily::ActivityTiers
            .metrics()
            .first()
            .context("activity-tier fixture has no output metrics")?;
        let staged_metric = staged_wiki.join(format!("{first_activity_metric}.parquet"));
        let source_metric = source_candidate
            .join("nlwiki")
            .join(format!("{first_activity_metric}.parquet"));
        #[rustfmt::skip]
        fs::copy(&source_metric, &staged_metric).expect("source activity artifact should copy into the staging fixture");
        fs::write(&staged_metric, b"tampered retained migration staging copy")?;
        let staging_error = crate::retained_activity_migration::stage_activity_tier_receipts(
            "nlwiki",
            "2026-03",
            &source_ready.run_id,
            &source_candidate,
            &staged_candidate,
        )
        .expect_err("changed staging bytes should fail closed");
        assert!(staging_error.to_string().contains("staging copy differs"));

        let activity_stage_receipt = crate::compute::family_stage_receipt(
            &source_candidate,
            "nlwiki",
            crate::metric_registry::MetricFamily::ActivityTiers,
        );
        let original_activity_stage_receipt = fs::read(&activity_stage_receipt)?;
        let mut invalid_activity_stage_receipt: Value =
            serde_json::from_slice(&original_activity_stage_receipt)?;
        invalid_activity_stage_receipt["algorithm_version"] =
            json!("unsupported-retained-activity-fixture");
        atomic_json(&activity_stage_receipt, &invalid_activity_stage_receipt)?;
        let invalid_source_error =
            crate::retained_activity_migration::stage_activity_tier_receipts(
                "nlwiki",
                "2026-03",
                &source_ready.run_id,
                &source_candidate,
                &staged_candidate,
            )
            .expect_err("unsupported retained activity receipts should fail closed");
        fs::write(&activity_stage_receipt, &original_activity_stage_receipt)?;
        assert!(
            invalid_source_error
                .to_string()
                .contains("not an authenticated")
        );

        for command in [
            crate::Commands::RetentionAudit {
                lifecycle: fixture.lifecycle_path.clone(),
                wikis: vec!["nlwiki".to_string()],
            },
            crate::Commands::RetentionApply {
                lifecycle: fixture.lifecycle_path.clone(),
                wikis: vec!["nlwiki".to_string()],
            },
        ] {
            crate::run_with_ops(
                crate::Cli {
                    data_dir: fixture.data.path().to_path_buf(),
                    output_dir: fixture.output.path().to_path_buf(),
                    run_id: None,
                    command,
                },
                &crate::RealOps,
            )
            .expect("retention should authorize and purge the exact ready source");
        }

        let pre_migration_plan_result = plan_wiki_preparation(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "retained-v3-pre-migration",
        );
        let pre_migration_plan = pre_migration_plan_result?;
        assert!(!matches!(
            pre_migration_plan,
            WikiPreparationPlan::NoOp { .. }
        ));

        for family in crate::metric_registry::MetricFamily::CORE {
            let receipt_path =
                crate::compute::family_stage_receipt(&source_candidate, "nlwiki", family);
            crate::fingerprint::set_computation_version_for_test(&receipt_path, "0.1.1")?;
        }
        let patrol_receipt = source_candidate
            .join("_stages")
            .join("patrol_compute")
            .join("nlwiki.json");
        crate::fingerprint::set_computation_version_for_test(&patrol_receipt, "0.1.1")?;
        let patrol_output = crate::fingerprint::TrackedPath::new(
            "output/nlwiki/patrol.parquet",
            source_candidate.join("nlwiki/patrol.parquet"),
        );
        let patrol_spec = crate::fingerprint::StageSpec {
            stage: "patrol_compute",
            scope: "nlwiki",
            selected_snapshot: Some("2026-03"),
            algorithm_version: crate::patrol::algorithm_version(),
        };
        let strict_patrol_receipt_check = crate::fingerprint::outputs_reusable(
            &patrol_receipt,
            patrol_spec,
            std::slice::from_ref(&patrol_output),
        );
        let strict_patrol_receipt_current = strict_patrol_receipt_check?;
        assert!(!strict_patrol_receipt_current);
        let retained_patrol_receipt_check = crate::fingerprint::retained_outputs_reusable(
            &patrol_receipt,
            patrol_spec,
            &[patrol_output],
        );
        let retained_patrol_receipt_current = retained_patrol_receipt_check?;
        assert!(retained_patrol_receipt_current);

        #[rustfmt::skip]
        crate::run_with_ops(crate::Cli {
                data_dir: fixture.data.path().to_path_buf(),
                output_dir: fixture.output.path().to_path_buf(),
                run_id: Some("retained-v3-migrated".to_string()),
                command: crate::Commands::MigrateRetainedCandidate {
                    lifecycle: fixture.lifecycle_path.clone(),
                    wiki: "nlwiki".to_string(),
                    version: "2026-03".to_string(),
                },
            }, &crate::RealOps)?;
        #[rustfmt::skip]
        let migrated_ready_path = wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", "retained-v3-migrated")?.join("ready.json");
        let migrated_candidate = migrated_ready_path
            .parent()
            .context("migrated ready receipt should have a candidate directory")?;
        let migrated_ready: ReadyWikiCandidate = read_json(&migrated_ready_path)?;
        let mut unqualified_ready = migrated_ready.clone();
        unqualified_ready.workload_profile = None;
        assert!(
            validate_retained_migration_payload(migrated_candidate, &unqualified_ready).is_err()
        );

        let gdp_path = migrated_candidate.join("nlwiki/gdp.parquet");
        let gdp_sidecar_path = artifact_receipt::sidecar_path(&gdp_path)?;
        let original_gdp = fs::read(&gdp_path)?;
        let original_gdp_receipt = fs::read(&gdp_sidecar_path)?;
        let mut mislabeled_gdp = ParquetReader::new(File::open(&gdp_path)?).finish()?;
        let wrong_wiki = Column::new("wiki".into(), vec!["dewiki"; mislabeled_gdp.height()]);
        mislabeled_gdp.replace("wiki", wrong_wiki)?;
        ParquetWriter::new(File::create(&gdp_path)?).finish(&mut mislabeled_gdp)?;
        #[rustfmt::skip]
        artifact_receipt::scan_and_write(&gdp_path, "nlwiki/gdp.parquet", crate::metric_registry::MetricId::Gdp.definition().algorithm_version, "retained-migration-semantic-summary-test")?;
        let mut mislabeled_ready = migrated_ready.clone();
        let gdp_artifact = mislabeled_ready
            .artifacts
            .iter_mut()
            .find(|artifact| artifact.path == "nlwiki/gdp.parquet")
            .context("migrated GDP artifact should exist")?;
        *gdp_artifact = prepared_artifact(migrated_candidate, &gdp_path)?;
        let semantic_error =
            validate_retained_migration_payload(migrated_candidate, &mislabeled_ready);
        fs::write(&gdp_path, original_gdp)?;
        fs::write(&gdp_sidecar_path, original_gdp_receipt)?;
        assert!(semantic_error.is_err());

        let migration = migrated_ready
            .migrated_from_retained_candidate
            .as_ref()
            .context("migration lineage should be recorded")?;
        assert_eq!(migration.source_run_id, source_ready.run_id);
        assert_eq!(migration.source_ready_sha256, authorized_source_sha256);
        assert_eq!(
            migration.migration,
            RETAINED_LIFECYCLE_AND_ACTIVITY_MIGRATION_ID
        );
        validate_ready_candidate(fixture.data.path(), migrated_candidate, &migrated_ready)?;
        let repeated_plan_result = plan_wiki_preparation(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "retained-v3-repeat",
        );
        let repeated_plan = repeated_plan_result?;
        assert!(matches!(
            repeated_plan,
            WikiPreparationPlan::NoOp { ready_path } if ready_path == migrated_ready_path
        ));

        let source_churn_path = source_candidate.join("nlwiki/labor_churn.parquet");
        let source_churn = ParquetReader::new(File::open(&source_churn_path)?).finish()?;
        let migrated_churn_path = migrated_candidate.join("nlwiki/labor_churn.parquet");
        let migrated_churn = ParquetReader::new(File::open(&migrated_churn_path)?).finish()?;
        assert_eq!(source_churn.width(), 8);
        assert_eq!(migrated_churn.width(), 9);
        assert!(migrated_churn.column("period_months").is_ok());
        assert!(
            !storage::generation_manifest_path(fixture.data.path(), "nlwiki", "2026-03")?.is_file()
        );

        let (_, before_retry_sha256) = storage::sha256_file(&migrated_ready_path)?;
        #[rustfmt::skip]
        let retry_ready_path = migrate_retained_candidate(fixture.data.path(), fixture.output.path(), &fixture.lifecycle_path, "nlwiki", "2026-03", "retained-v3-migrated")?;
        let (_, after_retry_sha256) = storage::sha256_file(&retry_ready_path)?;
        assert_eq!(retry_ready_path, migrated_ready_path);
        assert_eq!(before_retry_sha256, after_retry_sha256);

        #[rustfmt::skip]
        write_ready_index(fixture.data.path(), fixture.output.path(), "nlwiki", &(source_ready.clone(), source_candidate.clone()))?;
        let partial_run_id = "retained-v3-partial-resume";
        #[rustfmt::skip]
        let partial_candidate = wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", partial_run_id)?;
        fs::create_dir_all(partial_candidate.join("nlwiki"))?;
        CandidateGeneration::new(fixture.output.path(), "nlwiki", "2026-03", partial_run_id)
            .adopt(GState::Building, "test partial retained migration")?;
        let migration_temp = partial_candidate
            .join("nlwiki")
            .join(format!(".labor_churn.{}.migration.tmp", std::process::id()));
        fs::write(&migration_temp, b"stale migration temporary")?;
        #[rustfmt::skip]
        let partial_ready_path = migrate_retained_candidate(fixture.data.path(), fixture.output.path(), &fixture.lifecycle_path, "nlwiki", "2026-03", partial_run_id)?;
        assert!(partial_ready_path.is_file());
        assert!(!migration_temp.exists());

        #[rustfmt::skip]
        let selection = activate_ready_candidates(fixture.data.path(), fixture.output.path(), &fixture.lifecycle_path, "retained-v3-publication")?;
        assert_eq!(selection.entries.len(), 1);
        assert_eq!(
            storage::current_snapshot_version(fixture.data.path(), "nlwiki")?.as_deref(),
            Some("2026-03")
        );
        let resume_error = resume_unpublished_selection(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "retained-v3-publication",
        )
        .expect_err("the fixture's previous patrol proof predates its rewritten ready receipt");
        assert!(format!("{resume_error:#}").contains(
            "prior patrol source report is not tied to the retention-authorized ready candidate"
        ));
        assert_eq!(
            storage::current_snapshot_version(fixture.data.path(), "nlwiki")?.as_deref(),
            Some("2026-03")
        );
        Ok(())
    }

    #[test]
    fn snapshot_activation_without_manifest_or_retention_fails_closed() -> Result<()> {
        let fixture = Fixture::new()?;
        assert!(
            !storage::generation_manifest_path(fixture.data.path(), "nlwiki", "2026-03")?.is_file()
        );
        assert!(
            !crate::retention::receipt_path(fixture.data.path(), "nlwiki", "2026-03")?.is_file()
        );

        let error = set_current_snapshot_for_ready_candidate(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "_candidates/nlwiki/2026-03/missing-candidate",
        )
        .expect_err("snapshot activation without a manifest or retention proof must fail");
        assert!(format!("{error:#}").contains("valid generation manifest"));
        Ok(())
    }

    #[test]
    fn retained_v3_candidate_migration_keeps_current_activity_receipts() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("retained-v3-current-source")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "retained-v3-current-publication",
        )
        .expect("current activity candidate publication should prepare");
        commit_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            "retained-v3-current-publication",
        )
        .expect("current activity candidate publication should commit");

        fixture.rewrite_candidate_lifecycle_to_v3("retained-v3-current-source")?;
        for command in [
            crate::Commands::RetentionAudit {
                lifecycle: fixture.lifecycle_path.clone(),
                wikis: vec!["nlwiki".to_string()],
            },
            crate::Commands::RetentionApply {
                lifecycle: fixture.lifecycle_path.clone(),
                wikis: vec!["nlwiki".to_string()],
            },
        ] {
            crate::run_with_ops(
                crate::Cli {
                    data_dir: fixture.data.path().to_path_buf(),
                    output_dir: fixture.output.path().to_path_buf(),
                    run_id: None,
                    command,
                },
                &crate::RealOps,
            )
            .expect("retention should authorize the current activity receipt source");
        }

        let current_migration_cli = crate::Cli {
            data_dir: fixture.data.path().to_path_buf(),
            output_dir: fixture.output.path().to_path_buf(),
            run_id: Some("retained-v3-current-migrated".to_string()),
            command: crate::Commands::MigrateRetainedCandidate {
                lifecycle: fixture.lifecycle_path.clone(),
                wiki: "nlwiki".to_string(),
                version: "2026-03".to_string(),
            },
        };
        #[rustfmt::skip]
        crate::run_with_ops(current_migration_cli, &crate::RealOps).expect("current retained migration should complete");
        #[rustfmt::skip]
        let migrated_candidate_dir = wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", "retained-v3-current-migrated").expect("current retained migration candidate path should resolve");
        let migrated_ready_path = migrated_candidate_dir.join("ready.json");
        let migrated_candidate = migrated_ready_path
            .parent()
            .context("current retained migration ready receipt should have a candidate")?;
        let migrated_ready: ReadyWikiCandidate = read_json(&migrated_ready_path)?;
        let migration = migrated_ready
            .migrated_from_retained_candidate
            .as_ref()
            .context("current retained migration lineage should be recorded")?;
        assert_eq!(migration.source_run_id, "retained-v3-current-source");
        assert_eq!(migration.migration, RETAINED_LIFECYCLE_MIGRATION_ID);
        validate_ready_candidate(fixture.data.path(), migrated_candidate, &migrated_ready)?;
        Ok(())
    }

    #[test]
    fn inputs_stay_while_a_newer_candidate_is_prepared_or_waits() -> Result<()> {
        let fixture = Fixture::new()?;
        let data = fixture.data.path();
        let output = fixture.output.path();
        let publish = |run_id: &str| -> Result<()> {
            prepare_ready_publication(data, output, &fixture.lifecycle_path, run_id)?;
            commit_ready_publication(data, output, run_id)
        };
        let clean = || {
            let wikis = ["nlwiki".to_string()];
            retain_inputs(data, output, &fixture.lifecycle_path, &wikis, true)
        };
        let manifest = storage::generation_manifest_path(data, "nlwiki", "2026-03")?;
        assert!(!inputs_still_needed(output, "nlwiki")?);
        fixture.ready_candidate("first")?;
        publish("publish-first")?;
        let index = ready_index_path(output, "nlwiki");
        let hidden = index.with_extension("hidden");
        fs::rename(&index, &hidden)?;
        assert!(!inputs_still_needed(output, "nlwiki")?);
        fs::rename(&hidden, &index)?;

        let lock = output.join("_prepare-locks/nlwiki.lock");
        fs::create_dir_all(&lock)?;
        assert!(clean()?.is_empty());
        fs::remove_dir(&lock)?;
        fixture.ready_candidate("second")?;
        assert!(clean()?.is_empty());
        assert!(manifest.is_file());

        publish("publish-second")?;
        assert_eq!(clean()?.len(), 1);
        assert!(!manifest.exists());
        Ok(())
    }

    #[test]
    fn published_redownloadable_inputs_purge_without_breaking_noops() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("retention-candidate")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "retention-publish",
        )
        .expect("retention fixture publication should prepare");
        commit_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            "retention-publish",
        )
        .expect("retention fixture publication should commit");

        let data = fixture.data.path();
        let output = fixture.output.path();
        let index_file = ready_index_path(output, "nlwiki");
        let before: ReadyCandidateIndex = read_json(&index_file)?;
        assert!(!reconcile_retained_index(data, output, "nlwiki")?);
        for command in [
            crate::Commands::RetentionAudit {
                lifecycle: fixture.lifecycle_path.clone(),
                wikis: vec!["nlwiki".to_string()],
            },
            crate::Commands::RetentionApply {
                lifecycle: fixture.lifecycle_path.clone(),
                wikis: vec!["nlwiki".to_string()],
            },
        ] {
            crate::run_with_ops(
                crate::Cli {
                    data_dir: fixture.data.path().to_path_buf(),
                    output_dir: fixture.output.path().to_path_buf(),
                    run_id: None,
                    command,
                },
                &crate::RealOps,
            )
            .expect("retention CLI should accept a published candidate");
        }
        let after: ReadyCandidateIndex = read_json(&index_file)?;
        ready_from_reference(data, output, "nlwiki", &after.newest_valid_ready)?;
        assert!(!reconcile_retained_index(data, output, "nlwiki")?);
        let mut interrupted = before;
        interrupted.newest_valid_ready.patrol_receipt_identity = "prior-compute".to_string();
        interrupted.active_published = Some(interrupted.newest_valid_ready.clone());
        atomic_json(&index_file, &interrupted)?;
        let report = recover_publication_transactions(
            data,
            output,
            &fixture.lifecycle_path,
            &output.join("site"),
            None,
            "resume-retention",
        )
        .expect("publisher startup must finish the index transition");
        assert!(report.repaired);
        let restored: ReadyCandidateIndex = read_json(&index_file)?;
        assert_eq!(restored.newest_valid_ready, after.newest_valid_ready);
        fs::remove_file(&index_file)?;
        let missing = recover_publication_transactions(
            data,
            output,
            &fixture.lifecycle_path,
            &output.join("site"),
            None,
            "missing-index",
        )
        .expect("missing indexes remain visible to strict preflight");
        assert!(!missing.repaired);
        assert!(!index_file.exists());
        atomic_json(&index_file, &restored)?;
        let retention =
            crate::retention::validate_purged_snapshot(fixture.data.path(), "nlwiki", "2026-03")?;
        assert!(retention.removed_bytes > 0);
        assert!(
            !storage::generation_manifest_path(fixture.data.path(), "nlwiki", "2026-03")?.exists()
        );
        assert!(
            !fixture
                .data
                .path()
                .join("patrol/nlwiki/patrol.parquet")
                .exists()
        );
        fs::create_dir_all(
            fixture
                .data
                .path()
                .join("patrol/nlwiki/generations/2026-11/.download.tmp"),
        )
        .expect("concurrent patrol staging fixture should exist");

        let registry = load_lifecycle(&fixture.lifecycle_path)?;
        let proof =
            current_publication_proofs(fixture.data.path(), fixture.output.path(), &registry)?
                .remove("nlwiki")
                .context("fixture publication proof should exist")?;
        let gate: GateReceipt = read_json(&fixture.output.path().join(RECEIPT_FILE))?;

        let old = &gate.wiki_proofs["nlwiki"];
        let hashes = vec![old.artifacts["patrol"].receipt_sha256.as_str()];
        let digest = artifact_family_digest(hashes);
        assert!(old.matches_retained_family(&old.ready_receipt_sha256, "patrol", &digest));
        assert!(!old.matches_retained_family(&old.ready_receipt_sha256, "patrol", "changed"));
        assert!(!old.matches_retained_family("another-ready", "patrol", &digest));
        let current = BTreeMap::from([("nlwiki".to_string(), proof.clone())]);
        assert!(stable_version_value_drift_messages(&current, Some(&gate.wiki_proofs)).is_empty());
        let authorized_ready_sha256 =
            crate::retention::validate_purged_snapshot(fixture.data.path(), "nlwiki", "2026-03")?
                .authorized_ready_sha256;
        let root_candidate_dir = wiki_candidate_dir(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            &proof.candidate_run_id,
        )
        .expect("fixture root candidate path should be valid");
        let (.., root_ready_sha256) = storage::sha256_file(&root_candidate_dir.join("ready.json"))?;
        assert_eq!(root_ready_sha256, authorized_ready_sha256);

        let mut parent_ready: ReadyWikiCandidate =
            read_json(&root_candidate_dir.join("ready.json"))?;
        parent_ready.run_id = "retained-parent".to_string();
        parent_ready.migrated_from_retained_candidate = Some(RetainedCandidateMigration {
            schema_version: 1,
            source_run_id: proof.candidate_run_id.clone(),
            source_ready_sha256: authorized_ready_sha256.clone(),
            migration: RETAINED_LIFECYCLE_MIGRATION_ID.to_string(),
            migrated_families: Vec::new(),
        });
        let parent_candidate_dir = wiki_candidate_dir(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "retained-parent",
        )
        .expect("fixture parent candidate path should be valid");
        fs::create_dir_all(&parent_candidate_dir)?;
        let parent_ready_path = parent_candidate_dir.join("ready.json");
        atomic_json(&parent_ready_path, &parent_ready)?;
        let (.., parent_ready_sha256) = storage::sha256_file(&parent_ready_path)?;

        let mut child_ready = parent_ready;
        child_ready.run_id = "retained-child".to_string();
        child_ready.migrated_from_retained_candidate = Some(RetainedCandidateMigration {
            schema_version: 1,
            source_run_id: "retained-parent".to_string(),
            source_ready_sha256: parent_ready_sha256.clone(),
            migration: RETAINED_LIFECYCLE_MIGRATION_ID.to_string(),
            migrated_families: Vec::new(),
        });
        let child_candidate_dir =
            wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", "retained-child")?;
        fs::create_dir_all(&child_candidate_dir)?;
        let child_ready_path = child_candidate_dir.join("ready.json");
        atomic_json(&child_ready_path, &child_ready)?;
        let child_ready_contents = fs::read(&child_ready_path)?;
        let (.., child_ready_sha256) = storage::sha256_file(&child_ready_path)?;
        let mut migrated_current_proof = proof.clone();
        migrated_current_proof.candidate_run_id = "retained-child".to_string();
        migrated_current_proof.candidate_relative = child_candidate_dir
            .strip_prefix(fixture.output.path())?
            .to_string_lossy()
            .into_owned();
        migrated_current_proof.ready_receipt_sha256 = child_ready_sha256;
        migrated_current_proof.retention_source_ready_sha256 = Some(parent_ready_sha256);

        assert!(
            publication_proof_matches_retained_lineage(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                &migrated_current_proof,
                &authorized_ready_sha256,
            )
            .expect("two-hop retained candidate lineage should match")
        );
        let mut wrong_lineage_snapshot = migrated_current_proof.clone();
        wrong_lineage_snapshot.snapshot = "2026-02".to_string();
        assert!(
            !publication_proof_matches_retained_lineage(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                &wrong_lineage_snapshot,
                &authorized_ready_sha256,
            )
            .expect("snapshot mismatch should be rejected")
        );

        let mut legacy_import_proof = proof.clone();
        legacy_import_proof.candidate_run_id = "legacy-import".to_string();
        legacy_import_proof.candidate_relative = "nlwiki".to_string();
        legacy_import_proof.ready_receipt_sha256 = authorized_ready_sha256.clone();
        assert!(
            publication_proof_matches_retained_lineage(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                &legacy_import_proof,
                &authorized_ready_sha256,
            )
            .expect("authorized legacy import proof should match")
        );

        let mut wrong_candidate_path = migrated_current_proof.clone();
        wrong_candidate_path.candidate_relative =
            "_candidates/nlwiki/2026-03/another-candidate".to_string();
        assert!(
            !publication_proof_matches_retained_lineage(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                &wrong_candidate_path,
                &authorized_ready_sha256,
            )
            .expect("candidate path mismatch should be rejected")
        );
        let mut wrong_retention_source = migrated_current_proof.clone();
        wrong_retention_source.retention_source_ready_sha256 = Some("f".repeat(64));
        assert!(
            !publication_proof_matches_retained_lineage(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                &wrong_retention_source,
                &authorized_ready_sha256,
            )
            .expect("retention source mismatch should be rejected")
        );

        let mut mismatched_ready = child_ready.clone();
        mismatched_ready.run_id = "different-run".to_string();
        atomic_json(&child_ready_path, &mismatched_ready)?;
        assert!(
            !publication_proof_matches_retained_lineage(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                &migrated_current_proof,
                &authorized_ready_sha256,
            )
            .expect("candidate identity mismatch should be rejected")
        );
        fs::write(&child_ready_path, &child_ready_contents)?;

        let mut migrated_gate = gate.clone();
        let migrated_previous_proof = migrated_gate
            .wiki_proofs
            .get_mut("nlwiki")
            .context("fixture prior proof should exist")?;
        *migrated_previous_proof = migrated_current_proof.clone();
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&migrated_gate),
                &migrated_current_proof,
            )
            .is_ok()
        );

        let mut broken_child_ready = child_ready.clone();
        broken_child_ready
            .migrated_from_retained_candidate
            .as_mut()
            .context("fixture child migration should exist")?
            .source_ready_sha256 = "f".repeat(64);
        atomic_json(&child_ready_path, &broken_child_ready)?;
        let (.., broken_child_sha256) = storage::sha256_file(&child_ready_path)?;
        let mut broken_lineage_proof = migrated_current_proof.clone();
        broken_lineage_proof.ready_receipt_sha256 = broken_child_sha256;
        broken_lineage_proof.retention_source_ready_sha256 = Some("f".repeat(64));
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&migrated_gate),
                &broken_lineage_proof,
            )
            .is_err()
        );
        fs::write(&child_ready_path, &child_ready_contents)?;

        let mut missing_previous_lineage_gate = migrated_gate.clone();
        let missing_previous_proof = missing_previous_lineage_gate
            .wiki_proofs
            .get_mut("nlwiki")
            .context("fixture prior proof should exist")?;
        missing_previous_proof.candidate_run_id = "missing-lineage".to_string();
        missing_previous_proof.candidate_relative =
            "_candidates/nlwiki/2026-03/missing-lineage".to_string();
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&missing_previous_lineage_gate),
                &migrated_current_proof,
            )
            .is_err()
        );
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                None,
                &proof,
            )
            .is_err()
        );

        let retention_path =
            crate::retention::receipt_path(fixture.data.path(), "nlwiki", "2026-03")?;
        let retention: crate::retention::RetentionReceipt = read_json(&retention_path)?;
        fs::rename(&retention_path, retention_path.with_extension("missing"))?;
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&gate),
                &proof,
            )
            .is_err()
        );
        fs::rename(retention_path.with_extension("missing"), &retention_path)?;

        let mut invalid_retention = retention.clone();
        invalid_retention.patrol_source = crate::retention::InputRetention::Retain;
        atomic_json(&retention_path, &invalid_retention)?;
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&gate),
                &proof,
            )
            .is_err()
        );
        atomic_json(&retention_path, &retention)?;

        let mut wrong_current_proof = proof.clone();
        wrong_current_proof.ready_receipt_sha256 = "0".repeat(64);
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&gate),
                &wrong_current_proof,
            )
            .is_err()
        );

        let mut wrong_snapshot_gate = gate.clone();
        wrong_snapshot_gate
            .selected_snapshot_versions
            .insert("nlwiki".to_string(), "2026-02".to_string());
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&wrong_snapshot_gate),
                &proof,
            )
            .is_err()
        );

        let mut missing_proof_gate = gate.clone();
        missing_proof_gate.wiki_proofs.remove("nlwiki");
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&missing_proof_gate),
                &proof,
            )
            .is_err()
        );

        let mut wrong_prior_proof_gate = gate.clone();
        wrong_prior_proof_gate
            .wiki_proofs
            .get_mut("nlwiki")
            .context("fixture prior proof should exist")?
            .ready_receipt_sha256 = "0".repeat(64);
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&wrong_prior_proof_gate),
                &proof,
            )
            .is_err()
        );

        let mut missing_patrol_gate = gate.clone();
        missing_patrol_gate.patrol_sources.remove("nlwiki");
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&missing_patrol_gate),
                &proof,
            )
            .is_err()
        );
        let mut empty_patrol_gate = gate.clone();
        empty_patrol_gate
            .patrol_sources
            .get_mut("nlwiki")
            .context("fixture patrol source report should exist")?
            .patrol_events = 0;
        assert!(
            publication_patrol_source_report(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                Some(&empty_patrol_gate),
                &proof,
            )
            .is_err()
        );

        let plan = plan_wiki_preparation(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "retention-noop",
        )
        .expect("retained outputs should make preparation a no-op");
        assert!(matches!(plan, WikiPreparationPlan::NoOp { .. }));
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "retention-noop-publish",
        )
        .expect("unchanged retained outputs should publish as a no-op");
        let selection_file = selection_path(fixture.output.path(), "retention-noop-publish")?;
        let selection: PublicationSelection = read_json(&selection_file)?;
        assert_eq!(selection.state, "no_op");

        atomic_json(
            &fixture.output.path().join(RECEIPT_FILE),
            &missing_patrol_gate,
        )
        .expect("missing patrol report fixture should publish");
        begin_run(
            fixture.output.path(),
            Some("retention-missing-patrol-provenance"),
            &[],
            None,
        )
        .expect("missing-provenance validation run should initialize");
        record_candidate(
            fixture.output.path(),
            Some("retention-missing-patrol-provenance"),
            &fixture.names(),
        )
        .expect("missing-provenance publication candidate should record");
        let missing_provenance_error = validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "retention-missing-patrol-provenance",
        )
        .expect_err("publication validation must reject missing retained patrol provenance");
        assert!(
            format!("{missing_provenance_error:#}")
                .contains("prior publication gate has no patrol source report"),
            "unexpected missing-provenance failure: {missing_provenance_error:#}"
        );
        atomic_json(&fixture.output.path().join(RECEIPT_FILE), &gate)?;

        let mut lifecycle: Value = read_json(&fixture.lifecycle_path)?;
        lifecycle["wikis"]["hiddenwiki"] = json!({
            "publication": "hidden",
            "refresh": "qualification",
            "provenance": "toolforge-qualification"
        });
        atomic_json(&fixture.lifecycle_path, &lifecycle)?;
        fs::rename(&retention_path, retention_path.with_extension("missing"))?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "retention-contract-change-rejected",
        )
        .expect_err("a publication rebuild without retained patrol provenance must fail");
        fs::rename(retention_path.with_extension("missing"), &retention_path)?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "retention-contract-change",
        )
        .expect("a lifecycle-only publication rebuild should reuse purged patrol provenance");
        let changed_selection_path =
            selection_path(fixture.output.path(), "retention-contract-change")
                .expect("changed publication selection path should be valid");
        let changed_selection: PublicationSelection = read_json(&changed_selection_path)
            .expect("changed publication selection should be readable");
        assert_eq!(changed_selection.state, "selected");
        assert!(changed_selection.entries.is_empty());
        let changed_gate: GateReceipt = read_json(&fixture.output.path().join(RECEIPT_FILE))?;
        assert_eq!(changed_gate.run_id, "retention-contract-change");
        assert_eq!(changed_gate.patrol_sources["nlwiki"].patrol_events, 1);
        commit_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            "retention-contract-change",
        )
        .expect("changed publication should commit");

        let candidate = wiki_candidate_dir(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "retention-candidate",
        )
        .expect("candidate path should remain valid");
        let missing_profile = crate::compute::candidate_receipts_current_without_inputs(
            "nlwiki", "2026-03", &candidate, None,
        )
        .expect("a missing profile should be a clean cache miss");
        assert!(!missing_profile);
        fs::write(candidate.join("_stages/compute/monthly/nlwiki.json"), b"{}")?;
        let ready: ReadyWikiCandidate = read_json(&candidate.join("ready.json"))?;
        let damaged_receipt = crate::compute::candidate_receipts_current_without_inputs(
            "nlwiki",
            "2026-03",
            &candidate,
            ready.workload_profile.as_ref(),
        )
        .expect("a damaged family receipt should be a clean cache miss");
        assert!(!damaged_receipt);
        Ok(())
    }

    #[test]
    fn fleet_discovery_requires_current_core_family_receipts() -> Result<()> {
        let fixture = Fixture::new()?;
        let ready_path = fixture.ready_candidate("fleet-discovery-current")?;
        let candidate_dir = ready_path
            .parent()
            .context("ready candidate should have a parent directory")?
            .to_path_buf();
        let ready: ReadyWikiCandidate = read_json(&ready_path)?;
        write_ready_index(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            &(ready, candidate_dir.clone()),
        )?;

        assert!(ready_index_has_current_core_receipts(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
        )?);
        assert!(!ready_index_has_current_core_receipts(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-04",
        )?);

        let queue_dir = fixture.output.path().join("_fleet-discovery");
        let report = crate::orchestration::handle_fleet_discovery(
            crate::orchestration::RunContext {
                paths: crate::orchestration::AppPaths {
                    data: fixture.data.path(),
                    output: fixture.output.path(),
                },
                run_id: Some("fleet-discovery-current-receipts"),
                now: chrono::Utc::now(),
            },
            &crate::RealOps,
            crate::orchestration::FleetDiscoveryRequest {
                lifecycle: &fixture.lifecycle_path,
                queue_dir: &queue_dir,
                snapshot: Some("2026-03"),
            },
        )?;
        assert_eq!(report.unchanged, 1);
        assert!(!queue_dir.join("pending/nlwiki.json").exists());

        crate::compute::downgrade_lifecycle_candidate_to_v3_for_test(
            "nlwiki",
            "2026-03",
            fixture.data.path(),
            &candidate_dir,
        )?;

        assert!(!ready_index_has_current_core_receipts(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
        )?);
        Ok(())
    }

    #[test]
    fn fleet_discovery_receipt_probe_reports_ready_index_read_errors() -> Result<()> {
        let fixture = Fixture::new()?;
        fs::write(
            fixture.output.path().join("_ready-index"),
            b"not-a-directory",
        )?;

        let error = ready_index_has_current_core_receipts(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
        )
        .expect_err("a non-directory ready-index path should fail closed");

        assert!(format!("{error:#}").contains("failed to read"));
        Ok(())
    }

    #[test]
    fn fleet_discovery_receipt_probe_fails_closed_on_corrupt_generation_state() -> Result<()> {
        let fixture = Fixture::new()?;
        let ready_path = fixture.ready_candidate("fleet-discovery-corrupt-state")?;
        let candidate_dir = ready_path
            .parent()
            .context("ready candidate should have a parent directory")?
            .to_path_buf();
        let ready: ReadyWikiCandidate = read_json(&ready_path)?;
        write_ready_index(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            &(ready.clone(), candidate_dir),
        )?;
        let state_path = crate::generation_lifecycle::state_path(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            &ready.run_id,
        )?;
        fs::write(state_path, b"not-json")?;

        assert!(!ready_index_has_current_core_receipts(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
        )?);
        Ok(())
    }

    #[test]
    fn fleet_discovery_receipt_probe_skips_retired_candidates() -> Result<()> {
        let fixture = Fixture::new()?;
        let ready_path = fixture.ready_candidate("fleet-discovery-retired")?;
        let candidate_dir = ready_path
            .parent()
            .context("ready candidate should have a parent directory")?
            .to_path_buf();
        let ready: ReadyWikiCandidate = read_json(&ready_path)?;
        write_ready_index(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            &(ready.clone(), candidate_dir),
        )?;
        crate::generation_lifecycle::retire_ready(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            &ready.run_id,
            "discovery regression test",
        )?;

        assert!(!ready_index_has_current_core_receipts(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
        )?);
        Ok(())
    }

    #[test]
    fn absent_generation_without_retention_is_not_a_ready_candidate() -> Result<()> {
        let fixture = Fixture::new()?;
        let ready_path = fixture.ready_candidate("unretained")?;
        let ready: ReadyWikiCandidate = read_json(&ready_path)?;
        let manifest = storage::generation_manifest_path(fixture.data.path(), "nlwiki", "2026-03")?;
        fs::remove_file(manifest)?;
        let candidate =
            wiki_candidate_dir(fixture.output.path(), "nlwiki", "2026-03", "unretained")?;
        let error = validate_ready_candidate_metadata(fixture.data.path(), &candidate, &ready)
            .expect_err("missing input needs explicit retention authorization");
        assert!(error.to_string().contains("retention authorization"));
        Ok(())
    }

    #[test]
    fn candidate_discovery_and_retirement_ignore_only_well_identified_entries() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("candidate-1")?;
        let mut lifecycle: Value = read_json(&fixture.lifecycle_path)?;
        lifecycle["wikis"]["pausedwiki"] = json!({
            "publication": "published",
            "refresh": "paused",
            "imported_cutoff": "2026-03"
        });
        lifecycle["wikis"]["hiddenwiki"] = json!({
            "publication": "hidden",
            "refresh": "manual"
        });
        lifecycle["wikis"]["manualwiki"] = json!({
            "publication": "published",
            "refresh": "manual"
        });
        lifecycle["wikis"]["missingrootwiki"] = json!({
            "publication": "published",
            "refresh": "manual"
        });
        atomic_json(&fixture.lifecycle_path, &lifecycle)?;

        let index_path = ready_index_path(fixture.output.path(), "nlwiki");
        let index: ReadyCandidateIndex = read_json(&index_path)?;
        assert_eq!(index.newest_valid_ready.run_id, "candidate-1");
        assert!(index.active_published.is_none());
        fs::write(&index_path, b"{truncated")?;

        let wiki_root = fixture.output.path().join("_candidates/nlwiki");
        fs::write(wiki_root.join("not-a-snapshot-directory"), b"ignored")?;
        let empty_snapshot = wiki_root.join("2026-02");
        fs::create_dir_all(empty_snapshot.join("run-without-ready"))?;
        fs::write(empty_snapshot.join("not-a-run-directory"), b"ignored")?;
        fs::create_dir_all(
            fixture
                .output
                .path()
                .join("_candidates/manualwiki/2026-02/run-without-ready"),
        )
        .expect("manual candidate root fixture should be writable");
        assert_eq!(
            latest_ready_candidates(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
            )
            .expect("ready discovery should succeed")
            .len(),
            1
        );
        let repaired_index: ReadyCandidateIndex = read_json(&index_path)?;
        assert_eq!(repaired_index.newest_valid_ready.run_id, "candidate-1");
        assert!(active_candidate_target(fixture.output.path(), &"x".repeat(10_000)).is_err());
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "missingwiki")?,
            None
        );
        let invalid_active = fixture.output.path().join("invalid-active");
        std::os::unix::fs::symlink("outside", &invalid_active)?;
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "invalid-active")?,
            None
        );
        fs::remove_file(&invalid_active)?;
        std::os::unix::fs::symlink(
            "_candidates/nlwiki/2026-03/../candidate-1/nlwiki",
            &invalid_active,
        )
        .expect("traversal symlink fixture should be writable");
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "invalid-active")?,
            None
        );
        fs::remove_file(&invalid_active)?;
        std::os::unix::fs::symlink(Path::new("/"), &invalid_active)?;
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "invalid-active")?,
            None
        );
        fs::remove_file(&invalid_active)?;
        std::os::unix::fs::symlink("/outside/invalid-active", &invalid_active)?;
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "invalid-active")?,
            None
        );
        fs::remove_file(&invalid_active)?;
        let absolute_candidate = fixture
            .output
            .path()
            .join("_candidates/nlwiki/2026-03/candidate-1/nlwiki");
        std::os::unix::fs::symlink(&absolute_candidate, &invalid_active)?;
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "invalid-active")?,
            None
        );
        fs::remove_file(&invalid_active)?;
        assert!(selection_path(fixture.output.path(), "unsafe/run").is_err());

        let active = fixture.output.path().join("nlwiki");
        move_active_to_backup(fixture.output.path(), &active, None)?;
        restore_backup(fixture.output.path(), &active, None)?;
        restore_backup(
            fixture.output.path(),
            &active,
            Some("_publication_transactions/missing-backup"),
        )
        .expect("missing backup should be a safe no-op");
        remove_committed_backup(fixture.output.path(), None)?;
        let regular_backup = fixture.output.path().join("regular-backup");
        fs::write(&regular_backup, b"not pipeline owned")?;
        remove_committed_backup(fixture.output.path(), Some("regular-backup"))?;
        assert!(regular_backup.is_file());
        rollback_selection_files(
            fixture.data.path(),
            fixture.output.path(),
            &PublicationSelection {
                schema_version: 1,
                run_id: "direct-rollback".to_string(),
                state: "selected".to_string(),
                entries: vec![SelectionEntry {
                    wiki: "nlwiki".to_string(),
                    snapshot: "2026-03".to_string(),
                    candidate_relative: "_candidates/nlwiki/2026-03/not-active".to_string(),
                    previous_candidate_relative: None,
                    previous_snapshot: Some("2026-03".to_string()),
                    backup_relative: None,
                    workload_profile: None,
                }],
            },
        )
        .expect("rollback without a backup should be a safe no-op");

        let pointer = storage::snapshot_pointer_path(fixture.data.path(), "nlwiki");
        let pointer_temp = pointer
            .parent()
            .expect("snapshot pointer always has a parent")
            .join(format!(".current-snapshot.json.{}.tmp", std::process::id()));
        fs::create_dir(&pointer_temp).expect("pointer failure fixture should be writable");
        let failed_restore = PublicationSelection {
            schema_version: 1,
            run_id: "failed-restore".to_string(),
            state: "selected".to_string(),
            entries: vec![SelectionEntry {
                wiki: "nlwiki".to_string(),
                snapshot: "2026-03".to_string(),
                candidate_relative: "_candidates/nlwiki/2026-03/not-active".to_string(),
                previous_candidate_relative: None,
                previous_snapshot: Some("2026-02".to_string()),
                backup_relative: None,
                workload_profile: None,
            }],
        };
        assert!(
            rollback_selection_files(fixture.data.path(), fixture.output.path(), &failed_restore,)
                .is_err()
        );
        fs::remove_dir(pointer_temp).expect("pointer failure fixture should clean up");

        let missing = SelectionEntry {
            wiki: "missingwiki".to_string(),
            snapshot: "2026-03".to_string(),
            candidate_relative: "_candidates/missingwiki/2026-03/run".to_string(),
            previous_candidate_relative: None,
            previous_snapshot: None,
            backup_relative: None,
            workload_profile: None,
        };
        assert_eq!(
            retire_superseded_candidates(fixture.output.path(), &missing, "publication")?,
            0
        );
        let retire_root = fixture.output.path().join("_candidates/retirewiki");
        fs::create_dir_all(retire_root.join("2026-01/empty"))?;
        fs::create_dir_all(retire_root.join("invalid/unsafe$run"))?;
        fs::write(retire_root.join("invalid/unsafe$run/ready.json"), b"ready")?;
        fs::write(retire_root.join("not-a-directory"), b"ignored")?;
        fs::write(
            retire_root.join("2026-01/empty/not-a-candidate"),
            b"ignored",
        )
        .expect("non-candidate retirement fixture should be writable");
        fs::write(retire_root.join("2026-01/empty/ready.json"), b"ready")?;
        let retained = retire_root.join("2026-02/keep");
        fs::create_dir_all(&retained)?;
        let retirement = SelectionEntry {
            wiki: "retirewiki".to_string(),
            snapshot: "2026-02".to_string(),
            candidate_relative: "_candidates/retirewiki/2026-02/keep".to_string(),
            previous_candidate_relative: None,
            previous_snapshot: None,
            backup_relative: None,
            workload_profile: None,
        };
        assert_eq!(
            retire_superseded_candidates(fixture.output.path(), &retirement, "publication")?,
            1
        );
        let superseded = retire_root.join("2026-01/superseded");
        fs::create_dir_all(&superseded)?;
        fs::write(superseded.join("ready.json"), b"ready")?;
        crate::generation_lifecycle::adopt(
            fixture.output.path(),
            "retirewiki",
            "2026-01",
            "superseded",
            GState::Superseded,
            "superseded fixture",
        )
        .expect("superseded lifecycle fixture should be adopted");
        assert_eq!(
            retire_superseded_candidates(fixture.output.path(), &retirement, "publication")?,
            1
        );
        Ok(())
    }

    #[test]
    fn candidate_marking_supports_metric_specific_coverage() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("candidate-subset")?;
        let mut lifecycle: Value = read_json(&fixture.lifecycle_path)?;
        lifecycle["publication_contract"]["datasets"]["business_funnel"] =
            json!({"wikis": ["otherwiki"], "minimum_rows_per_wiki": 1});
        lifecycle["wikis"]["otherwiki"] = json!({
            "publication": "published",
            "refresh": "paused",
            "imported_cutoff": "2026-03"
        });
        atomic_json(&fixture.lifecycle_path, &lifecycle)?;

        let ready_path = mark_wiki_candidate_ready(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            "candidate-subset",
        )
        .expect("metric-specific ready candidate should validate");
        let ready: ReadyWikiCandidate = read_json(&ready_path)?;
        assert!(
            !ready
                .artifacts
                .iter()
                .any(|artifact| { artifact.path.ends_with("business_funnel.parquet") })
        );
        let candidate_dir = ready_path
            .parent()
            .context("ready receipt should have a candidate directory")?;
        let coverage_path = candidate_dir
            .join("nlwiki")
            .join(crate::compute::EDITOR_IDENTITY_REPORT);
        let mut coverage: crate::compute::EditorIdentityCoverageReport = read_json(&coverage_path)?;
        coverage.snapshot = Some("2026-02".to_string());
        atomic_json(&coverage_path, &coverage)?;
        assert!(
            mark_wiki_candidate_ready(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                "nlwiki",
                "2026-03",
                "candidate-subset",
            )
            .is_err()
        );
        coverage.snapshot = Some("2026-03".to_string());
        atomic_json(&coverage_path, &coverage)?;
        crate::generation_lifecycle::transition(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "candidate-subset",
            GState::Published,
            "published fixture",
            Some("publication"),
        )
        .expect("published lifecycle fixture should transition");
        assert!(
            mark_wiki_candidate_ready(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                "nlwiki",
                "2026-03",
                "candidate-subset",
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn candidate_and_qualification_marking_reject_invalid_editor_evidence() -> Result<()> {
        let spec = METRICS
            .iter()
            .find(|spec| spec.name == "gdp_user_type_share")
            .context("GDP user-type-share metric contract")?;

        let candidate_fixture = Fixture::new()?;
        let ready_path = candidate_fixture.ready_candidate("candidate-invalid-editor")?;
        let candidate_metric = ready_path
            .parent()
            .context("ready candidate should have a directory")?
            .join("nlwiki/gdp_user_type_share.parquet");
        write_metric_with_editor_count(&candidate_metric, spec, 0)?;
        fs::remove_file(artifact_receipt::sidecar_path(&candidate_metric)?)?;
        let candidate_error = mark_wiki_candidate_ready(
            candidate_fixture.data.path(),
            candidate_fixture.output.path(),
            &candidate_fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            "candidate-invalid-editor",
        )
        .expect_err("candidate with edits but no editor identity must fail closed");
        assert!(format!("{candidate_error:#}").contains("no editor identities"));

        let qualification_fixture = Fixture::new()?;
        prepare_hidden_qualification_fixture(
            &qualification_fixture,
            "qualification-invalid-editor",
        );
        let qualification_metric = wiki_qualification_dir(
            qualification_fixture.output.path(),
            "nlwiki",
            "2026-03",
            "qualification-invalid-editor",
        )
        .expect("qualification path should resolve")
        .join("nlwiki/gdp_user_type_share.parquet");
        write_metric_with_editor_count(&qualification_metric, spec, 0)?;
        let qualification_sidecar = artifact_receipt::sidecar_path(&qualification_metric)?;
        assert!(qualification_sidecar.is_file());
        fs::remove_file(qualification_sidecar)
            .expect("qualification artifact receipt should be removable");
        let qualification_error = mark_wiki_qualification_ready(
            qualification_fixture.data.path(),
            qualification_fixture.output.path(),
            &qualification_fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-invalid-editor",
        )
        .expect_err("qualification with edits but no editor identity must fail closed");
        assert!(
            format!("{qualification_error:#}").contains("no editor identities"),
            "unexpected qualification error: {qualification_error:#}"
        );
        Ok(())
    }

    fn prepare_hidden_qualification_fixture(fixture: &Fixture, run_id: &str) {
        let mut lifecycle: Value =
            read_json(&fixture.lifecycle_path).expect("fixture lifecycle should load");
        lifecycle["wikis"]["nlwiki"] = json!({
            "publication": "hidden",
            "refresh": "qualification"
        });
        atomic_json(&fixture.lifecycle_path, &lifecycle)
            .expect("hidden qualification lifecycle should persist");
        ensure_qualification_wiki(&fixture.lifecycle_path, "nlwiki")
            .expect("hidden qualification lifecycle should validate");

        let analytical =
            storage::snapshot_analytical_wiki_dir(fixture.data.path(), "nlwiki", "2026-03")
                .expect("analytical generation path should resolve");
        write_single_i64(&analytical.join("template.parquet"))
            .expect("analytical fixture should write");
        storage::write_test_generation_manifest_from_files(
            fixture.data.path(),
            "nlwiki",
            "2026-03",
        )
        .expect("generation manifest should write");
        let (plan, _) = crate::snapshot_plan::SnapshotPlan::load_or_resolve(
            fixture.data.path(),
            "nlwiki",
            "2026-03",
        )
        .expect("snapshot plan should resolve");
        crate::workload_profile::load_or_select(
            fixture.data.path(),
            &plan,
            &vec![Some(1); plan.sources.len()],
        )
        .expect("qualification workload profile should persist");
        let qualification =
            wiki_qualification_dir(fixture.output.path(), "nlwiki", "2026-03", run_id)
                .expect("qualification path should resolve");
        let qualification_wiki = qualification.join("nlwiki");
        fs::create_dir_all(&qualification_wiki)
            .expect("qualification output directory should exist");
        for spec in &METRICS {
            fs::copy(
                fixture
                    .output
                    .path()
                    .join("nlwiki")
                    .join(format!("{}.parquet", spec.name)),
                qualification_wiki.join(format!("{}.parquet", spec.name)),
            )
            .expect("qualification metric should copy");
        }
        crate::compute::record_candidate_fingerprint_for_test(
            "nlwiki",
            "2026-03",
            fixture.data.path(),
            &qualification,
        )
        .expect("qualification identity coverage should record");
        crate::patrol::record_candidate_fingerprint_for_test(
            "nlwiki",
            "2026-03",
            fixture.data.path(),
            &qualification,
        )
        .expect("qualification patrol receipt should record");
    }

    #[test]
    fn paused_published_wiki_can_qualify_without_hiding_its_imported_baseline() {
        let fixture = Fixture::new().expect("qualification fixture should build");
        let mut lifecycle: Value =
            read_json(&fixture.lifecycle_path).expect("fixture lifecycle should load");
        lifecycle["wikis"]["nlwiki"] = json!({
            "publication": "published",
            "refresh": "paused",
            "provenance": "local-import",
            "imported_cutoff": "2026-03"
        });
        atomic_json(&fixture.lifecycle_path, &lifecycle)
            .expect("paused published lifecycle should persist");

        ensure_qualification_wiki(&fixture.lifecycle_path, "nlwiki")
            .expect("paused published wiki should be eligible for isolated qualification");

        lifecycle["wikis"]["nlwiki"]["refresh"] = json!("scheduled");
        atomic_json(&fixture.lifecycle_path, &lifecycle)
            .expect("scheduled lifecycle should persist");
        assert!(ensure_qualification_wiki(&fixture.lifecycle_path, "nlwiki").is_err());
    }

    fn block_generation_state_write(fixture: &Fixture, run_id: &str) -> PathBuf {
        let state_path = crate::generation_lifecycle::state_path(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            run_id,
        )
        .expect("generation state path should resolve");
        let blocker = state_path
            .parent()
            .expect("generation state should have a parent")
            .join(format!(
                ".{}.{pid}.tmp",
                state_path
                    .file_name()
                    .expect("generation state should have a filename")
                    .to_string_lossy(),
                pid = std::process::id()
            ));
        fs::create_dir_all(&blocker).expect("state write blocker should be created");
        blocker
    }

    #[test]
    fn hidden_qualification_receipt_is_structurally_ineligible_for_publication() {
        let fixture = Fixture::new().expect("qualification fixture should build");
        prepare_hidden_qualification_fixture(&fixture, "qualification-1");

        let receipt_path = mark_wiki_qualification_ready(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-1",
        )
        .expect("qualification should become ready");
        let receipt: QualificationReceipt =
            read_json(&receipt_path).expect("qualification receipt should load");
        assert!(!receipt.publication_eligible);
        assert_eq!(receipt.artifacts.len(), METRICS.len());
        let qualification_dir = receipt_path
            .parent()
            .expect("qualification receipt should have a directory");
        let coverage_path = qualification_dir
            .join("nlwiki")
            .join(crate::compute::EDITOR_IDENTITY_REPORT);
        let mut coverage: crate::compute::EditorIdentityCoverageReport =
            read_json(&coverage_path).expect("qualification coverage should load");
        coverage.snapshot = Some("2026-02".to_string());
        atomic_json(&coverage_path, &coverage)
            .expect("mismatched qualification coverage should persist");
        assert!(
            mark_wiki_qualification_ready(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                "nlwiki",
                "2026-03",
                "qualification-1",
            )
            .is_err()
        );
        coverage.snapshot = Some("2026-03".to_string());
        atomic_json(&coverage_path, &coverage).expect("qualification coverage should restore");
        assert_eq!(
            mark_wiki_qualification_ready(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                "nlwiki",
                "2026-03",
                "qualification-1",
            )
            .expect("ready qualification retry should be idempotent"),
            receipt_path
        );
        assert!(!fixture.output.path().join("_candidates/nlwiki").exists());
        assert!(
            latest_ready_candidates(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
            )
            .expect("publisher candidate scan should succeed")
            .is_empty()
        );
    }

    #[test]
    fn qualification_promotion_and_candidate_retirement_are_transactional() {
        let fixture = Fixture::new().expect("promotion fixture should initialize");
        prepare_hidden_qualification_fixture(&fixture, "qualification-source");
        let qualification_path = mark_wiki_qualification_ready(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-source",
        )
        .expect("qualification receipt should become ready");

        let ready_path = promote_wiki_qualification(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-source",
            "promotion-1",
        )
        .expect("qualification should promote");
        let ready: ReadyWikiCandidate =
            read_json(&ready_path).expect("promoted candidate should parse");
        assert_eq!(
            ready.promoted_from_qualification,
            Some(QualificationPromotion {
                snapshot: "2026-03".to_string(),
                run_id: "qualification-source".to_string(),
                receipt_sha256: storage::sha256_file(&qualification_path)
                    .expect("qualification should hash")
                    .1,
                source_generation_manifest_sha256: Some(
                    storage::sha256_file(
                        &storage::generation_manifest_path(
                            fixture.data.path(),
                            "nlwiki",
                            "2026-03",
                        )
                        .expect("generation manifest path should resolve"),
                    )
                    .expect("generation manifest should hash")
                    .1,
                ),
            })
        );
        assert_eq!(
            promote_wiki_qualification(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                "nlwiki",
                "2026-03",
                "qualification-source",
                "promotion-1",
            )
            .expect("promotion should be idempotent"),
            ready_path
        );
        assert!(
            qualification_path.is_file(),
            "promotion must preserve qualification evidence"
        );

        let second_ready = promote_wiki_qualification(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-source",
            "promotion-2",
        )
        .expect("a qualification may seed a second immutable candidate");
        retire_wiki_candidate(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "promotion-2",
            "Alice",
        )
        .expect("newer unpublished candidate should retire");
        assert!(!second_ready.exists());
        let repaired_index: ReadyCandidateIndex =
            read_json(&ready_index_path(fixture.output.path(), "nlwiki"))
                .expect("retirement should reindex the remaining ready candidate");
        assert_eq!(repaired_index.newest_valid_ready.run_id, "promotion-1");

        let retired_path = retire_wiki_candidate(
            fixture.data.path(),
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "promotion-1",
            "Alice",
        )
        .expect("unpublished candidate should retire");
        assert!(retired_path.is_file());
        assert!(!ready_path.exists());
        assert_eq!(
            retire_wiki_candidate(
                fixture.data.path(),
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "promotion-1",
                "Alice",
            )
            .expect("retirement should be idempotent"),
            retired_path
        );
        assert_eq!(
            crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "promotion-1",
            )
            .expect("generation state should load")
            .expect("promoted generation state should exist")
            .state,
            GState::Retired
        );
        assert!(!ready_index_path(fixture.output.path(), "nlwiki").is_file());
    }

    #[test]
    fn isolated_qualification_promotion_reads_capacity_root_and_preserves_evidence() -> Result<()> {
        let fixture = Fixture::new().expect("promotion fixture should initialize");
        let qualification_run_id = "qualification-isolated";
        prepare_hidden_qualification_fixture(&fixture, qualification_run_id);
        let qualification_path = mark_wiki_qualification_ready(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            qualification_run_id,
        )
        .expect("qualification receipt should become ready");

        let qualification_root = TestDir::new().expect("isolated root should initialize");
        let run_root = qualification_root
            .path()
            .join("nlwiki")
            .join(qualification_run_id);
        let isolated_data = run_root.join("data");
        fs::create_dir_all(&isolated_data).expect("isolated data root should initialize");
        let mut data_files = Vec::new();
        collect_promotion_files(fixture.data.path(), fixture.data.path(), &mut data_files)
            .expect("fixture data files should be enumerated");
        copy_candidate_files(fixture.data.path(), &isolated_data, &data_files)
            .expect("fixture data should copy to the isolated run");

        let isolated_output = run_root.join("output");
        fs::create_dir_all(&isolated_output).expect("isolated output root should initialize");
        let isolated_qualification_dir =
            wiki_qualification_dir(&isolated_output, "nlwiki", "2026-03", qualification_run_id)
                .expect("isolated qualification path should resolve");
        let source_qualification_dir = qualification_path
            .parent()
            .expect("source qualification receipt should have a parent");
        let mut qualification_files = Vec::new();
        collect_promotion_files(
            source_qualification_dir,
            source_qualification_dir,
            &mut qualification_files,
        )
        .expect("isolated qualification files should be enumerated");
        copy_candidate_files(
            source_qualification_dir,
            &isolated_qualification_dir,
            &qualification_files,
        )
        .expect("qualification artifacts should copy into the isolated root");
        let production_profile_path =
            crate::workload_profile::profile_path(fixture.data.path(), "nlwiki", "2026-03")?;
        assert!(production_profile_path.is_file());
        fs::remove_file(&production_profile_path)
            .expect("production workload profile should be absent before isolated promotion");
        fs::copy(
            &qualification_path,
            isolated_qualification_dir.join("qualification.json"),
        )
        .expect("qualification receipt should copy into the isolated root");
        fs::remove_dir_all(source_qualification_dir)
            .expect("production qualification copy should be removed for the test");

        let isolated_receipt = isolated_qualification_dir.join("qualification.json");
        let expected_sha256 = storage::sha256_file(&isolated_receipt)
            .expect("isolated qualification should hash")
            .1;
        let missing_root = TestDir::new().expect("missing isolated root should initialize");
        let missing_root_error =
            promote_wiki_qualification_with_expected_receipt(QualificationPromotionRequest {
                data_dir: fixture.data.path(),
                output_dir: fixture.output.path(),
                qualification_root: Some(missing_root.path()),
                lifecycle_path: &fixture.lifecycle_path,
                wiki: "nlwiki",
                snapshot: "2026-03",
                qualification_run_id,
                promotion_run_id: "missing-isolated-root",
                expected_receipt_sha256: Some(&expected_sha256),
            })
            .expect_err("missing isolated evidence should fail closed");
        assert!(
            format!("{missing_root_error:#}").contains("isolated qualification directory"),
            "unexpected missing-root error: {missing_root_error:#}"
        );
        let not_directory_root = qualification_root.path().join("not-a-directory");
        fs::write(&not_directory_root, b"not a directory")
            .expect("non-directory root fixture should write");
        let not_directory_error =
            promote_wiki_qualification_with_expected_receipt(QualificationPromotionRequest {
                data_dir: fixture.data.path(),
                output_dir: fixture.output.path(),
                qualification_root: Some(&not_directory_root),
                lifecycle_path: &fixture.lifecycle_path,
                wiki: "nlwiki",
                snapshot: "2026-03",
                qualification_run_id,
                promotion_run_id: "non-directory-isolated-root",
                expected_receipt_sha256: Some(&expected_sha256),
            })
            .expect_err("non-directory isolated root should fail closed");
        assert!(
            format!("{not_directory_error:#}").contains("is not a regular directory"),
            "unexpected non-directory-root error: {not_directory_error:#}"
        );

        let wrong_receipt_hash = "f".repeat(64);
        assert!(
            promote_wiki_qualification_with_expected_receipt(QualificationPromotionRequest {
                data_dir: fixture.data.path(),
                output_dir: fixture.output.path(),
                qualification_root: Some(qualification_root.path()),
                lifecycle_path: &fixture.lifecycle_path,
                wiki: "nlwiki",
                snapshot: "2026-03",
                qualification_run_id,
                promotion_run_id: "isolated-promotion-1",
                expected_receipt_sha256: Some(&wrong_receipt_hash),
            },)
            .is_err()
        );
        let isolated_generation =
            storage::ensure_generation_manifest(&isolated_data, "nlwiki", "2026-03")
                .expect("isolated generation should validate");
        for fragment in &isolated_generation.fragments {
            fs::remove_file(fixture.data.path().join(&fragment.path))
                .expect("test should remove production generation fragments");
        }
        assert!(
            isolated_generation.compaction_manifest_path.is_none(),
            "this fixture exercises a direct generation; compacted generation copying is covered separately"
        );
        fs::remove_file(
            crate::snapshot_plan::plan_path(fixture.data.path(), "nlwiki", "2026-03")
                .expect("production source plan path should resolve"),
        )
        .expect("test should remove the production source plan");
        fs::remove_file(
            storage::generation_manifest_path(fixture.data.path(), "nlwiki", "2026-03")
                .expect("production generation manifest path should resolve"),
        )
        .expect("test should remove the production generation manifest");
        let production_ingest_receipt = crate::fingerprint::data_stage_receipt_path(
            fixture.data.path(),
            "nlwiki",
            "2026-03",
            "ingest",
        );
        let _ = fs::remove_file(production_ingest_receipt);
        let ready_path =
            promote_wiki_qualification_with_expected_receipt(QualificationPromotionRequest {
                data_dir: fixture.data.path(),
                output_dir: fixture.output.path(),
                qualification_root: Some(qualification_root.path()),
                lifecycle_path: &fixture.lifecycle_path,
                wiki: "nlwiki",
                snapshot: "2026-03",
                qualification_run_id,
                promotion_run_id: "isolated-promotion-1",
                expected_receipt_sha256: Some(&expected_sha256),
            })
            .expect("isolated qualification should promote into production output");
        let ready: ReadyWikiCandidate = read_json(&ready_path).expect("ready receipt should parse");
        assert_eq!(
            crate::workload_profile::load(fixture.data.path(), "nlwiki", "2026-03")?,
            ready.workload_profile,
            "qualification promotion must persist the exact profile used by its page-week receipt"
        );
        assert_eq!(
            ready
                .promoted_from_qualification
                .as_ref()
                .expect("promotion identity should be recorded")
                .receipt_sha256,
            expected_sha256
        );
        let candidate_dir = ready_path
            .parent()
            .expect("promoted candidate should have a directory");
        assert!(
            candidate_dir.join(QUALIFICATION_SOURCE_RECEIPT).is_file(),
            "promotion should retain its qualification receipt"
        );
        assert!(
            candidate_dir
                .join(QUALIFICATION_SOURCE_GENERATION_MANIFEST)
                .is_file(),
            "promotion should retain its validated generation manifest"
        );
        validate_ready_candidate_metadata(fixture.data.path(), candidate_dir, &ready)
            .expect("materialized production generation should validate");
        let production_manifest =
            storage::generation_manifest_path(fixture.data.path(), "nlwiki", "2026-03")
                .expect("production generation manifest path should resolve");
        let hidden_production_manifest = production_manifest.with_extension("temporarily-hidden");
        fs::rename(&production_manifest, &hidden_production_manifest)
            .expect("test should temporarily hide production generation manifest");
        validate_ready_candidate_metadata(fixture.data.path(), candidate_dir, &ready)
            .expect("embedded qualification provenance should validate independently");
        fs::rename(&hidden_production_manifest, &production_manifest)
            .expect("test should restore production generation manifest");
        storage::publish_current_snapshot(fixture.data.path(), "nlwiki", "2026-03")
            .expect("materialized generation should activate its snapshot pointer");
        assert_eq!(
            storage::current_snapshot_version(fixture.data.path(), "nlwiki")
                .expect("current snapshot pointer should parse")
                .as_deref(),
            Some("2026-03")
        );
        let ready_index: ReadyCandidateIndex =
            read_json(&ready_index_path(fixture.output.path(), "nlwiki"))
                .expect("isolated promotion should create a ready index");
        assert_eq!(
            ready_index.newest_valid_ready.run_id,
            "isolated-promotion-1"
        );
        assert!(
            isolated_receipt.is_file(),
            "promotion must preserve isolated evidence"
        );
        assert!(
            !qualification_path.exists(),
            "promotion must not recreate qualification data under production output"
        );
        assert_eq!(
            ready_path,
            wiki_candidate_dir(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "isolated-promotion-1",
            )
            .expect("promotion candidate path should resolve")
            .join("ready.json")
        );
        Ok(())
    }

    #[test]
    fn qualification_promotion_survives_release_metadata_changes() {
        let fixture = Fixture::new().expect("promotion fixture should initialize");
        let qualification_run_id = "qualification-prior-release";
        prepare_hidden_qualification_fixture(&fixture, qualification_run_id);
        let qualification_path = mark_wiki_qualification_ready(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            qualification_run_id,
        )
        .expect("qualification should become ready");
        let qualification_dir = qualification_path
            .parent()
            .expect("qualification receipt should have a parent");
        let stage_receipt_path = qualification_dir
            .join("_stages")
            .join("compute")
            .join("monthly")
            .join("nlwiki.json");
        let mut stage_receipt: Value =
            read_json(&stage_receipt_path).expect("stage receipt should parse");
        stage_receipt["computation_version"] = json!("prior-release");
        atomic_json(&stage_receipt_path, &stage_receipt)
            .expect("prior release metadata should persist");

        let (_, qualification_receipt_sha256) =
            storage::sha256_file(&qualification_path).expect("qualification receipt should hash");
        let ready_path =
            promote_wiki_qualification_with_expected_receipt(QualificationPromotionRequest {
                data_dir: fixture.data.path(),
                output_dir: fixture.output.path(),
                qualification_root: None,
                lifecycle_path: &fixture.lifecycle_path,
                wiki: "nlwiki",
                snapshot: "2026-03",
                qualification_run_id,
                promotion_run_id: "promotion-after-release",
                expected_receipt_sha256: Some(&qualification_receipt_sha256),
            })
            .expect("prior-release qualification should promote");

        let missing_output =
            TestDir::new().expect("missing qualification output should initialize");
        let missing_output_error =
            promote_wiki_qualification_with_expected_receipt(QualificationPromotionRequest {
                data_dir: fixture.data.path(),
                output_dir: missing_output.path(),
                qualification_root: None,
                lifecycle_path: &fixture.lifecycle_path,
                wiki: "nlwiki",
                snapshot: "2026-03",
                qualification_run_id,
                promotion_run_id: "missing-qualification-output",
                expected_receipt_sha256: Some(&qualification_receipt_sha256),
            })
            .expect_err("missing production qualification should fail closed");
        assert!(
            format!("{missing_output_error:#}").contains("qualification directory"),
            "unexpected missing-output error: {missing_output_error:#}"
        );

        let non_directory_output =
            TestDir::new().expect("non-directory qualification output should initialize");
        fs::write(
            non_directory_output.path().join("_qualifications"),
            b"not a directory",
        )
        .expect("non-directory qualification path fixture should write");
        let non_directory_output_error =
            promote_wiki_qualification_with_expected_receipt(QualificationPromotionRequest {
                data_dir: fixture.data.path(),
                output_dir: non_directory_output.path(),
                qualification_root: None,
                lifecycle_path: &fixture.lifecycle_path,
                wiki: "nlwiki",
                snapshot: "2026-03",
                qualification_run_id,
                promotion_run_id: "non-directory-qualification-output",
                expected_receipt_sha256: Some(&qualification_receipt_sha256),
            })
            .expect_err("non-directory production qualification should fail closed");
        assert!(
            format!("{non_directory_output_error:#}").contains("not a regular directory"),
            "unexpected non-directory-output error: {non_directory_output_error:#}"
        );
        assert!(ready_path.is_file());
        let index: ReadyCandidateIndex =
            read_json(&ready_index_path(fixture.output.path(), "nlwiki"))
                .expect("promoted qualification should be indexed");
        assert_eq!(index.newest_valid_ready.run_id, "promotion-after-release");

        let ready: ReadyWikiCandidate = read_json(&ready_path).expect("ready receipt should parse");
        let candidate_dir = ready_path
            .parent()
            .expect("ready candidate should have a directory");
        ensure_qualification_fallback_authorized(
            fixture.data.path(),
            fixture.output.path(),
            candidate_dir,
            &ready,
        )
        .expect("embedded qualification lineage should authenticate directly");
        let mut legacy_promotion = ready.clone();
        legacy_promotion
            .promoted_from_qualification
            .as_mut()
            .expect("promotion identity should exist")
            .source_generation_manifest_sha256 = None;
        ensure_qualification_fallback_authorized(
            fixture.data.path(),
            fixture.output.path(),
            candidate_dir,
            &legacy_promotion,
        )
        .expect("legacy production qualification evidence should authenticate");
        let mut unsafe_promotion = ready.clone();
        unsafe_promotion
            .promoted_from_qualification
            .as_mut()
            .expect("promotion identity should exist")
            .run_id = "../unsafe".to_string();
        ensure_qualification_fallback_authorized(
            fixture.data.path(),
            fixture.output.path(),
            ready_path
                .parent()
                .expect("ready candidate should have a root"),
            &unsafe_promotion,
        )
        .expect_err("unsafe qualification identity must fail closed");

        let promoted_qualification_path = ready_path
            .parent()
            .expect("promoted candidate should have a directory")
            .join(QUALIFICATION_SOURCE_RECEIPT);
        let mut invalid_qualification: Value =
            read_json(&promoted_qualification_path).expect("qualification receipt should parse");
        invalid_qualification["publication_eligible"] = json!(true);
        atomic_json(&promoted_qualification_path, &invalid_qualification)
            .expect("invalid qualification fixture should persist");
        let (_, invalid_qualification_sha256) = storage::sha256_file(&promoted_qualification_path)
            .expect("invalid qualification should hash");
        let mut invalid_ready = ready.clone();
        invalid_ready
            .promoted_from_qualification
            .as_mut()
            .expect("promotion identity should exist")
            .receipt_sha256 = invalid_qualification_sha256;
        ensure_qualification_fallback_authorized(
            fixture.data.path(),
            fixture.output.path(),
            ready_path
                .parent()
                .expect("ready candidate should have a root"),
            &invalid_ready,
        )
        .expect_err("structurally invalid qualification evidence must fail closed");

        let mut incomplete_ready = ready.clone();
        incomplete_ready.artifacts[0].path = "nlwiki/missing.parquet".to_string();
        let fallback_error = resilient_ready_candidate_reference(
            fixture.data.path(),
            fixture.output.path(),
            candidate_dir,
            &incomplete_ready,
        )
        .expect_err("failed candidate and qualification fallbacks must retain their context");
        assert!(
            format!("{fallback_error:#}")
                .contains("qualification-backed candidate authentication failed"),
            "unexpected fallback error: {fallback_error:#}"
        );

        fs::remove_file(ready_index_path(fixture.output.path(), "nlwiki"))
            .expect("ready index should be removable");
        let error =
            indexed_latest_ready_candidate(fixture.data.path(), fixture.output.path(), "nlwiki")
                .expect_err(
                    "tampered qualification evidence must invalidate its promoted candidate",
                );
        assert!(
            format!("{error:#}").contains("qualification promotion receipt identity changed"),
            "unexpected qualification authentication error: {error:#}"
        );
    }

    #[test]
    fn qualification_promotion_fails_closed_without_complete_evidence() {
        let fixture = Fixture::new().expect("incomplete promotion fixture should initialize");
        prepare_hidden_qualification_fixture(&fixture, "qualification-incomplete");
        let qualification_path = mark_wiki_qualification_ready(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-incomplete",
        )
        .expect("qualification receipt should become ready");
        let qualification_dir = qualification_path
            .parent()
            .expect("qualification receipt should have a parent");
        fs::remove_file(qualification_dir.join("nlwiki/gdp.parquet"))
            .expect("qualification artifact should be removable");
        promote_wiki_qualification(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-incomplete",
            "promotion-incomplete",
        )
        .expect_err("missing qualification evidence must block promotion");
        assert!(
            !wiki_candidate_dir(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "promotion-incomplete",
            )
            .expect("promotion candidate path should resolve")
            .exists()
        );
    }

    #[test]
    fn qualification_promotion_recovers_storage_failure_boundaries() {
        let missing_retention =
            Fixture::new().expect("missing retention fixture should initialize");
        prepare_hidden_qualification_fixture(&missing_retention, "qualification-no-input");
        mark_wiki_qualification_ready(
            missing_retention.data.path(),
            missing_retention.output.path(),
            &missing_retention.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-no-input",
        )
        .expect("qualification should become ready");
        fs::remove_file(
            storage::generation_manifest_path(missing_retention.data.path(), "nlwiki", "2026-03")
                .expect("manifest path should resolve"),
        )
        .expect("generation manifest should be removable");
        assert!(
            promote_wiki_qualification(
                missing_retention.data.path(),
                missing_retention.output.path(),
                &missing_retention.lifecycle_path,
                "nlwiki",
                "2026-03",
                "qualification-no-input",
                "promotion-no-input",
            )
            .is_err()
        );

        let linked = Fixture::new().expect("linked qualification fixture should initialize");
        prepare_hidden_qualification_fixture(&linked, "qualification-linked");
        let linked_receipt = mark_wiki_qualification_ready(
            linked.data.path(),
            linked.output.path(),
            &linked.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-linked",
        )
        .expect("linked qualification should become ready");
        let linked_dir = linked_receipt
            .parent()
            .expect("qualification should have a root");
        symlink(linked.data.path(), linked_dir.join("unexpected-link"))
            .expect("symlink fault should be created");
        assert!(
            promote_wiki_qualification(
                linked.data.path(),
                linked.output.path(),
                &linked.lifecycle_path,
                "nlwiki",
                "2026-03",
                "qualification-linked",
                "promotion-linked",
            )
            .is_err()
        );
        assert!(
            !wiki_candidate_dir(
                linked.output.path(),
                "nlwiki",
                "2026-03",
                "promotion-linked",
            )
            .expect("promotion target should resolve")
            .exists()
        );

        let interrupted = Fixture::new().expect("interrupted promotion fixture should initialize");
        prepare_hidden_qualification_fixture(&interrupted, "qualification-interrupted");
        mark_wiki_qualification_ready(
            interrupted.data.path(),
            interrupted.output.path(),
            &interrupted.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-interrupted",
        )
        .expect("interrupted qualification should become ready");
        let blocker = block_generation_state_write(&interrupted, "promotion-interrupted");
        assert!(
            promote_wiki_qualification(
                interrupted.data.path(),
                interrupted.output.path(),
                &interrupted.lifecycle_path,
                "nlwiki",
                "2026-03",
                "qualification-interrupted",
                "promotion-interrupted",
            )
            .is_err()
        );
        fs::remove_dir(&blocker).expect("state-write blocker should be removable");
        promote_wiki_qualification(
            interrupted.data.path(),
            interrupted.output.path(),
            &interrupted.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-interrupted",
            "promotion-interrupted",
        )
        .expect("promotion retry should reconcile the ready state");
    }

    #[test]
    fn retirement_preserves_a_retained_candidates_migration_lineage() -> Result<()> {
        // Regression for the 2026-09-29 production failure. arwiki's retained
        // candidate declared `migrated_from_retained_candidate.source_run_id`,
        // and retirement deleted that origin because it was outside the rollback
        // window. The site kept serving, but every later re-authentication of the
        // lineage -- fingerprint-check, resume, rollback -- failed with
        // "retained migration source ready receipt is missing", so the defect was
        // invisible in the published output and fatal everywhere else.
        let fixture = Fixture::new()?;
        let root = fixture
            .output
            .path()
            .join("_candidates/migrationwiki/2026-08");
        let origin = root.join("origin-run");
        let retained = root.join("retained-run");
        let unrelated = root.join("unrelated-run");
        fs::create_dir_all(&origin)?;
        fs::create_dir_all(&retained)?;
        fs::create_dir_all(&unrelated)?;

        let ready_receipt = |wiki: &str,
                             run_id: &str,
                             source: Option<&str>|
         -> ReadyWikiCandidate {
            ReadyWikiCandidate {
                schema_version: 1,
                wiki: wiki.to_string(),
                snapshot: "2026-08".to_string(),
                run_id: run_id.to_string(),
                ready_at_unix: 1,
                generating_commit: None,
                cutoff_date: "2026-08-31".to_string(),
                workload_profile: None,
                editor_identity_coverage: None,
                quality_signals: None,
                promoted_from_qualification: None,
                migrated_from_retained_candidate: source.map(|source| RetainedCandidateMigration {
                    schema_version: 1,
                    source_run_id: source.to_string(),
                    source_ready_sha256: String::new(),
                    migration: "retained-candidate-family-composition-v1".to_string(),
                    migrated_families: vec!["monthly".to_string()],
                }),
                artifacts: Vec::new(),
            }
        };
        let origin_ready = origin.join("ready.json");
        let origin_receipt = ready_receipt("migrationwiki", "origin-run", None);
        atomic_json(&origin_ready, &origin_receipt)?;
        let unrelated_receipt = ready_receipt("migrationwiki", "unrelated-run", None);
        atomic_json(&unrelated.join("ready.json"), &unrelated_receipt)?;
        let origin_sha256 = storage::sha256_file(&origin_ready)?.1;
        let mut retained_ready = ready_receipt("migrationwiki", "retained-run", Some("origin-run"));
        if let Some(migration) = retained_ready.migrated_from_retained_candidate.as_mut() {
            migration.source_ready_sha256 = origin_sha256.clone();
        }
        atomic_json(&retained.join("ready.json"), &retained_ready)?;

        let entry = SelectionEntry {
            wiki: "migrationwiki".to_string(),
            snapshot: "2026-08".to_string(),
            candidate_relative: "_candidates/migrationwiki/2026-08/retained-run".to_string(),
            previous_candidate_relative: None,
            previous_snapshot: None,
            backup_relative: None,
            workload_profile: None,
        };

        // The lineage is discoverable from the retained candidate alone.
        assert_eq!(
            migration_lineage_dirs(&retained),
            BTreeSet::from([origin.clone()]),
            "the retained candidate's migration origin must be discoverable"
        );

        // The unrelated candidate is still reclaimed: the fix must not turn
        // retirement into a no-op.
        assert_eq!(
            retire_superseded_candidates(fixture.output.path(), &entry, "publication")?,
            1
        );
        assert!(
            origin.join("ready.json").is_file(),
            "retirement deleted the migration origin, which leaves the retained \
             candidate permanently unauthenticatable"
        );
        assert!(retained.join("ready.json").is_file());
        assert!(
            !unrelated.exists(),
            "genuinely superseded candidates must still be retired"
        );

        // And the retained candidate's lineage still authenticates afterwards,
        // which is exactly what broke in production.
        let ready: ReadyWikiCandidate = read_json(&retained.join("ready.json"))?;
        let origin = retained_ready_lineage_origin(&retained, &ready, &origin_sha256, 0)?;
        assert_eq!(
            origin.as_deref(),
            Some(origin_ready.as_path()),
            "the retained candidate's lineage still resolves to its origin"
        );
        // An unauthorized hash must still resolve to no origin at all, which is
        // what the caller turns into a hard error.
        assert_eq!(
            retained_ready_lineage_origin(&retained, &ready, &"0".repeat(64), 0)?,
            None,
            "a mismatched authorized hash must not resolve a lineage origin"
        );
        Ok(())
    }

    #[test]
    fn migration_lineage_walks_a_multi_hop_chain_and_stops_at_the_end() -> Result<()> {
        // Retirement must protect the whole chain, not just the first hop, and
        // must not loop forever on a cycle.
        let dir = TestDir::new()?;
        let snapshot_dir = dir.path().join("2026-08");
        let hop = |run: &str| -> Result<PathBuf> {
            let candidate = snapshot_dir.join(run);
            fs::create_dir_all(&candidate)?;
            Ok(candidate)
        };
        let ready_receipt = |run: &str, source: Option<&str>| -> ReadyWikiCandidate {
            ReadyWikiCandidate {
                schema_version: 1,
                wiki: "nlwiki".to_string(),
                snapshot: "2026-08".to_string(),
                run_id: run.to_string(),
                ready_at_unix: 1,
                generating_commit: None,
                cutoff_date: "2026-08-31".to_string(),
                workload_profile: None,
                editor_identity_coverage: None,
                quality_signals: None,
                promoted_from_qualification: None,
                migrated_from_retained_candidate: source.map(|source| RetainedCandidateMigration {
                    schema_version: 1,
                    source_run_id: source.to_string(),
                    source_ready_sha256: String::new(),
                    migration: "retained-candidate-family-composition-v1".to_string(),
                    migrated_families: vec!["monthly".to_string()],
                }),
                artifacts: Vec::new(),
            }
        };
        let oldest = hop("oldest")?;
        let middle = hop("middle")?;
        let newest = hop("newest")?;
        let write = |candidate: &Path, run: &str, source: Option<&str>| -> Result<()> {
            atomic_json(&candidate.join("ready.json"), &ready_receipt(run, source))
        };
        write(&oldest, "oldest", None)?;
        write(&middle, "middle", Some("oldest"))?;
        write(&newest, "newest", Some("middle"))?;

        assert_eq!(
            migration_lineage_dirs(&newest),
            BTreeSet::from([middle.clone(), oldest.clone()]),
            "the whole chain is protected, not just the first hop"
        );
        assert!(
            migration_lineage_dirs(&oldest).is_empty(),
            "the origin of the chain has no further lineage"
        );

        // A cycle must terminate rather than spin.
        let cycle_a = hop("cycle-a")?;
        let cycle_b = hop("cycle-b")?;
        write(&cycle_a, "cycle-a", Some("cycle-b"))?;
        write(&cycle_b, "cycle-b", Some("cycle-a"))?;
        assert_eq!(
            migration_lineage_dirs(&cycle_a),
            BTreeSet::from([cycle_a.clone(), cycle_b.clone()]),
            "a cyclic provenance chain terminates once it revisits a directory \
             instead of spinning"
        );

        // An unresolvable hop stops the walk instead of failing retirement: the
        // declared path is still protected (it may exist again on a later run)
        // and nothing panics.
        let dangling = hop("dangling")?;
        write(&dangling, "dangling", Some("never-existed"))?;
        assert_eq!(
            migration_lineage_dirs(&dangling),
            BTreeSet::from([snapshot_dir.join("never-existed")]),
            "an unresolvable hop is protected but ends the walk"
        );

        // A self-referential source_run_id would otherwise resolve to the
        // candidate's own directory, so the walk must refuse it before joining.
        let self_referential = hop("self-referential")?;
        write(
            &self_referential,
            "self-referential",
            Some("self-referential"),
        )?;
        assert!(
            migration_lineage_dirs(&self_referential).is_empty(),
            "a candidate that claims itself as its own migration origin protects \
             nothing and must not protect itself either"
        );

        // A source_run_id that is not a valid path component must never be
        // joined onto the snapshot directory: it could otherwise resolve
        // outside the candidate root and silently protect a path outside it, or
        // walk somewhere retirement does not manage.
        let traversing = hop("traversing")?;
        write(&traversing, "traversing", Some("../2026-09"))?;
        assert!(
            migration_lineage_dirs(&traversing).is_empty(),
            "a migration source that is not a valid path component must be \
             rejected rather than joined onto the snapshot directory"
        );

        // The same rejection applies to an absolute path.
        let absolute = hop("absolute")?;
        write(&absolute, "absolute", Some("/etc"))?;
        assert!(
            migration_lineage_dirs(&absolute).is_empty(),
            "an absolute migration source must be rejected, not resolved"
        );

        // A path with no parent has no snapshot directory to resolve a hop
        // against, so there is nothing to protect. Retirement must treat this as
        // an empty lineage rather than guess a directory.
        assert!(
            migration_lineage_dirs(Path::new("")).is_empty(),
            "a candidate path with no parent has no lineage to protect"
        );
        Ok(())
    }

    #[test]
    fn candidate_retirement_recovers_interrupted_state_and_protects_active() {
        let active = Fixture::new().expect("active retirement fixture should initialize");
        prepare_hidden_qualification_fixture(&active, "qualification-active");
        mark_wiki_qualification_ready(
            active.data.path(),
            active.output.path(),
            &active.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-active",
        )
        .expect("active qualification should become ready");
        promote_wiki_qualification(
            active.data.path(),
            active.output.path(),
            &active.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-active",
            "promotion-active",
        )
        .expect("active candidate should promote");
        fs::remove_dir_all(active.output.path().join("nlwiki"))
            .expect("legacy active output should be removable in fixture");
        symlink(
            "_candidates/nlwiki/2026-03/promotion-active/nlwiki",
            active.output.path().join("nlwiki"),
        )
        .expect("active candidate symlink should be installed");
        assert!(
            retire_wiki_candidate(
                active.data.path(),
                active.output.path(),
                "nlwiki",
                "2026-03",
                "promotion-active",
                "Alice",
            )
            .is_err()
        );

        let interrupted = Fixture::new().expect("interrupted retirement fixture should initialize");
        prepare_hidden_qualification_fixture(&interrupted, "qualification-retire");
        mark_wiki_qualification_ready(
            interrupted.data.path(),
            interrupted.output.path(),
            &interrupted.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-retire",
        )
        .expect("retirement qualification should become ready");
        promote_wiki_qualification(
            interrupted.data.path(),
            interrupted.output.path(),
            &interrupted.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-retire",
            "promotion-retire",
        )
        .expect("retirement candidate should promote");
        let blocker = block_generation_state_write(&interrupted, "promotion-retire");
        assert!(
            retire_wiki_candidate(
                interrupted.data.path(),
                interrupted.output.path(),
                "nlwiki",
                "2026-03",
                "promotion-retire",
                "Alice",
            )
            .is_err()
        );
        fs::remove_dir(&blocker).expect("retirement blocker should be removable");
        let candidate = wiki_candidate_dir(
            interrupted.output.path(),
            "nlwiki",
            "2026-03",
            "promotion-retire",
        )
        .expect("retirement candidate path should resolve");
        fs::create_dir(candidate.join("retired.json"))
            .expect("rename target blocker should be created");
        assert!(
            retire_wiki_candidate(
                interrupted.data.path(),
                interrupted.output.path(),
                "nlwiki",
                "2026-03",
                "promotion-retire",
                "Alice",
            )
            .is_err()
        );
        fs::remove_dir(candidate.join("retired.json"))
            .expect("rename target blocker should be removable");
        retire_wiki_candidate(
            interrupted.data.path(),
            interrupted.output.path(),
            "nlwiki",
            "2026-03",
            "promotion-retire",
            "Alice",
        )
        .expect("retirement retry should finish from retired state");

        let index_failure =
            Fixture::new().expect("index repair retirement fixture should initialize");
        prepare_hidden_qualification_fixture(&index_failure, "qualification-index-repair");
        mark_wiki_qualification_ready(
            index_failure.data.path(),
            index_failure.output.path(),
            &index_failure.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-index-repair",
        )
        .expect("index repair qualification should become ready");
        promote_wiki_qualification(
            index_failure.data.path(),
            index_failure.output.path(),
            &index_failure.lifecycle_path,
            "nlwiki",
            "2026-03",
            "qualification-index-repair",
            "promotion-index-repair",
        )
        .expect("index repair candidate should promote");
        let index = ready_index_path(index_failure.output.path(), "nlwiki");
        let index_parent = index.parent().expect("ready index should have a parent");
        let mut protected = fs::metadata(index_parent)
            .expect("ready index metadata should load")
            .permissions();
        protected.set_mode(0o500);
        fs::set_permissions(index_parent, protected)
            .expect("ready index directory should become read-only");
        let failed = retire_wiki_candidate(
            index_failure.data.path(),
            index_failure.output.path(),
            "nlwiki",
            "2026-03",
            "promotion-index-repair",
            "Alice",
        );
        let mut restored = fs::metadata(index_parent)
            .expect("protected ready index metadata should load")
            .permissions();
        restored.set_mode(0o700);
        fs::set_permissions(index_parent, restored)
            .expect("ready index directory permissions should restore");
        assert!(failed.is_err());
        retire_wiki_candidate(
            index_failure.data.path(),
            index_failure.output.path(),
            "nlwiki",
            "2026-03",
            "promotion-index-repair",
            "Alice",
        )
        .expect("idempotent retirement should repair the stale ready index");
        assert!(!index.exists());
    }

    #[test]
    fn ready_discovery_rejects_lifecycle_retired_evidence() {
        let fixture = Fixture::new().expect("ready discovery fixture should initialize");
        fixture
            .ready_candidate("candidate-superseded")
            .expect("candidate should become ready");
        crate::generation_lifecycle::transition(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "candidate-superseded",
            GState::Superseded,
            "retirement interrupted before ready receipt rename",
            None,
        )
        .expect("candidate should become superseded");
        assert!(
            indexed_latest_ready_candidate(fixture.data.path(), fixture.output.path(), "nlwiki")
                .expect("retired ready index should fall back to discovery")
                .is_none()
        );
        assert!(
            discover_latest_ready_candidate(fixture.data.path(), fixture.output.path(), "nlwiki")
                .expect("candidate discovery should complete")
                .is_none()
        );
    }

    #[test]
    fn qualification_state_write_failures_never_reach_ready() {
        for (run_id, fail_after_validation) in [
            ("qualification-building-failure", false),
            ("qualification-ready-failure", true),
        ] {
            let fixture = Fixture::new().expect("qualification fixture should build");
            prepare_hidden_qualification_fixture(&fixture, run_id);
            crate::generation_lifecycle::adopt(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                run_id,
                GState::Building,
                "qualification test started",
            )
            .expect("building state should persist");
            if fail_after_validation {
                crate::generation_lifecycle::transition(
                    fixture.output.path(),
                    "nlwiki",
                    "2026-03",
                    run_id,
                    GState::Validated,
                    "qualification test validated",
                    None,
                )
                .expect("validated state should persist");
            }
            let _blocker = block_generation_state_write(&fixture, run_id);

            let error = mark_wiki_qualification_ready(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                "nlwiki",
                "2026-03",
                run_id,
            )
            .expect_err("blocked lifecycle transition must fail qualification");
            assert!(error.to_string().contains("directory"));
            let state = crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                run_id,
            )
            .expect("generation state should remain readable")
            .expect("generation state should exist");
            assert_eq!(
                state.state,
                if fail_after_validation {
                    GState::Validated
                } else {
                    GState::Building
                }
            );
        }
    }

    #[test]
    fn initial_candidate_commit_has_no_previous_generation() {
        let fixture = Fixture::new().expect("initial publication fixture should build");
        fixture
            .ready_candidate("initial-candidate")
            .expect("initial candidate should become ready");
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "initial-publication",
        )
        .expect("initial candidate should prepare for publication");

        commit_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            "initial-publication",
        )
        .expect("initial candidate should commit");

        let path = selection_path(fixture.output.path(), "initial-publication")
            .expect("initial selection path should resolve");
        let selection: PublicationSelection =
            read_json(&path).expect("initial selection should remain readable");
        assert!(selection.entries[0].previous_candidate_relative.is_none());
        assert_eq!(selection.state, "committed");
    }

    #[test]
    fn activation_and_merge_failures_restore_the_previous_selection() -> Result<()> {
        let activation_fixture = Fixture::new()?;
        activation_fixture.ready_candidate("candidate-activation")?;
        let selection_temp = activation_fixture
            .output
            .path()
            .join(".nlwiki.select.activation-failure.tmp");
        fs::create_dir(&selection_temp)?;
        let activation_error = prepare_ready_publication(
            activation_fixture.data.path(),
            activation_fixture.output.path(),
            &activation_fixture.lifecycle_path,
            "activation-failure",
        )
        .expect_err("pointer failure must abort activation");
        assert!(
            format!("{activation_error:#}").contains("failed to activate ready candidates"),
            "unexpected activation error: {activation_error:#}"
        );
        assert!(!activation_fixture.output.path().join("nlwiki").is_symlink());
        fs::remove_dir(selection_temp)?;

        let merge_fixture = Fixture::new()?;
        merge_fixture.ready_candidate("candidate-merge")?;
        let root_metric = merge_fixture.output.path().join("business_funnel.parquet");
        fs::remove_file(&root_metric)?;
        fs::create_dir(&root_metric)?;
        assert!(
            prepare_ready_publication(
                merge_fixture.data.path(),
                merge_fixture.output.path(),
                &merge_fixture.lifecycle_path,
                "merge-failure",
            )
            .is_err()
        );
        assert!(!merge_fixture.output.path().join("nlwiki").is_symlink());
        let journal = selection_path(merge_fixture.output.path(), "merge-failure")
            .expect("selection journal path should be safe");
        let selection: PublicationSelection =
            read_json(&journal).expect("rolled-back selection journal should remain readable");
        assert_eq!(selection.state, "rolled_back");
        Ok(())
    }

    #[test]
    fn recovery_converges_for_every_pre_site_publication_kill_point() -> Result<()> {
        for fault in [
            "after_active_symlink_switch",
            "after_snapshot_pointer_switch",
            "during_merge",
            "after_gate_validation",
        ] {
            let fixture = Fixture::new()?;
            let (_site_root, dist) = fixture.published_site("baseline")?;
            let gate_before_fault = fs::read(fixture.output.path().join(RECEIPT_FILE))?;
            fixture.ready_candidate("candidate")?;
            let run_id = format!("fault-{fault}");
            if fault == "after_active_symlink_switch" {
                let mut selection = activate_ready_candidates(
                    fixture.data.path(),
                    fixture.output.path(),
                    &fixture.lifecycle_path,
                    &run_id,
                )
                .expect("active-link fault fixture should activate");
                storage::restore_current_snapshot(fixture.data.path(), "nlwiki", None)?;
                selection.state = "activating".to_string();
                atomic_json(&selection_path(fixture.output.path(), &run_id)?, &selection)?;
            } else if fault == "after_snapshot_pointer_switch" {
                let mut selection = activate_ready_candidates(
                    fixture.data.path(),
                    fixture.output.path(),
                    &fixture.lifecycle_path,
                    &run_id,
                )
                .expect("snapshot-pointer fault fixture should activate");
                selection.state = "activating".to_string();
                atomic_json(&selection_path(fixture.output.path(), &run_id)?, &selection)?;
            } else if fault == "during_merge" {
                activate_ready_candidates(
                    fixture.data.path(),
                    fixture.output.path(),
                    &fixture.lifecycle_path,
                    &run_id,
                )
                .expect("merge fault fixture should activate");
                let partial = fixture.output.path().join(".gdp.partial-merge.tmp");
                fs::write(&partial, "partial merge output")
                    .expect("partial merge fixture should write");
                fs::rename(&partial, fixture.output.path().join("gdp.parquet"))
                    .expect("partial merge fixture should replace the artifact atomically");
            } else {
                prepare_ready_publication(
                    fixture.data.path(),
                    fixture.output.path(),
                    &fixture.lifecycle_path,
                    &run_id,
                )
                .expect("gate fault fixture should prepare");
            }

            let audit = audit_publication_recovery(
                fixture.data.path(),
                fixture.output.path(),
                &dist,
                Some(&run_id),
            );
            assert_eq!(
                audit.transactions[0].classification,
                PublicationRecoveryClassification::NeedsRollback
            );
            let recovered = recover_publication_transactions(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                &dist,
                Some(&run_id),
                &format!("recover-{fault}"),
            )
            .expect("pre-site transaction should recover");
            assert!(recovered.repaired);
            assert!(
                !recovered.site_rebuild_required,
                "a transaction backup must restore the previous publication for {fault}"
            );
            assert_eq!(
                fs::read(fixture.output.path().join(RECEIPT_FILE))?,
                gate_before_fault,
                "the previous gate must remain byte-identical for {fault}"
            );
            assert_eq!(
                recovered.transactions[0].classification,
                PublicationRecoveryClassification::RolledBack
            );
            assert!(!fixture.output.path().join("nlwiki").is_symlink());
            let second = recover_publication_transactions(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                &dist,
                Some(&run_id),
                &format!("recover-{fault}-again"),
            )
            .expect("second pre-site recovery should be a no-op");
            assert!(!second.repaired, "recovery must be idempotent for {fault}");
        }
        Ok(())
    }

    #[test]
    fn recovery_finishes_a_partially_completed_rollback_with_unprovable_selected_lineage() {
        let fixture = Fixture::new().expect("partial rollback fixture should initialize");
        let (_site_root, dist) = fixture
            .published_site("baseline")
            .expect("baseline site should publish");
        fixture
            .ready_candidate("candidate")
            .expect("replacement candidate should become ready");
        let run_id = "partial-rollback";
        let selection = activate_ready_candidates(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            run_id,
        )
        .expect("replacement candidate should activate");

        // Model the production failure: a rollback restored this entry and
        // consumed its backup, but its transaction journal never became
        // terminal. The selected candidate no longer has live lineage.
        let entry = &selection.entries[0];
        let active = fixture.output.path().join(&entry.wiki);
        remove_selection_link(&active).expect("selected link should be removable");
        restore_backup(
            fixture.output.path(),
            &active,
            entry.backup_relative.as_deref(),
        )
        .expect("previous output should be restorable");
        storage::restore_current_snapshot(
            fixture.data.path(),
            &entry.wiki,
            entry.previous_snapshot.as_deref(),
        )
        .expect("previous snapshot pointer should be restorable");

        let audit = audit_publication_recovery(
            fixture.data.path(),
            fixture.output.path(),
            &dist,
            Some(run_id),
        );
        assert!(!audit.transactions[0].evidence.candidate_artifacts_valid);
        assert_eq!(
            audit.transactions[0].classification,
            PublicationRecoveryClassification::NeedsRollback
        );

        let recovered = recover_publication_transactions(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &dist,
            Some(run_id),
            "recover-partial-rollback",
        )
        .expect("partially completed rollback should recover");
        assert!(recovered.repaired);
        assert!(!recovered.site_rebuild_required);
        assert_eq!(
            recovered.transactions[0].classification,
            PublicationRecoveryClassification::RolledBack
        );

        let second = recover_publication_transactions(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &dist,
            Some(run_id),
            "recover-partial-rollback-again",
        )
        .expect("second recovery should be idempotent");
        assert!(!second.repaired);

        // Also cover the candidate-backed predecessor form used by modern
        // publications; it is already restored and therefore a safe no-op.
        fs::remove_dir_all(fixture.output.path().join("nlwiki"))
            .expect("legacy active output should be removable");
        std::os::unix::fs::symlink(
            "_candidates/nlwiki/2026-03/candidate/nlwiki",
            fixture.output.path().join("nlwiki"),
        )
        .expect("candidate-backed predecessor should be selectable");
        rollback_selection_files(
            fixture.data.path(),
            fixture.output.path(),
            &PublicationSelection {
                schema_version: 1,
                run_id: "already-restored-candidate".to_string(),
                state: "selected".to_string(),
                entries: vec![SelectionEntry {
                    wiki: "nlwiki".to_string(),
                    snapshot: "2026-03".to_string(),
                    candidate_relative: "_candidates/nlwiki/2026-03/not-active".to_string(),
                    previous_candidate_relative: Some(
                        "_candidates/nlwiki/2026-03/candidate".to_string(),
                    ),
                    previous_snapshot: Some("2026-03".to_string()),
                    backup_relative: Some(
                        "_publication_transactions/already-restored/backups/nlwiki".to_string(),
                    ),
                    workload_profile: None,
                }],
            },
        )
        .expect("candidate-backed restored entry should be a no-op");
    }

    #[test]
    fn recovery_resumes_when_rollback_input_was_retired() -> Result<()> {
        let fixture = Fixture::new()?;
        let (site_root, dist) = fixture.published_site("baseline")?;
        fixture.ready_candidate("candidate")?;
        let run_id = "resume-retired-rollback";
        let mut selection = activate_ready_candidates(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            run_id,
        )
        .expect("candidate activation should succeed");

        let entry = &mut selection.entries[0];
        let backup = fixture.output.path().join(
            entry
                .backup_relative
                .as_deref()
                .context("activated selection should record a backup")?,
        );
        fs::remove_dir_all(backup)?;
        entry.previous_candidate_relative = Some("_candidates/nlwiki/2026-02/retired".to_string());
        entry.previous_snapshot = Some("2026-02".to_string());
        atomic_json(&selection_path(fixture.output.path(), run_id)?, &selection)?;

        let audit = audit_publication_recovery(
            fixture.data.path(),
            fixture.output.path(),
            &dist,
            Some(run_id),
        );
        assert!(!audit.transactions[0].evidence.backups_recoverable);
        assert!(
            audit.transactions[0]
                .evidence
                .selected_candidates_recoverable
        );
        assert_eq!(
            audit.transactions[0].classification,
            PublicationRecoveryClassification::NeedsResume
        );

        let resumed = recover_publication_transactions(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &dist,
            Some(run_id),
            "resume-recovery",
        )
        .expect("retired rollback input should resume the selected publication");
        assert!(resumed.repaired);
        assert!(resumed.site_rebuild_required);
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "nlwiki")?.as_deref(),
            Some("_candidates/nlwiki/2026-03/candidate")
        );
        let active = fixture.output.path().join("nlwiki");
        remove_selection_link(&active)?;
        std::os::unix::fs::symlink("_candidates/nlwiki/2026-02/retired/nlwiki", &active)?;
        resume_unpublished_selection(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            run_id,
        )
        .expect("resuming an already selected candidate should be idempotent");

        crate::fingerprint::record_site(
            fixture.output.path(),
            &site_root.path().join("site"),
            &dist,
        )
        .expect("matching site receipt should publish");
        let committed = recover_publication_transactions(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &dist,
            Some(run_id),
            "resume-commit",
        )
        .expect("matching recovered site should commit");
        assert!(committed.repaired);
        assert_eq!(
            committed.transactions[0].classification,
            PublicationRecoveryClassification::Committed
        );
        Ok(())
    }

    #[test]
    fn recovery_reconstructs_a_missing_backup_from_the_previous_candidate() -> Result<()> {
        let fixture = Fixture::new()?;
        let (_site_root, dist) = fixture.published_site("baseline")?;
        fixture.ready_candidate("previous")?;
        fixture.ready_candidate("candidate")?;
        let run_id = "reconstruct-missing-backup";
        let mut selection = activate_ready_candidates(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            run_id,
        )
        .expect("candidate activation should succeed");
        let entry = &mut selection.entries[0];
        entry.previous_candidate_relative = Some("_candidates/nlwiki/2026-03/previous".to_string());
        let backup_relative = entry.backup_relative.clone().context("backup path")?;
        atomic_json(&selection_path(fixture.output.path(), run_id)?, &selection)?;
        let backup = fixture.output.path().join(backup_relative);
        fs::remove_dir_all(backup)?;

        let audit = audit_publication_recovery(
            fixture.data.path(),
            fixture.output.path(),
            &dist,
            Some(run_id),
        );
        assert!(audit.transactions[0].evidence.backups_recoverable);
        assert_eq!(
            audit.transactions[0].classification,
            PublicationRecoveryClassification::NeedsRollback
        );
        let recovered = recover_publication_transactions(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &dist,
            Some(run_id),
            "recover-missing-backup",
        )
        .expect("receipt-backed rollback recovery should succeed");
        assert!(recovered.repaired);
        assert_eq!(
            recovered.transactions[0].classification,
            PublicationRecoveryClassification::RolledBack
        );
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "nlwiki")?.as_deref(),
            Some("_candidates/nlwiki/2026-03/previous")
        );
        Ok(())
    }

    #[test]
    fn previous_candidate_recovery_honors_authenticated_input_retention() -> Result<()> {
        let fixture = Fixture::new()?;
        let ready_path = fixture.ready_candidate("retained-previous")?;
        let (_, ready_sha256) = storage::sha256_file(&ready_path)?;
        let plan_path = crate::snapshot_plan::plan_path(fixture.data.path(), "nlwiki", "2026-03")?;
        let (_, source_plan_sha256) = storage::sha256_file(&plan_path)?;
        let retention_path =
            crate::retention::receipt_path(fixture.data.path(), "nlwiki", "2026-03")?;
        let receipt = crate::retention::RetentionReceipt {
            schema_version: crate::retention::RETENTION_RECEIPT_SCHEMA_VERSION,
            wiki: "nlwiki".to_string(),
            snapshot: "2026-03".to_string(),
            state: crate::retention::RetentionState::Applied,
            authorized_ready_sha256: ready_sha256,
            source_plan_sha256,
            history_input: crate::retention::InputRetention::PurgeAfterReady,
            patrol_source: crate::retention::InputRetention::PurgeAfterReady,
            authorized_at_unix: 1,
            applied_at_unix: Some(1),
            removed_bytes: 1,
            removed_paths: vec!["fixture-generation".to_string()],
        };
        atomic_json(&retention_path, &receipt).expect("retention receipt should be written");
        let generation_manifest =
            storage::generation_manifest_path(fixture.data.path(), "nlwiki", "2026-03")
                .expect("generation manifest path should be valid");
        fs::remove_file(generation_manifest).expect("generation manifest should be removed");

        let entry = SelectionEntry {
            wiki: "nlwiki".to_string(),
            snapshot: "2026-04".to_string(),
            candidate_relative: "_candidates/nlwiki/2026-04/selected".to_string(),
            previous_candidate_relative: Some(
                "_candidates/nlwiki/2026-03/retained-previous".to_string(),
            ),
            previous_snapshot: Some("2026-03".to_string()),
            backup_relative: Some(
                "_publication_transactions/retained-recovery/backups/nlwiki".to_string(),
            ),
            workload_profile: None,
        };
        assert!(previous_candidate_recoverable(
            fixture.data.path(),
            fixture.output.path(),
            &entry,
        ));
        let active = fixture.output.path().join("nlwiki");
        fs::remove_dir_all(&active)?;
        std::os::unix::fs::symlink("_candidates/nlwiki/2026-04/selected/nlwiki", &active)?;
        let selection = PublicationSelection {
            schema_version: 1,
            run_id: "retained-recovery".to_string(),
            state: "selected".to_string(),
            entries: vec![entry],
        };
        assert!(
            backups_recoverable(fixture.data.path(), fixture.output.path(), &selection)
                .expect("retained rollback evidence should be readable")
        );
        let mut invalid_receipt = receipt.clone();
        invalid_receipt.authorized_ready_sha256 = "0".repeat(64);
        atomic_json(&retention_path, &invalid_receipt)?;
        let error =
            rollback_selection_files(fixture.data.path(), fixture.output.path(), &selection)
                .expect_err("a retention receipt for another candidate must fail closed");
        assert!(format!("{error:#}").contains("does not authorize this ready candidate"));
        atomic_json(&retention_path, &receipt)?;
        remove_selection_link(&active)?;
        std::os::unix::fs::symlink("_candidates/nlwiki/2026-04/selected/nlwiki", &active)?;
        rollback_selection_files(fixture.data.path(), fixture.output.path(), &selection)?;
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "nlwiki")?.as_deref(),
            Some("_candidates/nlwiki/2026-03/retained-previous")
        );
        assert_eq!(
            storage::current_snapshot_version(fixture.data.path(), "nlwiki")?.as_deref(),
            Some("2026-03")
        );
        Ok(())
    }

    #[test]
    fn rollback_of_an_initial_publication_removes_the_snapshot_pointer() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("candidate")?;
        let mut selection = activate_ready_candidates(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "initial-rollback",
        )
        .expect("initial candidate activation should succeed");
        let entry = &mut selection.entries[0];
        entry.previous_candidate_relative = None;
        entry.previous_snapshot = None;
        rollback_selection_files(fixture.data.path(), fixture.output.path(), &selection)?;
        assert_eq!(
            storage::current_snapshot_version(fixture.data.path(), "nlwiki")?,
            None
        );
        rollback_selection_files(fixture.data.path(), fixture.output.path(), &selection)?;
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "nlwiki")?,
            None,
            "replaying an already completed initial-publication rollback should be a no-op"
        );
        assert_eq!(
            storage::current_snapshot_version(fixture.data.path(), "nlwiki")?,
            None
        );
        Ok(())
    }

    #[test]
    fn recovery_rolls_back_an_already_absent_initial_publication() -> Result<()> {
        let fixture = Fixture::new()?;
        let (_site_root, site_dist) = fixture.published_site("initial-recovery-baseline")?;
        let run_id = "initial-publication-recovery";
        let selection = PublicationSelection {
            schema_version: 1,
            run_id: run_id.to_string(),
            state: "selected".to_string(),
            entries: vec![SelectionEntry {
                wiki: "enwiki".to_string(),
                snapshot: "2026-08".to_string(),
                candidate_relative: "_candidates/enwiki/2026-08/qualification".to_string(),
                previous_candidate_relative: None,
                previous_snapshot: None,
                backup_relative: None,
                workload_profile: None,
            }],
        };
        atomic_json(&selection_path(fixture.output.path(), run_id)?, &selection)?;

        let regenerated = rollback_unpublished_selection(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &site_dist,
            run_id,
            "initial-publication-recovery-run",
        )
        .expect("initial publication rollback should preserve the previous site");

        assert!(
            !regenerated,
            "the authenticated previous site should be preserved"
        );
        let restored: PublicationSelection =
            read_json(&selection_path(fixture.output.path(), run_id)?)?;
        assert_eq!(restored.state, "rolled_back");
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "enwiki")?,
            None
        );
        assert!(
            crate::fingerprint::current_site_matches_publication(fixture.output.path(), &site_dist)
                .expect("previous publication receipt should still match the site")
        );
        Ok(())
    }

    #[test]
    fn recovery_finishes_site_switch_commit_and_backup_retirement_kills() -> Result<()> {
        for fault in [
            "after_site_switch",
            "during_commit",
            "during_backup_retirement",
        ] {
            let fixture = Fixture::new()?;
            let (_site_root, dist) = fixture.published_site("baseline")?;
            fixture.ready_candidate("candidate")?;
            let run_id = format!("fault-{fault}");
            prepare_ready_publication(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                &run_id,
            )
            .expect("post-site fault fixture should prepare");
            let site = _site_root.path().join("site");
            crate::fingerprint::record_site(fixture.output.path(), &site, &dist)?;
            if fault != "after_site_switch" {
                let path = selection_path(fixture.output.path(), &run_id)?;
                let mut selection: PublicationSelection = read_json(&path)?;
                selection.state = "committing".to_string();
                if fault == "during_backup_retirement" {
                    remove_committed_backup(
                        fixture.output.path(),
                        selection.entries[0].backup_relative.as_deref(),
                    )
                    .expect("backup-retirement fault fixture should remove its backup");
                }
                atomic_json(&path, &selection)?;
            }

            let audit = audit_publication_recovery(
                fixture.data.path(),
                fixture.output.path(),
                &dist,
                Some(&run_id),
            );
            assert_eq!(
                audit.transactions[0].classification,
                PublicationRecoveryClassification::NeedsCommit
            );
            let recovered = recover_publication_transactions(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                &dist,
                Some(&run_id),
                &format!("recover-{fault}"),
            )
            .expect("post-site transaction should recover");
            assert!(recovered.repaired);
            assert!(!recovered.site_rebuild_required);
            assert_eq!(
                recovered.transactions[0].classification,
                PublicationRecoveryClassification::Committed
            );
            let state = crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "candidate",
            )
            .expect("published generation state should load")
            .context("published generation state should exist")
            .expect("published generation state should exist");
            assert_eq!(state.state, GState::Published);
            let second = recover_publication_transactions(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                &dist,
                Some(&run_id),
                &format!("recover-{fault}-again"),
            )
            .expect("second post-site recovery should be a no-op");
            assert!(!second.repaired, "recovery must be idempotent for {fault}");
        }
        Ok(())
    }

    #[test]
    fn later_publication_reconciles_old_selection_and_retains_one_rollback() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("candidate-1")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "publish-1",
        )
        .expect("first candidate should prepare");
        let (site_root, dist) = {
            let site_root = TestDir::new()?;
            let site = site_root.path().join("site");
            let dist = site_root.path().join("dist");
            fs::create_dir_all(site.join("src"))?;
            fs::create_dir_all(site.join("data-build"))?;
            fs::create_dir_all(&dist)?;
            fs::write(site.join("src/index.md"), "# Site")?;
            fs::write(site.join("data-build/manifest.sh"), "true")?;
            fs::write(site.join("observablehq.config.js"), "export default {}")?;
            fs::write(site.join("package.json"), "{}")?;
            fs::write(site.join("site-footer.js"), "export const siteFooter = ''")?;
            fs::write(
                site_root.path().join("package.json"),
                "{\"workspaces\":[\"site\"]}",
            )
            .expect("site workspace fixture should write");
            fs::write(site_root.path().join("package-lock.json"), "{}")?;
            fs::write(dist.join("index.html"), "published")?;
            crate::fingerprint::record_site(fixture.output.path(), &site, &dist)?;
            (site_root, dist)
        };
        commit_ready_publication(fixture.data.path(), fixture.output.path(), "publish-1")?;

        fixture.ready_candidate("candidate-2")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "interrupted-publication",
        )
        .expect("interrupted candidate should prepare");
        begin_selected_run(fixture.output.path(), "later-publication", &BTreeMap::new())?;
        crate::merge::merge_outputs(fixture.output.path(), Some("later-publication"))?;
        validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "later-publication",
        )
        .expect("later publication should validate");
        crate::fingerprint::record_site(
            fixture.output.path(),
            &site_root.path().join("site"),
            &dist,
        )
        .expect("later publication site receipt should record");

        let journal_path = selection_path(fixture.output.path(), "interrupted-publication")?;
        let journal_before = fs::read(&journal_path)?;
        let audit = audit_publication_recovery(
            fixture.data.path(),
            fixture.output.path(),
            &dist,
            Some("interrupted-publication"),
        );
        assert_eq!(
            fs::read(&journal_path)?,
            journal_before,
            "audit must be read-only"
        );
        assert_eq!(
            audit.transactions[0].classification,
            PublicationRecoveryClassification::IncorporatedByLaterPublication
        );
        let recovered = recover_publication_transactions(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &dist,
            Some("interrupted-publication"),
            "reconcile-later",
        )
        .expect("later publication should reconcile the interrupted journal");
        assert_eq!(
            recovered.transactions[0].classification,
            PublicationRecoveryClassification::Reconciled
        );
        assert_eq!(
            crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "candidate-2",
            )
            .expect("live generation state should load")
            .context("live generation state should exist")
            .expect("live generation state should exist")
            .state,
            GState::Published
        );
        assert_eq!(
            crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "candidate-1",
            )
            .expect("rollback generation state should load")
            .context("rollback generation state should exist")
            .expect("rollback generation state should exist")
            .state,
            GState::Superseded
        );
        let retained = fs::read_dir(fixture.output.path().join("_candidates/nlwiki/2026-03"))?
            .filter_map(std::result::Result::ok)
            .filter(|entry| entry.path().is_dir())
            .count();
        assert_eq!(retained, 2, "one live and exactly one rollback generation");
        assert!(
            !fixture
                .output
                .path()
                .join("_publication_transactions/interrupted-publication/backups/nlwiki")
                .exists()
        );

        let reconciled: PublicationSelection = read_json(&journal_path)?;
        let entry = reconciled.entries[0].clone();
        reconcile_generation_as_published(fixture.output.path(), &entry, "later-publication")?;
        reconcile_previous_generation(fixture.output.path(), &entry, "later-publication")?;

        let mut no_previous = entry.clone();
        no_previous.previous_candidate_relative = None;
        reconcile_previous_generation(fixture.output.path(), &no_previous, "later-publication")?;
        let mut missing_previous = entry.clone();
        missing_previous.previous_candidate_relative =
            Some("_candidates/nlwiki/2026-03/missing".to_string());
        reconcile_previous_generation(
            fixture.output.path(),
            &missing_previous,
            "later-publication",
        )
        .expect("missing previous generation is already retired");
        let invalid_previous = fixture
            .output
            .path()
            .join("_candidates/nlwiki/invalid/invalid");
        fs::create_dir_all(&invalid_previous)?;
        let mut invalid_previous_entry = entry.clone();
        invalid_previous_entry.previous_candidate_relative =
            Some("_candidates/nlwiki/invalid/invalid".to_string());
        reconcile_previous_generation(
            fixture.output.path(),
            &invalid_previous_entry,
            "later-publication",
        )
        .expect("invalid previous generation identity is ignored safely");

        let retired_dir = fixture
            .output
            .path()
            .join("_candidates/nlwiki/2026-03/retired-previous");
        fs::create_dir_all(&retired_dir)?;
        let retired = CandidateGeneration::new(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "retired-previous",
        );
        retired.adopt(GState::Ready, "test")?;
        retired.transition(GState::Superseded, "test", None)?;
        retired.transition(GState::Retired, "test", None)?;
        let mut retired_entry = entry.clone();
        retired_entry.previous_candidate_relative =
            Some("_candidates/nlwiki/2026-03/retired-previous".to_string());
        assert!(
            reconcile_previous_generation(
                fixture.output.path(),
                &retired_entry,
                "later-publication",
            )
            .is_err()
        );

        let building_dir = fixture
            .output
            .path()
            .join("_candidates/nlwiki/2026-03/building-previous");
        fs::create_dir_all(&building_dir)?;
        crate::generation_lifecycle::begin(
            fixture.output.path(),
            "nlwiki",
            "2026-03",
            "building-previous",
        )
        .expect("building previous generation fixture should start");
        let mut building_entry = entry.clone();
        building_entry.previous_candidate_relative =
            Some("_candidates/nlwiki/2026-03/building-previous".to_string());
        assert!(
            reconcile_previous_generation(
                fixture.output.path(),
                &building_entry,
                "later-publication",
            )
            .is_err()
        );

        let mut building_selected = entry;
        building_selected.candidate_relative =
            "_candidates/nlwiki/2026-03/building-previous".to_string();
        assert!(
            reconcile_generation_as_published(
                fixture.output.path(),
                &building_selected,
                "later-publication",
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn later_committed_successor_reconciles_superseded_selection() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.ready_candidate("candidate-1")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "publish-1",
        )
        .expect("first publication should prepare");
        let site_root = TestDir::new()?;
        let site = site_root.path().join("site");
        let dist = site_root.path().join("dist");
        fs::create_dir_all(site.join("src"))?;
        fs::create_dir_all(site.join("data-build"))?;
        fs::create_dir_all(&dist)?;
        fs::write(site.join("src/index.md"), "# Site")?;
        fs::write(site.join("data-build/manifest.sh"), "true")?;
        fs::write(site.join("observablehq.config.js"), "export default {}")?;
        fs::write(site.join("package.json"), "{}")?;
        fs::write(site.join("site-footer.js"), "export const siteFooter = ''")?;
        fs::write(
            site_root.path().join("package.json"),
            "{\"workspaces\":[\"site\"]}",
        )
        .expect("site workspace should write");
        fs::write(site_root.path().join("package-lock.json"), "{}")?;
        fs::write(dist.join("index.html"), "published")?;
        crate::fingerprint::record_site(fixture.output.path(), &site, &dist)?;
        commit_ready_publication(fixture.data.path(), fixture.output.path(), "publish-1")?;

        fixture.ready_candidate("candidate-2")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "interrupted-publication",
        )
        .expect("interrupted publication should prepare");

        fixture.ready_candidate_from_current_generation("candidate-3")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "publish-3",
        )
        .expect("successor publication should prepare");
        crate::fingerprint::record_site(fixture.output.path(), &site, &dist)?;
        commit_ready_publication(fixture.data.path(), fixture.output.path(), "publish-3")?;

        atomic_json(
            &selection_path(fixture.output.path(), "later-no-op")?,
            &PublicationSelection {
                schema_version: 1,
                run_id: "later-no-op".to_string(),
                state: "no_op".to_string(),
                entries: Vec::new(),
            },
        )
        .expect("later terminal no-op journal should write");
        atomic_json(
            &selection_path(fixture.output.path(), "later-initial-commit")?,
            &PublicationSelection {
                schema_version: 1,
                run_id: "later-initial-commit".to_string(),
                state: "committed".to_string(),
                entries: vec![SelectionEntry {
                    wiki: "nlwiki".to_string(),
                    snapshot: "2026-03".to_string(),
                    candidate_relative: "_candidates/nlwiki/2026-03/candidate-3".to_string(),
                    previous_candidate_relative: None,
                    previous_snapshot: None,
                    backup_relative: None,
                    workload_profile: None,
                }],
            },
        )
        .expect("later committed journal without a predecessor should write");

        let audit = audit_publication_recovery(
            fixture.data.path(),
            fixture.output.path(),
            &dist,
            Some("interrupted-publication"),
        );
        assert_eq!(audit.transactions[0].evidence.live_candidate_matches, 0);
        let superseded_matches = audit.transactions[0].evidence.superseded_candidate_matches;
        assert_eq!(superseded_matches, 1);
        assert_eq!(
            audit.transactions[0].classification,
            PublicationRecoveryClassification::IncorporatedByLaterPublication
        );

        let recovered = recover_publication_transactions(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &dist,
            Some("interrupted-publication"),
            "recover-superseded",
        )
        .expect("superseded selection should recover");
        assert!(recovered.repaired);
        assert_eq!(
            recovered.transactions[0].classification,
            PublicationRecoveryClassification::Reconciled
        );
        assert_eq!(
            active_candidate_relative(fixture.output.path(), "nlwiki")?.as_deref(),
            Some("_candidates/nlwiki/2026-03/candidate-3")
        );
        assert_eq!(
            crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "candidate-3",
            )
            .expect("live successor state should load")
            .context("live successor state should exist")?
            .state,
            GState::Published
        );
        assert_eq!(
            crate::generation_lifecycle::load(
                fixture.output.path(),
                "nlwiki",
                "2026-03",
                "candidate-2",
            )
            .expect("rollback predecessor state should load")
            .context("rollback predecessor state should exist")?
            .state,
            GState::Superseded
        );
        let retained = fs::read_dir(fixture.output.path().join("_candidates/nlwiki/2026-03"))?
            .filter_map(std::result::Result::ok)
            .filter(|entry| entry.path().is_dir())
            .count();
        assert_eq!(retained, 2, "live successor plus one rollback must remain");
        assert!(
            !fixture
                .output
                .path()
                .join("_publication_transactions/interrupted-publication/backups/nlwiki")
                .exists()
        );

        let second = recover_publication_transactions(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            &dist,
            Some("interrupted-publication"),
            "recover-superseded-again",
        )
        .expect("repeated superseded recovery should be idempotent");
        assert!(!second.repaired);
        Ok(())
    }

    #[test]
    fn ambiguous_recovery_is_quarantined_without_deleting_evidence() -> Result<()> {
        let fixture = Fixture::new()?;
        let run_id = "ambiguous-publication";
        let path = selection_path(fixture.output.path(), run_id)?;
        fs::create_dir_all(path.parent().context("selection parent")?)?;
        fs::write(&path, "{truncated")?;

        let audit = audit_publication_recovery(
            fixture.data.path(),
            fixture.output.path(),
            fixture.output.path(),
            Some(run_id),
        );
        assert_eq!(
            audit.transactions[0].classification,
            PublicationRecoveryClassification::Ambiguous
        );
        assert!(
            recover_publication_transactions(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                fixture.output.path(),
                Some(run_id),
                "recover-ambiguous",
            )
            .is_err()
        );
        assert_eq!(fs::read_to_string(&path)?, "{truncated");
        assert!(
            fixture
                .output
                .path()
                .join("_quarantine/publication-recovery/ambiguous-publication/recovery.json")
                .is_file()
        );
        Ok(())
    }

    #[test]
    fn recovery_audit_discovers_transactions_and_rejects_invalid_evidence() -> Result<()> {
        let fixture = Fixture::new()?;
        let empty = audit_publication_recovery(
            fixture.data.path(),
            fixture.output.path(),
            fixture.output.path(),
            None,
        );
        assert!(empty.transactions.is_empty());

        let root = fixture.output.path().join("_publication_transactions");
        fs::create_dir_all(&root)?;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o000))?;
        let unreadable = audit_publication_recovery(
            fixture.data.path(),
            fixture.output.path(),
            fixture.output.path(),
            None,
        );
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755))?;
        assert_eq!(
            unreadable.transactions[0].classification,
            PublicationRecoveryClassification::Ambiguous
        );
        fs::create_dir_all(root.join("ignored-without-journal"))?;
        fs::write(root.join("ignored-file"), "not a transaction")?;
        let terminal_path = selection_path(fixture.output.path(), "terminal")?;
        atomic_json(
            &terminal_path,
            &PublicationSelection {
                schema_version: 1,
                run_id: "terminal".to_string(),
                state: "no_op".to_string(),
                entries: Vec::new(),
            },
        )
        .expect("terminal journal should write");
        let discovered = audit_publication_recovery(
            fixture.data.path(),
            fixture.output.path(),
            fixture.output.path(),
            None,
        );
        assert_eq!(discovered.transactions.len(), 1);
        assert_eq!(
            discovered.transactions[0].classification,
            PublicationRecoveryClassification::NoOp
        );

        let unsafe_run = audit_publication_transaction(
            fixture.data.path(),
            fixture.output.path(),
            fixture.output.path(),
            "unsafe/run",
        );
        assert_eq!(
            unsafe_run.classification,
            PublicationRecoveryClassification::Ambiguous
        );

        let mut invalid: PublicationSelection = read_json(&terminal_path)?;
        invalid.schema_version = 2;
        atomic_json(&terminal_path, &invalid)?;
        let invalid = audit_publication_transaction(
            fixture.data.path(),
            fixture.output.path(),
            fixture.output.path(),
            "terminal",
        );
        assert_eq!(
            invalid.classification,
            PublicationRecoveryClassification::Ambiguous
        );

        fixture.ready_candidate("candidate-audit")?;
        fs::remove_dir_all(fixture.output.path().join("nlwiki"))?;
        let selection = activate_ready_candidates(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "active-audit",
        )
        .expect("audit candidate should activate");
        assert!(selection.entries[0].backup_relative.is_none());
        let ambiguous = audit_publication_transaction(
            fixture.data.path(),
            fixture.output.path(),
            fixture.output.path(),
            "active-audit",
        );
        assert_eq!(
            ambiguous.classification,
            PublicationRecoveryClassification::Ambiguous
        );
        let mut missing_backup = selection.clone();
        missing_backup.entries[0].backup_relative =
            Some("_publication_transactions/active-audit/backups/nlwiki".to_string());
        atomic_json(
            &selection_path(fixture.output.path(), "active-audit")?,
            &missing_backup,
        )
        .expect("missing backup journal should write");
        let missing_backup_audit = audit_publication_transaction(
            fixture.data.path(),
            fixture.output.path(),
            fixture.output.path(),
            "active-audit",
        );
        assert!(!missing_backup_audit.evidence.backups_recoverable);
        fs::write(
            fixture
                .output
                .path()
                .join(&selection.entries[0].candidate_relative)
                .join("ready.json"),
            "invalid",
        )
        .expect("invalid ready receipt should write");
        let invalid_candidate = audit_publication_transaction(
            fixture.data.path(),
            fixture.output.path(),
            fixture.output.path(),
            "active-audit",
        );
        assert!(!invalid_candidate.evidence.candidate_artifacts_valid);

        let later_corrupt = selection_path(fixture.output.path(), "later-corrupt")?;
        fs::create_dir_all(later_corrupt.parent().context("later journal parent")?)?;
        fs::write(later_corrupt, "{truncated")?;
        fs::remove_file(fixture.output.path().join("nlwiki"))?;
        std::os::unix::fs::symlink(
            "_candidates/nlwiki/2026-03/unknown/nlwiki",
            fixture.output.path().join("nlwiki"),
        )
        .expect("unproven live candidate link should write");
        let broken_lineage = audit_publication_transaction(
            fixture.data.path(),
            fixture.output.path(),
            fixture.output.path(),
            "active-audit",
        );
        assert_eq!(
            broken_lineage.classification,
            PublicationRecoveryClassification::Ambiguous
        );
        assert!(
            broken_lineage
                .reasons
                .iter()
                .any(|reason| reason.contains("committed journal scan failed"))
        );

        let mut unsafe_candidate: PublicationSelection = read_json(&terminal_path)?;
        unsafe_candidate.schema_version = 1;
        unsafe_candidate.state = "selected".to_string();
        unsafe_candidate.entries.push(SelectionEntry {
            wiki: "nlwiki".to_string(),
            snapshot: "2026-03".to_string(),
            candidate_relative: "_candidates/nlwiki/2026-03/unsafe run".to_string(),
            previous_candidate_relative: None,
            previous_snapshot: None,
            backup_relative: None,
            workload_profile: None,
        });
        atomic_json(&terminal_path, &unsafe_candidate)?;
        assert_eq!(
            audit_publication_transaction(
                fixture.data.path(),
                fixture.output.path(),
                fixture.output.path(),
                "terminal",
            )
            .classification,
            PublicationRecoveryClassification::Ambiguous
        );

        let blocked_report = fixture.output.path().join("blocked-report");
        fs::create_dir(&blocked_report)?;
        assert!(
            write_publication_recovery_report(&blocked_report, &discovered).is_err(),
            "atomic report publication must propagate an unwritable target"
        );
        Ok(())
    }

    #[test]
    fn recovery_propagates_reconciliation_and_rollback_failures() -> Result<()> {
        let reconcile_fixture = Fixture::new()?;
        let (_site_root, dist) = reconcile_fixture.published_site("baseline")?;
        reconcile_fixture.ready_candidate("candidate")?;
        prepare_ready_publication(
            reconcile_fixture.data.path(),
            reconcile_fixture.output.path(),
            &reconcile_fixture.lifecycle_path,
            "interrupted",
        )
        .expect("reconciliation failure fixture should prepare");
        begin_selected_run(reconcile_fixture.output.path(), "later", &BTreeMap::new())?;
        crate::merge::merge_outputs(reconcile_fixture.output.path(), Some("later"))?;
        validate(
            reconcile_fixture.data.path(),
            reconcile_fixture.output.path(),
            &reconcile_fixture.lifecycle_path,
            "later",
        )
        .expect("later failure fixture should validate");
        crate::fingerprint::record_site(
            reconcile_fixture.output.path(),
            &_site_root.path().join("site"),
            &dist,
        )
        .expect("later failure fixture site should record");
        CandidateGeneration::new(
            reconcile_fixture.output.path(),
            "nlwiki",
            "2026-03",
            "candidate",
        )
        .transition(GState::Superseded, "injected invalid live state", None)?;
        assert!(
            recover_publication_transactions(
                reconcile_fixture.data.path(),
                reconcile_fixture.output.path(),
                &reconcile_fixture.lifecycle_path,
                &dist,
                Some("interrupted"),
                "failed-reconcile",
            )
            .is_err()
        );

        let retirement_fixture = Fixture::new()?;
        let (site_root, retirement_dist) = retirement_fixture.published_site("baseline")?;
        retirement_fixture.ready_candidate("candidate")?;
        prepare_ready_publication(
            retirement_fixture.data.path(),
            retirement_fixture.output.path(),
            &retirement_fixture.lifecycle_path,
            "interrupted",
        )
        .expect("retirement failure publication should prepare");
        begin_selected_run(retirement_fixture.output.path(), "later", &BTreeMap::new())?;
        crate::merge::merge_outputs(retirement_fixture.output.path(), Some("later"))?;
        validate(
            retirement_fixture.data.path(),
            retirement_fixture.output.path(),
            &retirement_fixture.lifecycle_path,
            "later",
        )
        .expect("retirement failure later gate should validate");
        crate::fingerprint::record_site(
            retirement_fixture.output.path(),
            &site_root.path().join("site"),
            &retirement_dist,
        )
        .expect("retirement failure later site should record");
        let blocked_snapshot = retirement_fixture
            .output
            .path()
            .join("_candidates/nlwiki/2025-01");
        fs::create_dir_all(&blocked_snapshot)?;
        fs::set_permissions(&blocked_snapshot, fs::Permissions::from_mode(0o000))?;
        let retirement_error = recover_publication_transactions(
            retirement_fixture.data.path(),
            retirement_fixture.output.path(),
            &retirement_fixture.lifecycle_path,
            &retirement_dist,
            Some("interrupted"),
            "failed-retirement",
        );
        fs::set_permissions(&blocked_snapshot, fs::Permissions::from_mode(0o755))?;
        assert!(retirement_error.is_err());

        let rollback_fixture = Fixture::new()?;
        let (_site_root, dist) = rollback_fixture.published_site("baseline")?;
        rollback_fixture.ready_candidate("candidate")?;
        activate_ready_candidates(
            rollback_fixture.data.path(),
            rollback_fixture.output.path(),
            &rollback_fixture.lifecycle_path,
            "interrupted",
        )
        .expect("rollback failure fixture should activate");
        fs::write(
            rollback_fixture.output.path().join("gdp.parquet"),
            "partial merge output",
        )
        .expect("rollback failure fixture should invalidate the prior gate");
        fs::write(&rollback_fixture.lifecycle_path, "invalid")?;
        assert!(
            recover_publication_transactions(
                rollback_fixture.data.path(),
                rollback_fixture.output.path(),
                &rollback_fixture.lifecycle_path,
                &dist,
                Some("interrupted"),
                "failed-rollback",
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn publication_gate_verify_accepts_a_later_standalone_run_id() -> Result<()> {
        // The on-demand wiki-econ-site Toolforge Job builds the site under its
        // own fresh run ID, independent of whichever wiki-econ-compute run
        // last validated the data. verify() must accept that: it only needs
        // context/candidate/receipt to agree with each other, not with the
        // run ID of the process calling verify.
        let fixture = Fixture::new()?;
        fixture.prepare("run-good")?;
        let validation = validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "run-good",
        );
        validation?;
        verify(fixture.output.path(), "a-later-standalone-site-run")?;

        let receipt: Value = read_json(&fixture.output.path().join(RECEIPT_FILE))?;
        assert_eq!(receipt["run_id"], "run-good");

        let receipt_path = fixture.output.path().join(RECEIPT_FILE);
        let mut mismatched_receipt = receipt.clone();
        mismatched_receipt["run_id"] = Value::String("some-other-run".to_string());
        atomic_json(&receipt_path, &mismatched_receipt)?;
        assert!(verify(fixture.output.path(), "a-later-standalone-site-run").is_err());
        atomic_json(&receipt_path, &receipt)?;
        Ok(())
    }

    #[test]
    fn publication_gate_verify_ignores_a_concurrent_unrelated_run_context() -> Result<()> {
        // wiki-econ-publish-ready stamps RUN_CONTEXT_FILE via begin_selected_run
        // the moment it starts, whether or not it ends up publishing anything
        // new (a no-op tick, or a run still mid-merge). An unrelated on-demand
        // wiki-econ-site verify() running at that moment must not fail just
        // because RUN_CONTEXT_FILE now points at that other, unfinished run.
        let fixture = Fixture::new()?;
        fixture.prepare("run-good")?;
        let validation = validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "run-good",
        );
        validation?;

        let concurrent_run = begin_selected_run(
            fixture.output.path(),
            "publish-ready-in-flight",
            &BTreeMap::new(),
        );
        concurrent_run?;

        verify(fixture.output.path(), "a-later-standalone-site-run")?;
        Ok(())
    }

    #[test]
    fn publication_gate_verify_accepts_a_receipt_built_by_an_older_commit() -> Result<()> {
        // A redeployed site binary is very often a newer build than whatever
        // commit last ran publication-validate. verify() must not require the
        // receipt's recorded generating_commit to equal this process's own
        // build commit; that provenance field is informational, not a gate.
        let fixture = Fixture::new()?;
        fixture.prepare("run-good")?;
        let validation = validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "run-good",
        );
        validation?;

        let receipt_path = fixture.output.path().join(RECEIPT_FILE);
        let mut receipt: Value = read_json(&receipt_path)?;
        receipt["provenance"]["generating_commit"] =
            Value::String("stale-compute-commit".to_string());
        atomic_json(&receipt_path, &receipt)?;

        verify(fixture.output.path(), "run-good")?;
        Ok(())
    }

    #[test]
    fn publication_state_is_optional_without_a_run_id_and_strict_with_one() -> Result<()> {
        let fixture = Fixture::new()?;
        begin_run(fixture.output.path(), None, &[], None)?;
        record_candidate(fixture.output.path(), None, &[])?;
        assert!(begin_run(fixture.output.path(), Some(" "), &[], None).is_err());

        begin_run(fixture.output.path(), Some("run-a"), &[], None)?;
        assert!(record_candidate(fixture.output.path(), Some("run-b"), &fixture.names()).is_err());
        let mut duplicate = fixture.names();
        duplicate.push(duplicate[0].clone());
        assert!(record_candidate(fixture.output.path(), Some("run-a"), &duplicate).is_err());
        Ok(())
    }

    #[test]
    fn publication_gate_rejects_stale_and_mutated_artifacts() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.prepare("run-stale")?;
        fs::write(fixture.output.path().join("unexpected.parquet"), b"stale")?;
        let stale = validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "run-stale",
        )
        .expect_err("stale root metric must fail");
        assert!(stale.to_string().contains("stale Parquet"));
        fs::remove_file(fixture.output.path().join("unexpected.parquet"))?;

        let manifest = fixture.output.path().join("manifest.json");
        fs::write(manifest, b"{\"changed\":true}")?;
        let changed = validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "run-stale",
        )
        .expect_err("artifact mutation must fail");
        assert!(changed.to_string().contains("changed after merge"));

        let wrong_default = Fixture::new()?;
        fs::write(
            wrong_default
                .output
                .path()
                .join("defaults_edit_variation.json"),
            b"{\"defaultWiki\":\"nlwiki\"}\n",
        )
        .expect("wrong-scope fixture should be writable");
        wrong_default.prepare("run-wrong-default")?;
        let error = validate(
            wrong_default.data.path(),
            wrong_default.output.path(),
            &wrong_default.lifecycle_path,
            "run-wrong-default",
        )
        .expect_err("a single-wiki dashboard default must fail publication");
        assert!(error.to_string().contains("all-wiki default scope"));
        Ok(())
    }

    #[test]
    fn contract_and_date_helpers_fail_closed() -> Result<()> {
        assert!(validate_date("2026-03-02", "week_start").is_ok());
        assert!(validate_date("2001", "period").is_ok());
        assert!(validate_date("2026-Q1", "period").is_ok());
        assert!(validate_date("0000", "period").is_err());
        assert!(validate_date("2026-Q5", "period").is_err());
        assert!(validate_date("2026-03", "year_month").is_ok());
        assert!(validate_date("bad", "year_month").is_err());
        let gdp = crate::metric_registry::MetricId::Gdp.definition();
        assert!(validate_metric_date_range(gdp, Some("2026-02"), Some("2026-03")).is_ok());
        assert!(validate_metric_date_range(gdp, Some("bad"), Some("2026-03")).is_err());
        assert!(validate_metric_date_range(gdp, None, None).is_ok());
        assert_eq!(snapshot_month_index("2026-03")?, 2026 * 12 + 3);
        assert!(snapshot_month_index("2026-13").is_err());
        assert!(validate_snapshot_cutoff("nlwiki", "2026-07", "2026-08").is_ok());
        assert!(validate_snapshot_cutoff("nlwiki", "2026-07", "2026-09").is_err());
        assert!(validate_snapshot_cutoff("nlwiki", "2026-07", "2026-04").is_err());
        assert!(validate_snapshot_cutoff("aawiki", "2026-11", "2026-02").is_ok());
        assert!(validate_snapshot_cutoff("aawiki", "2026-11", "2027-01").is_err());
        for (kind, dtype) in [
            (Kind::String, DataType::String),
            (Kind::I32, DataType::Int32),
            (Kind::I64, DataType::Int64),
            (Kind::U32, DataType::UInt32),
            (Kind::F64, DataType::Float64),
        ] {
            assert!(kind_matches(kind, &dtype));
        }
        assert!(!kind_matches(Kind::String, &DataType::Int64));

        let fixture = Fixture::new()?;
        let mut registry = load_lifecycle(&fixture.lifecycle_path)?;
        let invalid = DatasetContract {
            coverage: None,
            wikis: None,
            minimum_rows_per_wiki: 1,
            minimum_rows_by_wiki: BTreeMap::new(),
        };
        assert!(expected_wikis(&registry, &invalid).is_err());

        let explicit = DatasetContract {
            coverage: None,
            wikis: Some(BTreeSet::from(["nlwiki".to_string()])),
            minimum_rows_per_wiki: 1,
            minimum_rows_by_wiki: BTreeMap::from([("nlwiki".to_string(), 2)]),
        };
        assert_eq!(explicit.minimum_rows("nlwiki"), 2);
        assert_eq!(explicit.minimum_rows("frwiki"), 1);
        assert_eq!(
            expected_wikis(&registry, &explicit)?,
            BTreeSet::from(["nlwiki".to_string()])
        );
        registry.wikis.insert(
            "frwiki".to_string(),
            LifecycleWiki {
                publication: "published".to_string(),
                refresh: "paused".to_string(),
                imported_cutoff: Some("2026-03".to_string()),
                freshness_sla_days: None,
                retention: None,
            },
        );
        let frwiki_metrics = expected_metrics_for_wiki(&registry, "frwiki")?;
        assert!(frwiki_metrics.contains("gdp"));
        assert!(!frwiki_metrics.contains("patrol"));
        registry.publication_contract.datasets.insert(
            "gdp".to_string(),
            DatasetContract {
                coverage: None,
                wikis: None,
                minimum_rows_per_wiki: 1,
                minimum_rows_by_wiki: BTreeMap::new(),
            },
        );
        assert!(expected_metrics_for_wiki(&registry, "frwiki").is_err());
        Ok(())
    }

    #[test]
    fn lifecycle_load_backfills_missing_dataset_contracts_without_replacing_wikis() -> Result<()> {
        let fixture = Fixture::new()?;
        let mut stale_registry: Value = read_json(&fixture.lifecycle_path)?;
        let datasets = stale_registry["publication_contract"]["datasets"]
            .as_object_mut()
            .context("fixture datasets must be an object")?;
        assert!(datasets.remove("labor_cohort_activity").is_some());

        let stale_path = fixture
            .lifecycle
            .path()
            .join("lifecycle-without-cohort-contract.json");
        atomic_json(&stale_path, &stale_registry)?;

        let loaded = load_lifecycle(&stale_path)?;
        assert!(
            loaded
                .publication_contract
                .datasets
                .contains_key("labor_cohort_activity")
        );
        assert_eq!(
            loaded.wikis.keys().map(String::as_str).collect::<Vec<_>>(),
            ["nlwiki"]
        );

        stale_registry["publication_contract"]["datasets"]["unexpected_metric"] =
            json!({"coverage":"all_published","minimum_rows_per_wiki":1});
        atomic_json(&stale_path, &stale_registry)?;
        assert!(load_lifecycle(&stale_path).is_err());
        Ok(())
    }

    #[test]
    fn filesystem_and_schema_helpers_report_invalid_inputs() -> Result<()> {
        let temp = TestDir::new()?;
        let directory_target = temp.path().join("existing-dir");
        fs::create_dir(&directory_target)?;
        assert!(atomic_json(&directory_target, &json!({"ok": true})).is_err());
        assert!(artifact_record(&directory_target).is_err());

        let malformed = temp.path().join("malformed.json");
        fs::write(&malformed, b"{")?;
        assert!(read_json::<Value>(&malformed).is_err());
        assert!(artifact_record(&temp.path().join("missing")).is_err());

        let wrong_width = temp.path().join("wrong-width.parquet");
        write_single_i64(&wrong_width)?;
        assert!(validate_schema(&wrong_width, &METRICS[0]).is_err());

        let wrong_name = temp.path().join("wrong-name.parquet");
        let columns = vec![
            Column::new("cohort_year".into(), ["2026"]),
            Column::new("cohort_size".into(), [1_u32]),
            Column::new("reached_5".into(), [1_u32]),
            Column::new("reached_25".into(), [1_u32]),
            Column::new("reached_100".into(), [1_u32]),
            Column::new("not_wiki".into(), ["nlwiki"]),
        ];
        let mut frame = DataFrame::new(1, columns)?;
        ParquetWriter::new(File::create(&wrong_name)?).finish(&mut frame)?;
        assert!(validate_schema(&wrong_name, &METRICS[0]).is_err());

        let wrong_type = temp.path().join("wrong-type.parquet");
        let columns = vec![
            Column::new("cohort_year".into(), ["2026"]),
            Column::new("cohort_size".into(), [1_i64]),
            Column::new("reached_5".into(), [1_u32]),
            Column::new("reached_25".into(), [1_u32]),
            Column::new("reached_100".into(), [1_u32]),
            Column::new("wiki".into(), ["nlwiki"]),
        ];
        let mut frame = DataFrame::new_infer_height(columns)?;
        ParquetWriter::new(File::create(&wrong_type)?).finish(&mut frame)?;
        assert!(validate_schema(&wrong_type, &METRICS[0]).is_err());
        Ok(())
    }

    #[test]
    fn snapshot_validation_covers_paused_and_hidden_lifecycle_states() -> Result<()> {
        let registry = LifecycleRegistry {
            schema_version: 1,
            publication_contract: PublicationContract {
                datasets: BTreeMap::new(),
            },
            wikis: BTreeMap::from([
                (
                    "frwiki".to_string(),
                    LifecycleWiki {
                        publication: "published".to_string(),
                        refresh: "paused".to_string(),
                        imported_cutoff: Some("2026-03".to_string()),
                        freshness_sla_days: None,
                        retention: None,
                    },
                ),
                (
                    "hiddenwiki".to_string(),
                    LifecycleWiki {
                        publication: "hidden".to_string(),
                        refresh: "paused".to_string(),
                        imported_cutoff: None,
                        freshness_sla_days: None,
                        retention: None,
                    },
                ),
                (
                    "manualwiki".to_string(),
                    LifecycleWiki {
                        publication: "published".to_string(),
                        refresh: "manual".to_string(),
                        imported_cutoff: None,
                        freshness_sla_days: None,
                        retention: None,
                    },
                ),
            ]),
        };
        let context = RunContext {
            schema_version: 1,
            run_id: "paused".to_string(),
            started_at_unix: now_unix()?,
            refresh_wikis: BTreeSet::new(),
            requested_snapshot_version: None,
            requested_snapshot_versions: BTreeMap::new(),
        };
        let cutoffs = BTreeMap::from([
            ("frwiki".to_string(), "2026-03".to_string()),
            ("manualwiki".to_string(), "2026-03".to_string()),
        ]);
        let data = TestDir::new()?;
        assert!(validate_snapshots(data.path(), &registry, &context, &cutoffs, None)?.is_empty());
        assert!(
            validate_snapshots(data.path(), &registry, &context, &BTreeMap::new(), None).is_err()
        );

        let analytical =
            storage::snapshot_analytical_wiki_dir(data.path(), "manualwiki", "2026-03")?;
        let warehouse = storage::snapshot_warehouse_wiki_dir(data.path(), "manualwiki", "2026-03")?;
        fs::create_dir_all(analytical)?;
        fs::create_dir_all(warehouse)?;
        storage::publish_test_snapshot_pointer(data.path(), "manualwiki", "2026-03")?;
        let manual_context = RunContext {
            schema_version: 1,
            run_id: "manual".to_string(),
            started_at_unix: now_unix()?,
            refresh_wikis: BTreeSet::from(["manualwiki".to_string()]),
            requested_snapshot_version: Some("2026-03".to_string()),
            requested_snapshot_versions: BTreeMap::from([(
                "manualwiki".to_string(),
                "2026-03".to_string(),
            )]),
        };
        assert_eq!(
            validate_snapshots(data.path(), &registry, &manual_context, &cutoffs, None)?
                .get("manualwiki")
                .map(String::as_str),
            Some("2026-03")
        );
        let plan = crate::snapshot_plan::SnapshotPlan::resolve("manualwiki", "2026-03")?;
        let plan_path = plan.persist(data.path())?;
        let inventory_path = plan_path
            .parent()
            .context("snapshot plan parent")?
            .join("remote-inventory.json");
        fs::write(&inventory_path, b"{}")?;
        assert!(
            validate_snapshots(data.path(), &registry, &manual_context, &cutoffs, None).is_err()
        );

        let paused_context = RunContext {
            refresh_wikis: BTreeSet::from(["frwiki".to_string()]),
            ..manual_context
        };
        assert!(
            validate_snapshots(data.path(), &registry, &paused_context, &cutoffs, None).is_err()
        );
        Ok(())
    }

    #[test]
    fn gate_rejects_rows_labeled_as_another_wiki() -> Result<()> {
        let fixture = Fixture::new()?;
        let business = METRICS
            .iter()
            .find(|metric| metric.name == "business_funnel")
            .context("business metric")?;
        let path = fixture.output.path().join("nlwiki/business_funnel.parquet");
        assert_eq!(business.schema.len(), 6);
        let columns = vec![
            Column::new("cohort_year".into(), ["2026"]),
            Column::new("cohort_size".into(), [1_u32]),
            Column::new("reached_5".into(), [1_u32]),
            Column::new("reached_25".into(), [1_u32]),
            Column::new("reached_100".into(), [1_u32]),
            Column::new("wiki".into(), ["otherwiki"]),
        ];
        let mut frame = DataFrame::new(1, columns)?;
        ParquetWriter::new(File::create(path)?).finish(&mut frame)?;
        fixture.prepare("wrong-wiki")?;
        let error = validate(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "wrong-wiki",
        )
        .expect_err("wrong wiki labels must fail");
        assert!(error.to_string().contains("authoritative receipt"));
        Ok(())
    }

    #[test]
    fn phase_two_indexes_and_digest_are_fast_recoverable_and_fail_closed() -> Result<()> {
        let fixture = Fixture::new()?;
        let original_lifecycle: Value = read_json(&fixture.lifecycle_path)?;
        let mut paused_lifecycle = original_lifecycle.clone();
        paused_lifecycle["wikis"]["pausedwiki"] = json!({
            "publication": "published",
            "refresh": "paused"
        });
        atomic_json(&fixture.lifecycle_path, &paused_lifecycle)?;
        assert!(
            publication_noop_digest_for_site(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                false,
                Path::new("site"),
            )
            .expect("legacy publication digest should evaluate")
            .is_some()
        );
        atomic_json(&fixture.lifecycle_path, &original_lifecycle)?;
        fixture.ready_candidate("phase2-active")?;
        prepare_ready_publication(
            fixture.data.path(),
            fixture.output.path(),
            &fixture.lifecycle_path,
            "phase2-publish",
        )
        .expect("initial phase-two publication should prepare");
        commit_ready_publication(fixture.data.path(), fixture.output.path(), "phase2-publish")?;
        let index: ReadyCandidateIndex =
            read_json(&ready_index_path(fixture.output.path(), "nlwiki"))?;
        assert_eq!(index.schema_version, READY_INDEX_SCHEMA_VERSION);
        assert_eq!(
            index
                .newest_valid_ready
                .core_family_receipt_identities
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            vec!["activity_tiers", "lifecycle", "monthly", "page_week"]
        );
        assert_eq!(index.newest_valid_ready.patrol_receipt_identity.len(), 64);

        let started = Instant::now();
        assert!(
            publication_is_immediate_noop(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
            )
            .expect("matching publication digest should evaluate")
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(5));

        let gate_path = fixture.output.path().join(RECEIPT_FILE);
        let gate_bytes = fs::read(&gate_path)?;
        fs::write(&gate_path, b"{invalid")?;
        assert!(
            !publication_is_immediate_noop(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
            )
            .expect("invalid gate should produce a cache miss")
        );
        fs::write(&gate_path, &gate_bytes)?;

        let candidate_path = fixture.output.path().join(CANDIDATE_FILE);
        let candidate_bytes = fs::read(&candidate_path)?;
        fs::write(&candidate_path, b"{invalid")?;
        assert!(
            !publication_is_immediate_noop(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
            )
            .expect("invalid publication candidate should produce a cache miss")
        );
        fs::write(&candidate_path, &candidate_bytes)?;

        let artifact = fixture.output.path().join("gdp.parquet");
        let artifact_bytes = fs::read(&artifact)?;
        fs::remove_file(&artifact)?;
        assert!(
            !publication_is_immediate_noop(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
            )
            .expect("missing publication artifact should produce a cache miss")
        );
        fs::write(&artifact, artifact_bytes)?;

        fixture.ready_candidate_from_current_generation("phase2-newest")?;
        let index_path = ready_index_path(fixture.output.path(), "nlwiki");
        fs::write(&index_path, b"{invalid")?;
        let newest =
            indexed_latest_ready_candidate(fixture.data.path(), fixture.output.path(), "nlwiki")?
                .context("recovered ready index")?;
        assert_eq!(newest.0.run_id, "phase2-newest");
        assert!(
            publication_noop_digest(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                true,
            )
            .expect("newer indexed candidate should invalidate no-op")
            .is_none()
        );

        let mut lifecycle: Value = read_json(&fixture.lifecycle_path)?;
        lifecycle["wikis"]["hiddenwiki"] = json!({
            "publication": "hidden",
            "refresh": "manual"
        });
        atomic_json(&fixture.lifecycle_path, &lifecycle)?;
        assert!(
            publication_noop_digest_for_site(
                fixture.data.path(),
                fixture.output.path(),
                &fixture.lifecycle_path,
                false,
                Path::new("missing-site-directory"),
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn ready_index_publication_failures_remain_recoverable() -> Result<()> {
        let successful_rollback = Fixture::new()?;
        successful_rollback.ready_candidate("rollback-index-success")?;
        prepare_ready_publication(
            successful_rollback.data.path(),
            successful_rollback.output.path(),
            &successful_rollback.lifecycle_path,
            "rollback-index-success-publication",
        )
        .expect("successful rollback fixture should prepare");
        rollback_ready_publication(
            successful_rollback.data.path(),
            successful_rollback.output.path(),
            &successful_rollback.lifecycle_path,
            "rollback-index-success-publication",
        )
        .expect("successful rollback should refresh its ready index");
        assert!(ready_index_path(successful_rollback.output.path(), "nlwiki").is_file());

        let mark_fixture = Fixture::new()?;
        mark_fixture.ready_candidate("index-base")?;
        let mark_index = ready_index_path(mark_fixture.output.path(), "nlwiki");
        fs::remove_file(&mark_index)?;
        fs::create_dir(&mark_index)?;
        assert!(
            mark_fixture
                .ready_candidate_from_current_generation("index-write-failure")
                .is_err()
        );

        let rollback_fixture = Fixture::new()?;
        rollback_fixture.ready_candidate("rollback-index")?;
        prepare_ready_publication(
            rollback_fixture.data.path(),
            rollback_fixture.output.path(),
            &rollback_fixture.lifecycle_path,
            "rollback-index-publication",
        )
        .expect("rollback failure fixture should prepare");
        let rollback_index = ready_index_path(rollback_fixture.output.path(), "nlwiki");
        fs::remove_file(&rollback_index)?;
        fs::create_dir(&rollback_index)?;
        assert!(
            rollback_ready_publication(
                rollback_fixture.data.path(),
                rollback_fixture.output.path(),
                &rollback_fixture.lifecycle_path,
                "rollback-index-publication",
            )
            .is_err()
        );

        let commit_fixture = Fixture::new()?;
        commit_fixture.ready_candidate("commit-index")?;
        prepare_ready_publication(
            commit_fixture.data.path(),
            commit_fixture.output.path(),
            &commit_fixture.lifecycle_path,
            "commit-index-publication",
        )
        .expect("commit failure fixture should prepare");
        let commit_index = ready_index_path(commit_fixture.output.path(), "nlwiki");
        fs::remove_file(&commit_index)?;
        fs::create_dir(&commit_index)?;
        assert!(
            commit_ready_publication(
                commit_fixture.data.path(),
                commit_fixture.output.path(),
                "commit-index-publication",
            )
            .is_err()
        );
        Ok(())
    }
}
