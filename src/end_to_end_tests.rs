//! End-to-end pipeline integration test.
//!
//! Exercises ingest -> compute -> merge with a tiny in-process bz2 fixture.
//! Acts as the safety net for any refactor that touches per-metric numeric
//! outputs (in particular, the churn-accumulator consolidation in PR 4 of
//! the audit remediation plan). Snapshots are intentionally integer-only so
//! floating-point rate drift is excluded from the assertion surface; the
//! deterministic counts are what we care about.

use anyhow::Result;
use bzip2::Compression;
use bzip2::write::BzEncoder;
use polars::prelude::*;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;

use crate::test_support::{TestDir, init_test_tracing};
use crate::{canonical_month, compute, cross_snapshot, ingest, merge, schema, storage};

fn fixture_row(timestamp: &str, user_id: &str, revision_id: &str) -> String {
    let mut row = vec![String::new(); schema::COLUMNS.len()];
    for (name, value) in [
        ("wiki_db", "tinywiki"),
        ("event_entity", "revision"),
        ("event_type", "create"),
        ("event_timestamp", timestamp),
        ("event_user_id", user_id),
        ("event_user_text", "TestUser"),
        ("event_user_is_anonymous", "false"),
        ("event_user_is_temporary", "false"),
        ("event_user_registration_timestamp", "2023-01-01 00:00:00.0"),
        ("event_user_first_edit_timestamp", timestamp),
        ("page_id", "10"),
        ("page_title", "ExamplePage"),
        ("page_namespace", "0"),
        ("page_namespace_is_content", "true"),
        ("page_is_redirect", "false"),
        ("revision_id", revision_id),
        ("revision_parent_id", "0"),
        ("revision_minor_edit", "false"),
        ("revision_text_bytes", "1200"),
        ("revision_text_bytes_diff", "100"),
        ("revision_is_identity_reverted", "false"),
        ("revision_is_identity_revert", "false"),
    ] {
        let idx = schema::COLUMNS
            .iter()
            .position(|column| column == &name)
            .expect("fixture column should exist");
        row[idx] = value.to_string();
    }
    row.join("\t")
}

fn write_bz2(path: &Path, rows: &[String]) -> Result<()> {
    let file = File::create(path)?;
    let mut encoder = BzEncoder::new(file, Compression::best());
    for row in rows {
        encoder.write_all(row.as_bytes())?;
        encoder.write_all(b"\n")?;
    }
    encoder.finish()?;
    Ok(())
}

fn read_parquet(path: &Path) -> Result<DataFrame> {
    let path_string = path.to_string_lossy().to_string();
    LazyFrame::scan_parquet(path_string.as_str().into(), Default::default())?
        .collect()
        .map_err(Into::into)
}

