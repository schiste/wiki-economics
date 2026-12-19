use super::{BTreeMap, WikiPublicationProof};
use crate::metric_registry::MetricFamily;

// Stage receipts include run metadata. A rebuild may have new receipts for
// identical validated output files. Require the complete family on both sides.
fn same_outputs(old: &WikiPublicationProof, new: &WikiPublicationProof, family: &str) -> bool {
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
                    && a.sha256 == b.sha256
                    && a.path == b.path
                    && a.bytes == b.bytes
                    && a.rows == b.rows
            })
        })
}

pub(super) fn stable_version_value_drift_messages(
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
                && !same_outputs(previous_proof, proof, family)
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

#[test]
fn rebuilt_family_requires_every_verified_output() {
    use super::PreparedArtifact;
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
    assert!(!same_outputs(&old, &new, "monthly"));
    new.ready_receipt_sha256 = "d".repeat(64);
    assert!(same_outputs(&old, &new, "monthly"));
    new.ready_receipt_sha256.clear();
    assert!(!same_outputs(&old, &new, "monthly"));
    std::mem::swap(&mut old, &mut new);
    assert!(!same_outputs(&old, &new, "monthly"));
    old.ready_receipt_sha256 = "d".repeat(64);
    assert!(!same_outputs(&old, &new, "patrol"));
    new.artifacts.get_mut("gdp").unwrap().sha256 = "e".repeat(64);
    assert!(!same_outputs(&old, &new, "monthly"));
    new.artifacts.remove("gdp");
    assert!(!same_outputs(&old, &new, "monthly"));
}
