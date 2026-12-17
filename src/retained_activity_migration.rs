//! Receipt-backed activity-tier migration for retention-authorized candidates.

use anyhow::{Context, Result, ensure};
use polars::prelude::*;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::path::{Path, PathBuf};

use crate::{artifact_receipt, fingerprint, metric_registry::MetricFamily, storage};

const LEGACY_ACTIVITY_TIER_ALGORITHMS: [&str; 2] = [
    "activity-tiers-v6-streamed-period-aggregation-exclusive-user-type",
    "activity-tiers-v5-exclusive-period-user-type",
];
const ACTIVITY_TIER_MIGRATION_ID: &str =
    "retained-activity-tiers-v6-to-v7-null-unknown-reverted-edits-v1";
const ACTIVITY_TIER_OUTPUT_COLUMNS: [&str; 15] = [
    "year_month",
    "period",
    "period_start",
    "period_end",
    "period_type",
    "period_months",
    "user_type",
    "activity_tier",
    "tier_rank",
    "editors",
    "total_edits",
    "reverted_edits",
    "net_bytes",
    "gross_bytes",
    "wiki",
];
const LEGACY_LIFECYCLE_ALGORITHM: &str =
    "editor-lifecycle-v3-explicit-identified-registered-editors";
const LIFECYCLE_MIGRATION_ID: &str = "retained-lifecycle-v3-to-v4-period-months-v1";

/// Return true only when the retained lifecycle outputs carry the known v3
/// receipt and can be upgraded to the current v4 projection.
pub(crate) fn lifecycle_migration_required(
    wiki: &str,
    snapshot: &str,
    source_candidate_dir: &Path,
) -> Result<bool> {
    let receipt_path = family_receipt_path(source_candidate_dir, wiki, MetricFamily::Lifecycle);
    let outputs = family_outputs(source_candidate_dir, wiki, MetricFamily::Lifecycle);
    #[rustfmt::skip]
    let current = fingerprint::retained_outputs_reusable(&receipt_path, family_spec(wiki, snapshot, MetricFamily::Lifecycle, crate::compute::lifecycle::ALGORITHM_VERSION), &outputs)?;
    if current {
        return Ok(false);
    }
    #[rustfmt::skip]
    let legacy = fingerprint::retained_outputs_reusable(&receipt_path, family_spec(wiki, snapshot, MetricFamily::Lifecycle, LEGACY_LIFECYCLE_ALGORITHM), &outputs)?;
    ensure!(
        legacy,
        "retained candidate {wiki} has an outdated or invalid lifecycle family"
    );
    Ok(true)
}

fn family_receipt_path(candidate_dir: &Path, wiki: &str, family: MetricFamily) -> PathBuf {
    candidate_dir
        .join("_stages")
        .join("compute")
        .join(family.name())
        .join(format!("{wiki}.json"))
}

fn family_outputs(
    candidate_dir: &Path,
    wiki: &str,
    family: MetricFamily,
) -> Vec<fingerprint::TrackedPath> {
    family
        .metrics()
        .iter()
        .map(|metric| {
            fingerprint::TrackedPath::new(
                format!("output/{wiki}/{metric}.parquet"),
                candidate_dir.join(wiki).join(format!("{metric}.parquet")),
            )
        })
        .collect()
}

fn family_spec<'a>(
    wiki: &'a str,
    snapshot: &'a str,
    family: MetricFamily,
    algorithm_version: &'a str,
) -> fingerprint::StageSpec<'a> {
    #[rustfmt::skip]
    let stage = match family { MetricFamily::ActivityTiers => "compute_activity_tiers", MetricFamily::Lifecycle => "compute_lifecycle", _ => unreachable!("only retained activity and lifecycle migrations are supported") };
    fingerprint::StageSpec {
        stage,
        scope: wiki,
        selected_snapshot: Some(snapshot),
        algorithm_version,
    }
}