#[test]
fn pipeline_ingests_computes_and_merges_a_tinywiki_fixture() -> Result<()> {
    init_test_tracing();
    let temp = TestDir::new()?;
    let data_dir = temp.path().join("data");
    let output_dir = temp.path().join("output");
    let raw_dir = data_dir.join("raw").join("tinywiki");
    fs::create_dir_all(&raw_dir)?;

    // Fixture: 4 revisions across 3 months, 3 distinct users.
    //   user 1: 2024-01 + 2024-02   (arrival 2024-01, departure 2024-02)
    //   user 2: 2024-01             (arrival 2024-01, departure 2024-01)
    //   user 3: 2024-03             (arrival 2024-03, departure 2024-03)
    let rows = vec![
        fixture_row("2024-01-15 12:00:00.0", "1", "100"),
        fixture_row("2024-01-20 09:30:00.0", "2", "101"),
        fixture_row("2024-02-15 18:00:00.0", "1", "102"),
        fixture_row("2024-03-10 06:00:00.0", "3", "103"),
    ];
    write_bz2(&raw_dir.join("tinywiki.tsv.bz2"), &rows)?;

    let analytical_paths = ingest::ingest_wiki("tinywiki", &data_dir)?;
    assert!(
        !analytical_paths.is_empty(),
        "ingest should produce at least one analytical parquet partition"
    );

    let marker_dir = storage::analytical_wiki_dir(&data_dir, "tinywiki").join("_markers");
    let markers: Vec<_> = fs::read_dir(&marker_dir)?
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.path()
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext == "done")
        })
        .collect();
    assert_eq!(markers.len(), 1, "exactly one ingest marker should exist");

    compute::compute_all("tinywiki", &data_dir, &output_dir)?;

    let wiki_output_dir = output_dir.join("tinywiki");
    for metric in [
        "labor_monthly",
        "labor_cohorts",
        "labor_cohort_activity",
        "labor_churn",
        "gdp",
        "gdp_user_type_share",
        "gdp_activity_tiers",
        "business_funnel",
        "inequality",
    ] {
        let path = wiki_output_dir.join(format!("{metric}.parquet"));
        assert!(path.exists(), "expected {} to exist", path.display());
        let df = read_parquet(&path)?;
        assert!(df.height() > 0, "metric {metric} should have rows");
        assert!(
            df.get_column_names()
                .iter()
                .any(|name| name.as_str() == "wiki"),
            "metric {metric} should carry a wiki column"
        );
    }

    // Snapshot integer-only counts that lock the numeric contract for the
    // pipeline. Refactors that drift any of these mean the new code is no
    // longer numerically equivalent to the old code.
    let labor_monthly = read_parquet(&wiki_output_dir.join("labor_monthly.parquet"))?;
    let registered_rows = labor_monthly
        .clone()
        .lazy()
        .filter(col("user_type").eq(lit("registered")))
        .filter(col("page_namespace").eq(lit(0_i32)))
        .sort(["year_month"], Default::default())
        .collect()?;
    let year_months: Vec<String> = registered_rows
        .column("year_month")?
        .str()?
        .iter()
        .map(|opt| opt.unwrap_or("").to_string())
        .collect();
    let unique_editors: Vec<u32> = registered_rows
        .column("unique_editors")?
        .u32()?
        .iter()
        .map(|opt| opt.unwrap_or(0))
        .collect();
    let editors_by_month: HashMap<String, u32> =
        year_months.into_iter().zip(unique_editors).collect();
    assert_eq!(editors_by_month.get("2024-01").copied(), Some(2));
    assert_eq!(editors_by_month.get("2024-02").copied(), Some(1));
    assert_eq!(editors_by_month.get("2024-03").copied(), Some(1));

    let labor_churn = read_parquet(&wiki_output_dir.join("labor_churn.parquet"))?;
    let monthly_churn = labor_churn
        .clone()
        .lazy()
        .filter(col("period_type").eq(lit("month")))
        .sort(["period"], Default::default())
        .collect()?;
    let periods: Vec<String> = monthly_churn
        .column("period")?
        .str()?
        .iter()
        .map(|opt| opt.unwrap_or("").to_string())
        .collect();
    let active: Vec<u32> = monthly_churn
        .column("active_editors")?
        .u32()?
        .iter()
        .map(|opt| opt.unwrap_or(0))
        .collect();
    let arrivals: Vec<u32> = monthly_churn
        .column("arrivals")?
        .u32()?
        .iter()
        .map(|opt| opt.unwrap_or(0))
        .collect();
    let departures: Vec<u32> = monthly_churn
        .column("departures")?
        .u32()?
        .iter()
        .map(|opt| opt.unwrap_or(0))
        .collect();
    let churn_by_month: HashMap<String, (u32, u32, u32)> = periods
        .into_iter()
        .zip(active)
        .zip(arrivals)
        .zip(departures)
        .map(|(((m, a), ar), d)| (m, (a, ar, d)))
        .collect();
    assert_eq!(churn_by_month.get("2024-01").copied(), Some((2, 2, 1)));
    assert_eq!(churn_by_month.get("2024-02").copied(), Some((1, 0, 1)));
    assert_eq!(churn_by_month.get("2024-03").copied(), Some((1, 1, 1)));

    // Supply the patrol metric normally produced by the patrol compute stage;
    // this fixture focuses on core ingest/compute, but merge now correctly
    // requires every dashboard input and generator to succeed.
    let mut patrol = DataFrame::new_infer_height(vec![
        Column::new("year_month".into(), ["2024-03"]),
        Column::new("wiki".into(), ["tinywiki"]),
        Column::new("page_namespace".into(), [0_i32]),
        Column::new("user_type".into(), ["registered"]),
        Column::new("total_patrols".into(), [1_i64]),
        Column::new("unique_patrollers".into(), [1_i32]),
        Column::new("patrol_new_pages".into(), [1_i64]),
        Column::new("patrol_diffs".into(), [0_i64]),
        Column::new("median_latency_hours".into(), [1_f64]),
        Column::new("p90_latency_hours".into(), [1_f64]),
        Column::new("patrolled_revisions".into(), [1_i64]),
        Column::new("autopatrolled_revisions".into(), [0_i64]),
        Column::new("total_revisions".into(), [1_i64]),
        Column::new("patrol_coverage_pct".into(), [100_f64]),
        Column::new("adjusted_coverage_pct".into(), [100_f64]),
        Column::new("top1_pct".into(), [100_f64]),
        Column::new("min_patrollers_50pct".into(), [1_i32]),
    ])?;
    ParquetWriter::new(File::create(output_dir.join("tinywiki/patrol.parquet"))?)
        .finish(&mut patrol)?;

    // Merge step combines per-wiki outputs and materializes every critical
    // dashboard JSON artifact before returning success.
    merge::merge_outputs(&output_dir, None)?;
    for metric in [
        "labor_monthly",
        "labor_churn",
        "gdp",
        "inequality",
        "business_funnel",
    ] {
        let merged = output_dir.join(format!("{metric}.parquet"));
        assert!(merged.exists(), "merged {metric} should exist");
        let df = read_parquet(&merged)?;
        let wiki_values: Vec<String> = df
            .column("wiki")?
            .str()?
            .iter()
            .map(|opt| opt.unwrap_or("").to_string())
            .collect();
        assert!(
            wiki_values.iter().any(|w| w == "tinywiki"),
            "merged {metric} should contain tinywiki rows"
        );
    }

    Ok(())
}

