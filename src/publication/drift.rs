use super::{
    BTreeMap, DataFrame, FamilyPublicationProof, File, ParquetReader, Path, PreparedArtifact,
    ReadyCandidateReference, Result, SerReader, WikiPublicationProof, ensure, prepared_metric_name,
};
use crate::{metric_registry::MetricFamily, storage};

/// Larger files are not read again to compare them. They count as changed.
const MAX_COMPARED_BYTES: u64 = 64 << 20;

/// Read an artifact again, if it still is the proven file.
fn table(output_dir: &Path, proof: &WikiPublicationProof, metric: &str) -> Result<DataFrame> {
    let artifact = &proof.artifacts[metric];
    ensure!(artifact.bytes <= MAX_COMPARED_BYTES, "too large to compare");
    let candidate = output_dir.join(&proof.candidate_relative);
    let path = candidate.join(&artifact.path);
    let (_, sha256) = storage::sha256_file(&path)?;
    ensure!(sha256 == artifact.sha256, "not the proven file");
    Ok(ParquetReader::new(File::open(path)?).finish()?)
}

/// Whether both files hold the same table. The way in which a file is written may
/// change without any change of its values.
fn same_values(
    output_dir: &Path,
    old: &WikiPublicationProof,
    new: &WikiPublicationProof,
    metric: &str,
) -> bool {
    let tables =
        table(output_dir, old, metric).and_then(|old| Ok((old, table(output_dir, new, metric)?)));
    tables.is_ok_and(|(old, new)| old.schema() == new.schema() && old.equals_missing(&new))
}

// Stage receipts include run metadata. A rebuild may have new receipts for
// validated output files with identical values. Require the complete family on both sides.
fn same_outputs(
    output_dir: &Path,
    old: &WikiPublicationProof,
    new: &WikiPublicationProof,
    family: &str,
) -> bool {
    if old.ready_receipt_sha256 == new.ready_receipt_sha256
        || old.ready_receipt_sha256.len() != 64
        || new.ready_receipt_sha256.len() != 64
    {
        return false;
    }
    MetricFamily::ALL
        .into_iter()
        .find(|f| f.name() == family)
        .is_some_and(|f| {
            f.metrics().iter().all(|&metric| {
                let Some((a, b)) = old.artifacts.get(metric).zip(new.artifacts.get(metric)) else {
                    return false;
                };
                a.sha256.len() == 64
                    && a.path == b.path
                    && a.rows == b.rows
                    && if a.sha256 == b.sha256 {
                        a.bytes == b.bytes
                    } else {
                        same_values(output_dir, old, new, metric)
                    }
            })
        })
}

pub(super) fn stable_version_value_drift_messages(
    output_dir: &Path,
    current: &BTreeMap<String, WikiPublicationProof>,
    previous: Option<&BTreeMap<String, WikiPublicationProof>>,
) -> Vec<String> {
    let Some(previous) = previous else {
        return Vec::new();
    };
    let mut messages = Vec::new();
    for (wiki, proof) in current {
        let Some(previous_proof) = previous.get(wiki) else {
            continue;
        };
        if previous_proof.snapshot != proof.snapshot {
            continue;
        }
        for (family, family_proof) in &proof.families {
            let Some(previous_family) = previous_proof.families.get(family) else {
                continue;
            };
            if previous_family.algorithm_version == family_proof.algorithm_version
                && previous_family.receipt_identity != family_proof.receipt_identity
                && !same_outputs(output_dir, previous_proof, proof, family)
                && !previous_proof.matches_retained_family(
                    &proof.ready_receipt_sha256,
                    family,
                    &family_proof.receipt_identity,
                )
            {
                messages.push(format!(
                    "{wiki}/{family} snapshot {} changed its value fingerprint from {} to {} while algorithm_version {} remained stable; bump the algorithm version before publishing",
                    proof.snapshot,
                    previous_family.receipt_identity,
                    family_proof.receipt_identity,
                    family_proof.algorithm_version,
                ));
            }
        }
    }
    messages.sort();
    messages
}