fn migration_inputs(
    wiki: &str,
    snapshot: &str,
    source_run_id: &str,
    source_candidate_dir: &Path,
    family: MetricFamily,
    source_algorithm: &str,
    migration_id: &str,
) -> Result<(Vec<fingerprint::TrackedPath>, String)> {
    let source_receipt_path = family_receipt_path(source_candidate_dir, wiki, family);
    let source_outputs = family_outputs(source_candidate_dir, wiki, family);
    #[rustfmt::skip]
    let source_reusable = fingerprint::retained_outputs_reusable(&source_receipt_path, family_spec(wiki, snapshot, family, source_algorithm), &source_outputs)?;
    #[rustfmt::skip]
    ensure!(source_reusable, "retained candidate {wiki} is not an authenticated {} candidate", family.name());
    let source_stage_receipt = fingerprint::read_receipt(&source_receipt_path)?;

    let mut migration_digest = Sha256::new();
    migration_digest.update(format!("{migration_id}\n").as_bytes());
    migration_digest.update(source_stage_receipt.fingerprint.as_bytes());
    let mut inputs = vec![fingerprint::TrackedPath::new(
        format!(
            "retained-candidate/{wiki}/{snapshot}/{source_run_id}/{}-stage-receipt",
            family.name()
        ),
        source_receipt_path,
    )];
    for metric in family.metrics() {
        let source_path = source_candidate_dir
            .join(wiki)
            .join(format!("{metric}.parquet"));
        let source_document = artifact_receipt::read(&source_path)?;
        #[rustfmt::skip]
        let source_document = artifact_receipt::verify(&source_path, &source_document.receipt.identity, Some(&source_document.receipt_sha256), artifact_receipt::VerificationMode::Fast)?;
        #[rustfmt::skip]
        ensure!(source_document.receipt.algorithm_version == source_algorithm, "retained candidate {wiki} {metric} artifact is not on the expected source algorithm");
        let (source_bytes, source_sha256) = storage::sha256_file(&source_path)?;
        ensure!(
            source_bytes == source_document.receipt.bytes
                && source_sha256 == source_document.receipt.artifact_sha256,
            "retained candidate {wiki} {metric} bytes do not match their source receipt"
        );
        migration_digest.update(source_document.receipt_sha256.as_bytes());
        inputs.push(fingerprint::TrackedPath::new(
            format!("retained-candidate/{wiki}/{snapshot}/{source_run_id}/{metric}.parquet"),
            source_path.clone(),
        ));
        inputs.push(fingerprint::TrackedPath::new(
            format!(
                "retained-candidate/{wiki}/{snapshot}/{source_run_id}/{metric}.parquet.receipt.json"
            ),
            artifact_receipt::sidecar_path(&source_path)?,
        ));
    }
    inputs.sort_by(|left, right| left.identity.cmp(&right.identity));
    Ok((inputs, hex::encode(migration_digest.finalize())))
}

pub(crate) fn activity_tier_migration_required(
    wiki: &str,
    snapshot: &str,
    source_candidate_dir: &Path,
) -> Result<bool> {
    let source_receipt_path =
        family_receipt_path(source_candidate_dir, wiki, MetricFamily::ActivityTiers);
    let outputs = family_outputs(source_candidate_dir, wiki, MetricFamily::ActivityTiers);
    #[rustfmt::skip]
    let current = fingerprint::retained_outputs_reusable(&source_receipt_path, family_spec(wiki, snapshot, MetricFamily::ActivityTiers, crate::compute::activity::ALGORITHM_VERSION), &outputs)?;
    if current {
        return Ok(false);
    }
    for algorithm in LEGACY_ACTIVITY_TIER_ALGORITHMS {
        #[rustfmt::skip]
        let legacy = fingerprint::retained_outputs_reusable(&source_receipt_path, family_spec(wiki, snapshot, MetricFamily::ActivityTiers, algorithm), &outputs)?;
        if legacy {
            return Ok(true);
        }
    }
    anyhow::bail!("retained candidate {wiki} has an outdated or invalid activity_tiers family")
}