#[test]
fn snapshot_rollover_computes_only_the_new_generation() -> Result<()> {
    init_test_tracing();
    let temp = TestDir::new()?;
    let data_dir = temp.path().join("data");
    let output_dir = temp.path().join("output");
    let raw_dir = data_dir.join("raw").join("tinywiki");
    fs::create_dir_all(&raw_dir)?;

    let july_source = raw_dir.join("2026-07.tinywiki.all-time.tsv.bz2");
    write_bz2(
        &july_source,
        &[
            fixture_row("2023-12-15 12:00:00.0", "4", "99"),
            fixture_row("2024-01-01 12:00:00.0", "1", "100"),
            fixture_row("2024-01-31 12:00:00.0", "1", "101"),
            fixture_row("2024-02-01 12:00:00.0", "2", "102"),
        ],
    )?;
    ingest::ingest_wiki_snapshot("tinywiki", "2026-07", &data_dir)?;
    let july_manifest = storage::read_generation_manifest(&data_dir, "tinywiki", "2026-07")?;
    assert_eq!(july_manifest.schema_version, 3);
    assert!(july_manifest.compaction_manifest_path.is_some());
    assert!(
        july_manifest
            .fragments
            .iter()
            .all(|fragment| fragment.layer == storage::GenerationLayer::MetricInput),
        "new snapshot generations must contain only the qualified metric-input layer"
    );
    assert_eq!(
        storage::current_snapshot_version(&data_dir, "tinywiki")?.as_deref(),
        Some("2026-07")
    );
    let july_inventory_path = canonical_month::inventory_path(&data_dir, "tinywiki", "2026-07")?;
    let july_inventory_bytes = fs::read(&july_inventory_path)?;
    fs::write(&july_inventory_path, b"not json")?;
    assert!(canonical_month::ensure_snapshot_inventory(&data_dir, "tinywiki", "2026-07").is_err());
    fs::write(&july_inventory_path, &july_inventory_bytes)?;
    let july_inventory =
        canonical_month::ensure_snapshot_inventory(&data_dir, "tinywiki", "2026-07")?;
    let january_receipt_path =
        canonical_month::receipt_path(&data_dir, "tinywiki", "2026-07", "2024-01")?;
    let january_receipt_bytes = fs::read(&january_receipt_path)?;
    fs::write(&january_receipt_path, b"not json")?;
    assert!(canonical_month::ensure_snapshot_inventory(&data_dir, "tinywiki", "2026-07").is_err());
    fs::write(&january_receipt_path, january_receipt_bytes)?;
    assert_eq!(
        canonical_month::ensure_snapshot_inventory(&data_dir, "tinywiki", "2026-07")?,
        july_inventory
    );

    fs::remove_file(july_source)?;
    let august_source = raw_dir.join("2026-08.tinywiki.all-time.tsv.bz2");
    write_bz2(
        &august_source,
        &[
            fixture_row("2023-12-15 12:00:00.0", "4", "99"),
            fixture_row("2024-01-01 12:00:00.0", "1", "100"),
            fixture_row("2024-01-31 12:00:00.0", "1", "101"),
            fixture_row("2024-02-01 12:00:00.0", "2", "102"),
            fixture_row("2024-02-08 12:00:00.0", "2", "103"),
        ],
    )?;
    ingest::ingest_wiki_snapshot("tinywiki", "2026-08", &data_dir)?;

    assert_eq!(
        storage::current_snapshot_version(&data_dir, "tinywiki")?.as_deref(),
        Some("2026-08")
    );
    assert!(
        storage::snapshot_metric_input_wiki_dir(&data_dir, "tinywiki", "2026-07")?.exists(),
        "the previous generation remains available until publication succeeds"
    );
    compute::compute_all_for_snapshot("tinywiki", "2026-08", &data_dir, &output_dir)?;

    let weekly = read_parquet(&output_dir.join("tinywiki/page_weekly_edits.parquet"))?;
    let total_edits: u32 = weekly.column("edits")?.u32()?.into_no_null_iter().sum();
    assert_eq!(
        weekly.height(),
        4,
        "the week crossing January and February must be reconciled once"
    );
    assert_eq!(
        total_edits, 5,
        "July and August histories must not be added together"
    );

    let qualification_root = temp.path().join("cross-snapshot-qualification");
    let qualification_report = temp.path().join("cross-snapshot-report.json");
    let qualification = cross_snapshot::qualify(
        &data_dir,
        "tinywiki",
        "2026-07",
        "2026-08",
        &qualification_root,
        &qualification_report,
    )?;
    assert!(qualification.publication_eligible);
    assert_eq!(qualification.artifact_count, 10);
    assert_eq!(qualification.unchanged_months, ["2023-12", "2024-01"]);
    assert_eq!(qualification.changed_months, ["2024-02"]);
    assert!(qualification.removed_months.is_empty());
    assert_eq!(qualification.semantic_summaries.len(), 10);
    assert!(qualification.baseline_cache.rebuilt_artifacts > 0);
    assert!(
        qualification.candidate_cache.reused_artifacts >= 6,
        "the unchanged January stateless, editor-month, and weekly contributions should be reused"
    );
    assert!(qualification_report.is_file());
    assert!(cross_snapshot::production_cache(&data_dir, "tinywiki", "2026-08")?.is_some());
    assert_eq!(
        storage::current_snapshot_version(&data_dir, "tinywiki")?.as_deref(),
        Some("2026-08"),
        "qualification must not switch the selected generation"
    );

    let september_source = raw_dir.join("2026-09.tinywiki.all-time.tsv.bz2");
    write_bz2(
        &september_source,
        &[
            fixture_row("2023-12-15 12:00:00.0", "4", "99"),
            fixture_row("2024-01-01 12:00:00.0", "1", "100"),
            fixture_row("2024-01-31 12:00:00.0", "1", "101"),
            fixture_row("2024-02-01 12:00:00.0", "2", "102"),
            fixture_row("2024-02-08 12:00:00.0", "2", "103"),
        ],
    )?;
    ingest::ingest_wiki_snapshot("tinywiki", "2026-09", &data_dir)?;
    let identical_work = temp.path().join("identical-cross-snapshot-qualification");
    let identical_report = temp.path().join("identical-cross-snapshot-report.json");
    crate::run_with_ops(
        crate::Cli {
            data_dir: data_dir.clone(),
            output_dir: temp.path().join("unused-output"),
            run_id: None,
            command: crate::Commands::CrossSnapshotQualify {
                wiki: "tinywiki".to_string(),
                baseline_version: "2026-08".to_string(),
                candidate_version: "2026-09".to_string(),
                work_dir: identical_work,
                report: identical_report.clone(),
            },
        },
        &crate::RealOps,
    )?;
    let identical: cross_snapshot::QualificationReport =
        serde_json::from_slice(&fs::read(identical_report)?)?;
    assert_eq!(
        identical.unchanged_months,
        ["2023-12", "2024-01", "2024-02"]
    );
    assert!(identical.changed_months.is_empty());
    assert_eq!(
        identical.candidate_cache.rebuilt_artifacts, 0,
        "an identical logical snapshot should reuse every cached metric partition"
    );
    assert!(identical.candidate_cache.reused_artifacts >= 22);
    assert_eq!(
        storage::current_snapshot_version(&data_dir, "tinywiki")?.as_deref(),
        Some("2026-09")
    );

    let failed_work = temp.path().join("failed-cross-snapshot-qualification");
    let blocked_report = temp.path().join("blocked-cross-snapshot-report");
    fs::create_dir(&blocked_report)?;
    assert!(
        cross_snapshot::qualify(
            &data_dir,
            "tinywiki",
            "2026-08",
            "2026-09",
            &failed_work,
            &blocked_report,
        )
        .is_err()
    );
    assert!(failed_work.join("qualification-failed").is_file());
    assert!(
        cross_snapshot::production_cache(&data_dir, "tinywiki", "2026-09")?.is_none(),
        "a failed later qualification must withdraw production cache authorization"
    );
    assert_eq!(
        storage::current_snapshot_version(&data_dir, "tinywiki")?.as_deref(),
        Some("2026-09"),
        "failed qualification must leave the live generation untouched"
    );

    assert_eq!(
        storage::retire_inactive_snapshots(&data_dir, "tinywiki")?,
        6
    );
    assert!(!storage::snapshot_metric_input_wiki_dir(&data_dir, "tinywiki", "2026-07")?.exists());
    assert!(!storage::snapshot_metric_input_wiki_dir(&data_dir, "tinywiki", "2026-08")?.exists());
    assert!(storage::snapshot_metric_input_wiki_dir(&data_dir, "tinywiki", "2026-09")?.exists());
    Ok(())
}