pub(super) fn record_candidate_fingerprint_drift(
    output_dir: &Path,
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
                output_dir,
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

#[test]
fn rebuilt_family_requires_every_verified_output() {
    let root = Path::new("");
    let mut old = WikiPublicationProof {
        snapshot: "2026-11".into(),
        candidate_run_id: "first".into(),
        candidate_relative: "_candidates/first".into(),
        ready_receipt_sha256: "a".repeat(64),
        retention_source_ready_sha256: None,
        families: BTreeMap::new(),
        artifacts: BTreeMap::new(),
        quality_signals: None,
    };
    for &metric in MetricFamily::Monthly.metrics() {
        old.artifacts.insert(
            metric.into(),
            PreparedArtifact {
                path: format!("afwiki/{metric}.parquet"),
                bytes: 42,
                rows: 1,
                sha256: "b".repeat(64),
                receipt_identity: metric.into(),
                receipt_sha256: "c".repeat(64),
            },
        );
    }
    let mut new = old.clone();
    assert!(!same_outputs(root, &old, &new, "monthly"));
    new.ready_receipt_sha256 = "d".repeat(64);
    assert!(same_outputs(root, &old, &new, "monthly"));
    new.ready_receipt_sha256.clear();
    assert!(!same_outputs(root, &old, &new, "monthly"));
    std::mem::swap(&mut old, &mut new);
    assert!(!same_outputs(root, &old, &new, "monthly"));
    old.ready_receipt_sha256 = "d".repeat(64);
    assert!(!same_outputs(root, &old, &new, "patrol"));
    new.artifacts.get_mut("gdp").unwrap().sha256 = "e".repeat(64);
    assert!(!same_outputs(root, &old, &new, "monthly"));
    new.artifacts.remove("gdp");
    assert!(!same_outputs(root, &old, &new, "monthly"));
}

#[test]
fn a_file_written_in_another_way_has_the_same_values() -> Result<()> {
    use super::{IntoColumn, NamedFrom, ParquetCompression, ParquetWriter, Series};
    let root = crate::test_support::TestDir::new()?;
    let write = |run: &str, last: Option<f64>, compression| -> Result<WikiPublicationProof> {
        let values = Series::new("share".into(), [Some(0.5), None, last]).into_column();
        let path = root.path().join(run).join("afwiki/patrol.parquet");
        std::fs::create_dir_all(path.parent().expect("a folder"))?;
        let writer = ParquetWriter::new(File::create(&path)?).with_compression(compression);
        writer.finish(&mut DataFrame::new_infer_height(vec![values])?)?;
        let (bytes, sha256) = storage::sha256_file(&path)?;
        let artifact = PreparedArtifact {
            path: "afwiki/patrol.parquet".into(),
            bytes,
            rows: 3,
            receipt_identity: "patrol".into(),
            receipt_sha256: sha256.clone(),
            sha256: sha256.clone(),
        };
        Ok(WikiPublicationProof {
            snapshot: "2026-11".into(),
            candidate_run_id: run.into(),
            candidate_relative: run.into(),
            ready_receipt_sha256: sha256,
            retention_source_ready_sha256: None,
            families: BTreeMap::new(),
            artifacts: BTreeMap::from([("patrol".into(), artifact)]),
            quality_signals: None,
        })
    };
    let old = write("old", Some(0.25), ParquetCompression::Uncompressed)?;
    let mut new = write("new", Some(0.25), ParquetCompression::Snappy)?;
    let other = write("other", Some(0.75), ParquetCompression::Snappy)?;
    assert_ne!(old.ready_receipt_sha256, new.ready_receipt_sha256);
    assert!(same_outputs(root.path(), &old, &new, "patrol"));
    assert!(!same_outputs(root.path(), &old, &other, "patrol"));

    new.artifacts.get_mut("patrol").expect("patrol").bytes = MAX_COMPARED_BYTES + 1;
    assert!(!same_outputs(root.path(), &old, &new, "patrol"));
    std::fs::write(root.path().join("other/afwiki/patrol.parquet"), "changed")?;
    assert!(!same_outputs(root.path(), &old, &other, "patrol"));
    Ok(())
}