pub(crate) fn stage_activity_tier_receipts(
    wiki: &str,
    snapshot: &str,
    source_run_id: &str,
    source_candidate_dir: &Path,
    staged_candidate_dir: &Path,
) -> Result<()> {
    let first_source = source_candidate_dir
        .join(wiki)
        .join("gdp_activity_tiers.parquet");
    let source_algorithm = artifact_receipt::read(&first_source)?
        .receipt
        .algorithm_version;
    ensure!(
        LEGACY_ACTIVITY_TIER_ALGORITHMS.contains(&source_algorithm.as_str()),
        "retained candidate {wiki} activity-tier source has an unsupported algorithm"
    );
    #[rustfmt::skip]
    let (inputs, migration_fingerprint) = migration_inputs(wiki, snapshot, source_run_id, source_candidate_dir, MetricFamily::ActivityTiers, &source_algorithm, ACTIVITY_TIER_MIGRATION_ID)?;
    for metric in MetricFamily::ActivityTiers.metrics() {
        let source_path = source_candidate_dir
            .join(wiki)
            .join(format!("{metric}.parquet"));
        let staged_path = staged_candidate_dir
            .join(wiki)
            .join(format!("{metric}.parquet"));
        let source_document = artifact_receipt::read(&source_path)?;
        let (staged_bytes, staged_sha256) = storage::sha256_file(&staged_path)?;
        ensure!(
            staged_bytes == source_document.receipt.bytes
                && staged_sha256 == source_document.receipt.artifact_sha256,
            "retained candidate {wiki} {metric} staging copy differs from its authenticated source"
        );
        let mut frame = ParquetReader::new(File::open(&staged_path)?).finish()?;
        if frame.column("reverted_edits").is_err() {
            let height = frame.height();
            let unknown_reverted_edits = vec![None::<u32>; height];
            frame.with_column(Column::new("reverted_edits".into(), unknown_reverted_edits))?;
        } else if frame.column("reverted_edits")?.u32()?.null_count() != frame.height() {
            return Err(anyhow::Error::msg(format!(
                "retained candidate {wiki} {metric} has unexpected precomputed reverted edits"
            )));
        }
        frame = frame.select(ACTIVITY_TIER_OUTPUT_COLUMNS)?;
        crate::compute::write_output(&mut frame, wiki, metric, staged_candidate_dir)?;
        #[rustfmt::skip]
        artifact_receipt::scan_and_write(&staged_path, &source_document.receipt.identity, crate::compute::activity::ALGORITHM_VERSION, &migration_fingerprint)?;
    }
    #[rustfmt::skip]
    fingerprint::record(&family_receipt_path(staged_candidate_dir, wiki, MetricFamily::ActivityTiers), family_spec(wiki, snapshot, MetricFamily::ActivityTiers, crate::compute::activity::ALGORITHM_VERSION), &inputs, &family_outputs(staged_candidate_dir, wiki, MetricFamily::ActivityTiers))?;
    #[rustfmt::skip]
    let current = fingerprint::retained_outputs_reusable(&family_receipt_path(staged_candidate_dir, wiki, MetricFamily::ActivityTiers), family_spec(wiki, snapshot, MetricFamily::ActivityTiers, crate::compute::activity::ALGORITHM_VERSION), &family_outputs(staged_candidate_dir, wiki, MetricFamily::ActivityTiers))?;
    #[rustfmt::skip]
    ensure!(current, "retained activity-tier migration for {wiki} did not produce a current v7 receipt");
    Ok(())
}

/// Rebind the lifecycle migration receipt inputs from its temporary staging
/// source to the authenticated retained candidate. The Parquet projection is
/// still verified independently by the lifecycle migration validator.
pub(crate) fn rebind_lifecycle_receipts(
    wiki: &str,
    snapshot: &str,
    source_run_id: &str,
    source_candidate_dir: &Path,
    target_candidate_dir: &Path,
) -> Result<()> {
    #[rustfmt::skip]
    let (inputs, migration_fingerprint) = migration_inputs(wiki, snapshot, source_run_id, source_candidate_dir, MetricFamily::Lifecycle, LEGACY_LIFECYCLE_ALGORITHM, LIFECYCLE_MIGRATION_ID)?;
    for metric in MetricFamily::Lifecycle.metrics() {
        let source_path = source_candidate_dir
            .join(wiki)
            .join(format!("{metric}.parquet"));
        let target_path = target_candidate_dir
            .join(wiki)
            .join(format!("{metric}.parquet"));
        let source_document = artifact_receipt::read(&source_path)?;
        #[rustfmt::skip]
        artifact_receipt::scan_and_write(&target_path, &source_document.receipt.identity, crate::compute::lifecycle::ALGORITHM_VERSION, &migration_fingerprint)?;
    }
    #[rustfmt::skip]
    fingerprint::record(&family_receipt_path(target_candidate_dir, wiki, MetricFamily::Lifecycle), family_spec(wiki, snapshot, MetricFamily::Lifecycle, crate::compute::lifecycle::ALGORITHM_VERSION), &inputs, &family_outputs(target_candidate_dir, wiki, MetricFamily::Lifecycle))?;
    #[rustfmt::skip]
    let current = fingerprint::retained_outputs_reusable(&family_receipt_path(target_candidate_dir, wiki, MetricFamily::Lifecycle), family_spec(wiki, snapshot, MetricFamily::Lifecycle, crate::compute::lifecycle::ALGORITHM_VERSION), &family_outputs(target_candidate_dir, wiki, MetricFamily::Lifecycle))?;
    #[rustfmt::skip]
    ensure!(current, "retained lifecycle migration for {wiki} lost its authenticated source receipt");
    Ok(())
}

pub(crate) fn validate_activity_tier_migration(
    wiki: &str,
    snapshot: &str,
    source_run_id: &str,
    source_candidate_dir: &Path,
    target_candidate_dir: &Path,
) -> Result<()> {
    let first_source = source_candidate_dir
        .join(wiki)
        .join("gdp_activity_tiers.parquet");
    let source_algorithm = artifact_receipt::read(&first_source)?
        .receipt
        .algorithm_version;
    ensure!(
        LEGACY_ACTIVITY_TIER_ALGORITHMS.contains(&source_algorithm.as_str()),
        "retained candidate {wiki} activity-tier source has an unsupported algorithm"
    );
    #[rustfmt::skip]
    let (expected_inputs, _) = migration_inputs(wiki, snapshot, source_run_id, source_candidate_dir, MetricFamily::ActivityTiers, &source_algorithm, ACTIVITY_TIER_MIGRATION_ID)?;
    let target_receipt_path =
        family_receipt_path(target_candidate_dir, wiki, MetricFamily::ActivityTiers);
    #[rustfmt::skip]
    let target_reusable = fingerprint::retained_outputs_reusable(&target_receipt_path, family_spec(wiki, snapshot, MetricFamily::ActivityTiers, crate::compute::activity::ALGORITHM_VERSION), &family_outputs(target_candidate_dir, wiki, MetricFamily::ActivityTiers))?;
    #[rustfmt::skip]
    ensure!(target_reusable, "retained candidate {wiki} activity-tier v7 receipt is invalid");
    let target_stage_receipt = fingerprint::read_receipt(&target_receipt_path)?;
    ensure!(
        target_stage_receipt.inputs.len() == expected_inputs.len(),
        "retained candidate {wiki} activity-tier migration has an incomplete source inventory"
    );
    for (record, input) in target_stage_receipt.inputs.iter().zip(&expected_inputs) {
        ensure!(
            record.identity == input.identity && fingerprint::artifact_matches(record, input)?,
            "retained candidate {wiki} activity-tier migration source evidence changed"
        );
    }

    for metric in MetricFamily::ActivityTiers.metrics() {
        let source_path = source_candidate_dir
            .join(wiki)
            .join(format!("{metric}.parquet"));
        let target_path = target_candidate_dir
            .join(wiki)
            .join(format!("{metric}.parquet"));
        let source_document = artifact_receipt::read(&source_path)?;
        let target_document = artifact_receipt::read(&target_path)?;
        #[rustfmt::skip]
        let source_document = artifact_receipt::verify(&source_path, &source_document.receipt.identity, Some(&source_document.receipt_sha256), artifact_receipt::VerificationMode::Fast)?;
        #[rustfmt::skip]
        let target_document = artifact_receipt::verify(&target_path, &target_document.receipt.identity, Some(&target_document.receipt_sha256), artifact_receipt::VerificationMode::Fast)?;
        let source = source_document.receipt;
        let target = target_document.receipt;
        ensure!(
            LEGACY_ACTIVITY_TIER_ALGORITHMS.contains(&source.algorithm_version.as_str())
                && target.algorithm_version == crate::compute::activity::ALGORITHM_VERSION
                && source.identity == target.identity
                && source.rows == target.rows
                && source.minimum_date == target.minimum_date
                && source.maximum_date == target.maximum_date
                && source.conservation_totals == target.conservation_totals
                && source.minimum_wiki == target.minimum_wiki
                && source.maximum_wiki == target.maximum_wiki
                && source.ordering_contract == target.ordering_contract,
            "retained candidate {wiki} {metric} changed during activity-tier receipt migration"
        );
        let source_frame = ParquetReader::new(File::open(&source_path)?).finish()?;
        let target_frame = ParquetReader::new(File::open(&target_path)?).finish()?;
        if let Ok(reverted_edits) = source_frame.column("reverted_edits") {
            ensure!(
                reverted_edits.u32()?.null_count() == source_frame.height(),
                "retained candidate {wiki} {metric} legacy reverted edits must be unknown"
            );
        }
        ensure!(
            target_frame.height() == source_frame.height()
                && target_frame.column("reverted_edits")?.u32()?.null_count()
                    == target_frame.height(),
            "retained candidate {wiki} {metric} migration must mark historical reverted edits unknown"
        );
        let source_names = source_frame
            .get_column_names()
            .iter()
            .filter(|name| name.as_str() != "reverted_edits")
            .map(ToString::to_string)
            .collect::<Vec<_>>();
        let target_names = target_frame
            .get_column_names()
            .iter()
            .filter(|name| name.as_str() != "reverted_edits")
            .map(ToString::to_string)
            .collect::<Vec<_>>();
        ensure!(
            source_names == target_names
                && target_frame.column("reverted_edits")?.dtype() == &DataType::UInt32,
            "retained candidate {wiki} {metric} migration changed the activity-tier schema unexpectedly"
        );
        let source_columns = source_frame
            .columns()
            .iter()
            .filter(|column| column.name().as_str() != "reverted_edits")
            .cloned()
            .collect::<Vec<_>>();
        let target_columns = target_frame
            .columns()
            .iter()
            .filter(|column| column.name().as_str() != "reverted_edits")
            .cloned()
            .collect::<Vec<_>>();
        ensure!(
            DataFrame::new_infer_height(source_columns)?
                .equals_missing(&DataFrame::new_infer_height(target_columns)?),
            "retained candidate {wiki} {metric} migration changed existing activity-tier values"
        );
    }
    Ok(())
}

pub(crate) struct TemporaryCandidateDirectory {
    path: PathBuf,
}

impl TemporaryCandidateDirectory {
    pub(crate) fn create(path: PathBuf) -> Result<Self> {
        std::fs::create_dir(&path).with_context(|| {
            format!(
                "failed to create retained migration staging directory {}",
                path.display()
            )
        })?;
        Ok(Self { path })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TemporaryCandidateDirectory {
    fn drop(&mut self) {
        let Ok(metadata) = std::fs::symlink_metadata(&self.path) else {
            return;
        };
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return;
        }
        if let Err(error) = std::fs::remove_dir_all(&self.path) {
            tracing::warn!(path = %self.path.display(), %error, "failed to remove temporary retained migration source");
        } else if let Some(parent) = self.path.parent()
            && let Ok(directory) = std::fs::File::open(parent)
        {
            let _ = directory.sync_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDir;

    #[test]
    fn activity_tier_migration_rejects_missing_receipts() -> Result<()> {
        let root = TestDir::new()?;
        let error = activity_tier_migration_required("nlwiki", "2025-12", root.path())
            .expect_err("missing activity-tier receipts should fail closed");
        assert!(
            error
                .to_string()
                .contains("outdated or invalid activity_tiers family")
        );
        Ok(())
    }

    #[test]
    fn retained_v6_activity_tiers_migrate_with_unknown_revert_counts() -> Result<()> {
        let root = TestDir::new()?;
        let source = root.path().join("source");
        let staged = root.path().join("staged");
        for candidate in [&source, &staged] {
            std::fs::create_dir_all(candidate.join("nlwiki"))?;
            std::fs::create_dir_all(
                candidate
                    .join("_stages")
                    .join("compute")
                    .join("activity_tiers"),
            )?;
        }

        let source_path = source.join("nlwiki/gdp_activity_tiers.parquet");
        let mut frame = DataFrame::new(
            1,
            vec![
                Column::new("year_month".into(), vec!["2025-01"]),
                Column::new("period".into(), vec!["2025"]),
                Column::new("period_start".into(), vec!["2025-01"]),
                Column::new("period_end".into(), vec!["2025-12"]),
                Column::new("period_type".into(), vec!["year"]),
                Column::new("period_months".into(), vec![12_u32]),
                Column::new("user_type".into(), vec!["registered"]),
                Column::new("activity_tier".into(), vec!["1-12 edits"]),
                Column::new("tier_rank".into(), vec![0_u32]),
                Column::new("editors".into(), vec![1_u32]),
                Column::new("total_edits".into(), vec![5_u32]),
                Column::new("net_bytes".into(), vec![12_i64]),
                Column::new("gross_bytes".into(), vec![14_i64]),
                Column::new("wiki".into(), vec!["nlwiki"]),
            ],
        )?;
        ParquetWriter::new(File::create(&source_path)?).finish(&mut frame)?;
        artifact_receipt::scan_and_write(
            &source_path,
            "output/nlwiki/gdp_activity_tiers.parquet",
            LEGACY_ACTIVITY_TIER_ALGORITHMS[0],
            "retained-activity-tier-source",
        )?;
        fingerprint::record(
            &family_receipt_path(&source, "nlwiki", MetricFamily::ActivityTiers),
            family_spec(
                "nlwiki",
                "2025-12",
                MetricFamily::ActivityTiers,
                LEGACY_ACTIVITY_TIER_ALGORITHMS[0],
            ),
            &[],
            &family_outputs(&source, "nlwiki", MetricFamily::ActivityTiers),
        )?;
        let staged_path = staged.join("nlwiki/gdp_activity_tiers.parquet");
        std::fs::copy(&source_path, &staged_path)?;
        std::fs::copy(
            artifact_receipt::sidecar_path(&source_path)?,
            artifact_receipt::sidecar_path(&staged_path)?,
        )?;

        assert!(activity_tier_migration_required(
            "nlwiki", "2025-12", &source
        )?);
        stage_activity_tier_receipts("nlwiki", "2025-12", "source-run", &source, &staged)?;
        validate_activity_tier_migration("nlwiki", "2025-12", "source-run", &source, &staged)?;

        let migrated = ParquetReader::new(File::open(&staged_path)?).finish()?;
        assert_eq!(migrated.column("total_edits")?.u32()?.get(0), Some(5));
        assert_eq!(migrated.column("reverted_edits")?.u32()?.get(0), None);

        let mut source_with_nulls = ParquetReader::new(File::open(&source_path)?).finish()?;
        source_with_nulls.with_column(Column::new("reverted_edits".into(), vec![None::<u32>]))?;
        ParquetWriter::new(File::create(&source_path)?).finish(&mut source_with_nulls)?;
        artifact_receipt::scan_and_write(
            &source_path,
            "output/nlwiki/gdp_activity_tiers.parquet",
            LEGACY_ACTIVITY_TIER_ALGORITHMS[0],
            "retained-activity-tier-source",
        )?;
        fingerprint::record(
            &family_receipt_path(&source, "nlwiki", MetricFamily::ActivityTiers),
            family_spec(
                "nlwiki",
                "2025-12",
                MetricFamily::ActivityTiers,
                LEGACY_ACTIVITY_TIER_ALGORITHMS[0],
            ),
            &[],
            &family_outputs(&source, "nlwiki", MetricFamily::ActivityTiers),
        )?;
        std::fs::copy(&source_path, &staged_path)?;
        std::fs::copy(
            artifact_receipt::sidecar_path(&source_path)?,
            artifact_receipt::sidecar_path(&staged_path)?,
        )?;
        stage_activity_tier_receipts("nlwiki", "2025-12", "source-run", &source, &staged)?;
        validate_activity_tier_migration("nlwiki", "2025-12", "source-run", &source, &staged)?;

        let mut source_with_reverts = ParquetReader::new(File::open(&source_path)?).finish()?;
        source_with_reverts.with_column(Column::new("reverted_edits".into(), vec![Some(1_u32)]))?;
        ParquetWriter::new(File::create(&source_path)?).finish(&mut source_with_reverts)?;
        artifact_receipt::scan_and_write(
            &source_path,
            "output/nlwiki/gdp_activity_tiers.parquet",
            LEGACY_ACTIVITY_TIER_ALGORITHMS[0],
            "retained-activity-tier-source",
        )?;
        fingerprint::record(
            &family_receipt_path(&source, "nlwiki", MetricFamily::ActivityTiers),
            family_spec(
                "nlwiki",
                "2025-12",
                MetricFamily::ActivityTiers,
                LEGACY_ACTIVITY_TIER_ALGORITHMS[0],
            ),
            &[],
            &family_outputs(&source, "nlwiki", MetricFamily::ActivityTiers),
        )?;
        std::fs::copy(&source_path, &staged_path)?;
        std::fs::copy(
            artifact_receipt::sidecar_path(&source_path)?,
            artifact_receipt::sidecar_path(&staged_path)?,
        )?;
        let error =
            stage_activity_tier_receipts("nlwiki", "2025-12", "source-run", &source, &staged)
                .expect_err("legacy candidates with precomputed revert counts must be rejected");
        assert!(
            error
                .to_string()
                .contains("unexpected precomputed reverted edits")
        );
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod temporary_candidate_directory_tests {
    use super::*;
    use crate::test_support::TestDir;
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};

    #[test]
    fn temporary_candidate_directory_fails_closed_during_cleanup() -> Result<()> {
        let root = TestDir::new()?;
        let missing_parent = root.path().join("missing-parent").join("staging");
        assert!(TemporaryCandidateDirectory::create(missing_parent).is_err());

        let vanished_path = root.path().join("vanished");
        let vanished = TemporaryCandidateDirectory::create(vanished_path.clone())?;
        fs::remove_dir(&vanished_path)?;
        drop(vanished);

        let file_path = root.path().join("not-a-directory");
        fs::write(&file_path, b"retained")?;
        drop(TemporaryCandidateDirectory {
            path: file_path.clone(),
        });
        assert!(file_path.is_file());
        fs::remove_file(&file_path)?;

        let symlink_path = root.path().join("staging-link");
        let target_path = root.path().join("staging-target");
        let staged = TemporaryCandidateDirectory::create(symlink_path.clone())?;
        fs::rename(&symlink_path, &target_path)?;
        symlink(&target_path, &symlink_path)?;
        drop(staged);
        assert!(target_path.is_dir());
        fs::remove_file(&symlink_path)?;
        fs::remove_dir(&target_path)?;

        let locked_parent = root.path().join("locked-parent");
        fs::create_dir(&locked_parent)?;
        let locked_path = locked_parent.join("staging");
        let locked = TemporaryCandidateDirectory::create(locked_path.clone())?;
        fs::set_permissions(&locked_parent, fs::Permissions::from_mode(0o555))?;
        drop(locked);
        fs::set_permissions(&locked_parent, fs::Permissions::from_mode(0o755))?;
        assert!(locked_path.is_dir());
        fs::remove_dir_all(locked_parent)?;
        Ok(())
    }
}
