use anyhow::{Context, Result, bail, ensure};
use chrono::{Duration, NaiveDate};
use polars::prelude::*;
use rayon::prelude::*;
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;

use crate::wikimedia_projects::{content_namespaces, counts_in_all_wikipedias};
use crate::{licensing, storage};

const LARGE_METRIC_BATCH_ROWS: usize = 250_000;
const VARIATION_SCAN_CHUNK_ROWS: usize = 16_384;
const ALL_WIKIS_SCOPE: &str = "all";
const INEQUALITY_DEFAULT_START_MONTH: &str = "2001-06";
#[cfg(test)]
pub(crate) const ACCOUNT_CREATION_STAGING_PATH: &str = "_staging/account-creations/svwiki.json";

pub const ARTIFACTS: [&str; 12] = [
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
];

struct Frames {
    business_funnel: DataFrame,
    gdp: DataFrame,
    tiers: DataFrame,
    type_share: DataFrame,
    inequality: DataFrame,
    churn: DataFrame,
    cohorts: DataFrame,
    cohort_activity: DataFrame,
    labor: DataFrame,
    patrol: DataFrame,
}

#[derive(Clone)]
struct CommonMeta {
    default_wiki: String,
    max_month: String,
    wikis: Vec<Value>,
    namespaces: Vec<Value>,
    ranges: Vec<Value>,
}

pub fn materialize(output_dir: &Path) -> Result<()> {
    materialize_into(output_dir, output_dir)
}

/// Materialize the dashboard JSON from one immutable metric input set into a
/// separate destination. Site-only deployments use this to refresh generated
/// presentation data without mutating the receipt-covered publication tree.
pub fn materialize_into(input_dir: &Path, destination_dir: &Path) -> Result<()> {
    let frames = Frames::read(input_dir)?;
    let dashboard_wikis = wiki_set(&frames.gdp)?;
    ensure!(
        !dashboard_wikis.is_empty(),
        "dashboard input contains no wiki"
    );
    let mut artifacts = BTreeMap::new();
    let (defaults_gdp, meta_gdp) = gdp_artifacts(&frames)?;
    let (defaults_labor, meta_labor) = labor_artifacts(&frames)?;
    let (defaults_business, meta_business) = business_artifacts(&frames)?;
    let (defaults_inequality, meta_inequality) = inequality_artifacts(&frames)?;
    let (defaults_patrol, meta_patrol) = patrol_artifacts(&frames)?;

    artifacts.insert("defaults_business.json", defaults_business);
    artifacts.insert(
        "defaults_edit_variation.json",
        edit_variation_artifact(input_dir, ALL_WIKIS_SCOPE, &dashboard_wikis)?,
    );
    artifacts.insert("defaults_gdp.json", defaults_gdp);
    artifacts.insert("defaults_inequality.json", defaults_inequality);
    artifacts.insert("defaults_labor.json", defaults_labor);
    artifacts.insert("defaults_patrol.json", defaults_patrol);
    artifacts.insert(
        "editor_identity_transitions.json",
        serde_json::from_str(include_str!("../config/editor-identity-transitions.json"))?,
    );
    artifacts.insert("meta_business.json", meta_business);
    artifacts.insert("meta_gdp.json", meta_gdp);
    artifacts.insert("meta_inequality.json", meta_inequality);
    artifacts.insert("meta_labor.json", meta_labor);
    artifacts.insert("meta_patrol.json", meta_patrol);

    ensure!(
        artifacts.len() == ARTIFACTS.len()
            && ARTIFACTS.iter().all(|name| artifacts.contains_key(name)),
        "Rust dashboard generator did not produce the complete artifact set"
    );
    publish_json_set(destination_dir, &artifacts)?;
    // Include the historical Swedish standalone report even in older fixtures.
    for wiki in dashboard_wikis
        .iter()
        .map(String::as_str)
        .chain(std::iter::once("svwiki").filter(|wiki| !dashboard_wikis.contains(*wiki)))
    {
        publish_account_creation_staging_report(input_dir, destination_dir, wiki)?;
    }
    let retired = destination_dir.join("defaults_overview.json");
    if retired.is_file() {
        fs::remove_file(&retired)?;
        File::open(destination_dir)?.sync_all()?;
    }
    Ok(())
}

fn publish_account_creation_staging_report(
    input_dir: &Path,
    destination_dir: &Path,
    wiki: &str,
) -> Result<()> {
    crate::snapshot_plan::WikiId::new(wiki)?;
    let Some(source) = crate::registrations::report_path(input_dir, wiki)? else {
        return Ok(());
    };
    let source = input_dir.join(source);
    let value: Value = serde_json::from_slice(
        &fs::read(&source)
            .with_context(|| format!("missing account-creation staging report {source:?}"))?,
    )
    .with_context(|| format!("invalid account-creation staging report {source:?}"))?;
    ensure!(
        value["wiki"] == wiki,
        "account-creation report does not match {wiki}"
    );
    validate_account_creation_staging_report(&value)?;

    let destination = destination_dir.join(format!("_staging/account-creations/{wiki}.json"));
    if source == destination {
        return Ok(());
    }
    let parent = destination
        .parent()
        .context("account-creation staging destination has no parent")?;
    fs::create_dir_all(parent)?;
    let temporary = parent.join(format!(".{wiki}.json.{}.tmp", std::process::id()));
    let bytes = serde_json::to_vec(&value)?;
    let mut file = File::create(&temporary)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    if let Err(error) = fs::rename(&temporary, &destination) {
        let _ = fs::remove_file(&temporary);
        return Err(error).context("failed to publish account-creation staging report");
    }
    File::open(parent)?.sync_all()?;
    Ok(())
}

fn validate_account_creation_staging_report(report: &Value) -> Result<()> {
    ensure!(
        report["schema_version"] == 2,
        "unsupported account-creation schema"
    );
    ensure!(
        report["metric_version"] == crate::patrol::ACCOUNT_CREATION_METRIC_VERSION,
        "unsupported account-creation metric version"
    );
    ensure!(
        report["license_spdx"] == "MIT",
        "account-creation report has no MIT license"
    );
    crate::snapshot_plan::WikiId::new(report["wiki"].as_str().context("missing account wiki")?)?;
    let snapshot = report["snapshot"]
        .as_str()
        .context("account-creation report has no snapshot")?;
    storage::validate_snapshot_version(snapshot)?;
    let source_hash = report["source_plan_sha256"]
        .as_str()
        .context("account-creation report has no source-plan identity")?;
    ensure!(
        source_hash.len() == 64 && source_hash.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "account-creation source-plan identity is invalid"
    );
    let expected_accounts = report["permanent_accounts"]
        .as_u64()
        .context("account-creation report has no permanent-account total")?;
    let permanent_events = report["permanent_account_creation_events"]
        .as_u64()
        .context("account-creation report has no permanent-event total")?;
    let duplicates = report["duplicate_permanent_creation_events"]
        .as_u64()
        .context("account-creation report has no duplicate-event total")?;
    ensure!(
        permanent_events
            == expected_accounts
                .checked_add(duplicates)
                .context("account-creation event total overflow")?,
        "account-creation event conservation failed"
    );
    let expected_indefinitely_blocked = report["indefinitely_blocked_accounts"]
        .as_u64()
        .context("account-creation report has no indefinitely-blocked total")?;
    ensure!(
        expected_indefinitely_blocked <= expected_accounts,
        "indefinitely-blocked total exceeds permanent accounts"
    );
    let local_block_events = report["local_account_block_events"]
        .as_u64()
        .context("account-creation report has no local block-event total")?;
    let classified_block_events = [
        "indefinite_block_events",
        "finite_block_events",
        "unblock_events",
        "unclassified_block_duration_events",
    ]
    .into_iter()
    .try_fold(0_u64, |total, field| {
        total
            .checked_add(
                report[field]
                    .as_u64()
                    .with_context(|| format!("account-creation report has no {field} total"))?,
            )
            .context("account block-event total overflow")
    })?;
    ensure!(
        local_block_events == classified_block_events,
        "account block-event conservation failed"
    );
    let rows = report["rows"]
        .as_array()
        .context("account-creation report rows are missing")?;
    ensure!(!rows.is_empty(), "account-creation report is empty");
    let mut previous_month: Option<&str> = None;
    let mut observed_accounts = 0_u64;
    let mut observed_indefinitely_blocked = 0_u64;
    for row in rows {
        let month = row["year_month"]
            .as_str()
            .context("account-creation row has no month")?;
        ensure!(
            month.len() == 7 && month.as_bytes()[4] == b'-',
            "account-creation month is invalid"
        );
        storage::validate_snapshot_version(month)?;
        ensure!(
            previous_month.is_none_or(|previous| previous < month),
            "account-creation months are not strictly ordered"
        );
        ensure!(
            month <= snapshot,
            "account-creation row exceeds its snapshot"
        );
        previous_month = Some(month);
        let created = row["accounts_created"]
            .as_u64()
            .context("account-creation row has no creation count")?;
        let with_edits = row["accounts_with_edits"]
            .as_u64()
            .context("account-creation row has no edited count")?;
        let without_edits = row["accounts_without_edits"]
            .as_u64()
            .context("account-creation row has no unedited count")?;
        ensure!(
            created
                == with_edits
                    .checked_add(without_edits)
                    .context("account-creation row total overflow")?,
            "account-creation row conservation failed"
        );
        row["temporary_accounts_excluded"]
            .as_u64()
            .context("account-creation row has no temporary-account count")?;
        let indefinitely_blocked = row["indefinitely_blocked_accounts"]
            .as_u64()
            .context("account-creation row has no indefinitely-blocked count")?;
        let indefinitely_blocked_with_edits = row["indefinitely_blocked_with_edits"]
            .as_u64()
            .context("account-creation row has no edited indefinitely-blocked count")?;
        let indefinitely_blocked_without_edits = row["indefinitely_blocked_without_edits"]
            .as_u64()
            .context("account-creation row has no unedited indefinitely-blocked count")?;
        ensure!(
            indefinitely_blocked
                == indefinitely_blocked_with_edits
                    .checked_add(indefinitely_blocked_without_edits)
                    .context("account-creation blocked row total overflow")?
                && indefinitely_blocked_with_edits <= with_edits
                && indefinitely_blocked_without_edits <= without_edits,
            "account-creation blocked row conservation failed"
        );
        observed_accounts = observed_accounts
            .checked_add(created)
            .context("account-creation report total overflow")?;
        observed_indefinitely_blocked = observed_indefinitely_blocked
            .checked_add(indefinitely_blocked)
            .context("account-creation blocked report total overflow")?;
    }
    ensure!(
        observed_accounts == expected_accounts,
        "account-creation report total does not match its rows"
    );
    ensure!(
        observed_indefinitely_blocked == expected_indefinitely_blocked,
        "account-creation blocked total does not match its rows"
    );
    Ok(())
}

impl Frames {
    fn read(output_dir: &Path) -> Result<Self> {
        Ok(Self {
            business_funnel: read_parquet(output_dir, "business_funnel")?,
            gdp: read_parquet(output_dir, "gdp")?,
            tiers: read_parquet(output_dir, "gdp_activity_tiers")?,
            type_share: read_parquet(output_dir, "gdp_user_type_share")?,
            inequality: read_parquet(output_dir, "inequality")?,
            churn: read_parquet(output_dir, "labor_churn")?,
            cohorts: read_parquet(output_dir, "labor_cohorts")?,
            cohort_activity: read_optional_parquet(output_dir, "labor_cohort_activity")?,
            labor: read_parquet(output_dir, "labor_monthly")?,
            patrol: read_parquet(output_dir, "patrol")?,
        })
    }
}

fn read_parquet(output_dir: &Path, metric: &str) -> Result<DataFrame> {
    let path = output_dir.join(format!("{metric}.parquet"));
    let frame = ParquetReader::new(
        File::open(&path).with_context(|| format!("missing merged dashboard input {path:?}"))?,
    )
    .set_low_memory(true)
    .read_parallel(ParallelStrategy::None)
    .finish()
    .map_err(anyhow::Error::from);
    frame.with_context(|| format!("failed to read merged dashboard input {path:?}"))
}

fn read_optional_parquet(output_dir: &Path, metric: &str) -> Result<DataFrame> {
    let path = output_dir.join(format!("{metric}.parquet"));
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DataFrame::default());
        }
        Err(error) => return Err(error).with_context(|| format!("failed to open {path:?}")),
    };
    ParquetReader::new(file)
        .set_low_memory(true)
        .read_parallel(ParallelStrategy::None)
        .finish()
        .map_err(anyhow::Error::from)
        .with_context(|| format!("failed to read merged dashboard input {path:?}"))
}

fn publish_json_set(output_dir: &Path, artifacts: &BTreeMap<&str, Value>) -> Result<()> {
    fs::create_dir_all(output_dir)?;
    let mut staged = Vec::with_capacity(artifacts.len());
    for (name, value) in artifacts {
        let bytes = serde_json::to_vec(value)?;
        serde_json::from_slice::<Value>(&bytes).context("generated dashboard JSON is invalid")?;
        let destination = output_dir.join(name);
        let temporary = output_dir.join(format!(".{name}.{}.tmp", std::process::id()));
        let mut file = File::create(&temporary)
            .with_context(|| format!("failed to stage dashboard artifact {name}"))?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        staged.push((temporary, destination));
    }
    for (temporary, destination) in &staged {
        if let Err(error) = fs::rename(temporary, destination) {
            for (remaining, _) in &staged {
                let _ = fs::remove_file(remaining);
            }
            return Err(error).with_context(|| {
                format!(
                    "failed to publish dashboard artifact {}",
                    destination.display()
                )
            });
        }
    }
    File::open(output_dir)?.sync_all()?;
    Ok(())
}

fn string(df: &DataFrame, column: &str, row: usize) -> Result<Option<String>> {
    match df.column(column)?.get(row)? {
        AnyValue::Null => Ok(None),
        AnyValue::String(value) => Ok(Some(value.to_string())),
        AnyValue::StringOwned(value) => Ok(Some(value.to_string())),
        value => bail!("expected string in {column}, found {value:?}"),
    }
}

fn integer_value(value: AnyValue<'_>, column: &str) -> Result<Option<i64>> {
    let value = match value {
        AnyValue::Null => return Ok(None),
        AnyValue::UInt32(value) => i64::from(value),
        AnyValue::Int32(value) => i64::from(value),
        AnyValue::Int64(value) => value,
        value => bail!("expected integer in {column}, found {value:?}"),
    };
    Ok(Some(value))
}

fn integer(df: &DataFrame, column: &str, row: usize) -> Result<Option<i64>> {
    integer_value(df.column(column)?.get(row)?, column)
}

fn float_value(value: AnyValue<'_>, column: &str) -> Result<Option<f64>> {
    let value = match value {
        AnyValue::Null => return Ok(None),
        AnyValue::Float64(value) => value,
        AnyValue::UInt32(value) => f64::from(value),
        AnyValue::Int32(value) => f64::from(value),
        AnyValue::Int64(value) => value as f64,
        value => bail!("expected number in {column}, found {value:?}"),
    };
    Ok(Some(value))
}

fn float(df: &DataFrame, column: &str, row: usize) -> Result<Option<f64>> {
    float_value(df.column(column)?.get(row)?, column)
}

fn number(value: f64) -> Value {
    if !value.is_finite() {
        Value::Null
    } else if value.fract() == 0.0 && value >= i64::MIN as f64 && value <= i64::MAX as f64 {
        json!(value as i64)
    } else {
        serde_json::Number::from_f64(value)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

fn wiki_set(df: &DataFrame) -> Result<BTreeSet<String>> {
    let mut values = BTreeSet::new();
    for row in 0..df.height() {
        if let Some(wiki) = string(df, "wiki", row)? {
            values.insert(wiki);
        }
    }
    Ok(values)
}

/// Return the exact wiki set that drives dashboard generation.
///
/// The defaults fingerprint calls this before deciding whether it may reuse
/// cached JSON, so the weekly Parquet allowlist cannot diverge from the set
/// that `materialize_into` will actually read from `gdp.parquet`.
pub(crate) fn input_wikis(output_dir: &Path) -> Result<BTreeSet<String>> {
    wiki_set(&read_parquet(output_dir, "gdp")?)
}

fn common_meta(range_frame: &DataFrame, namespace_frame: Option<&DataFrame>) -> Result<CommonMeta> {
    common_meta_with_overrides(
        range_frame,
        namespace_frame,
        Some(ALL_WIKIS_SCOPE.to_string()),
        env::var("MAX_MONTH").ok(),
    )
}

fn common_meta_with_overrides(
    range_frame: &DataFrame,
    namespace_frame: Option<&DataFrame>,
    default_wiki: Option<String>,
    max_month: Option<String>,
) -> Result<CommonMeta> {
    let wiki_names = wiki_set(range_frame)?;
    ensure!(!wiki_names.is_empty(), "dashboard input contains no wiki");
    let default_wiki = default_wiki.unwrap_or_else(|| ALL_WIKIS_SCOPE.to_string());
    ensure!(
        default_wiki == ALL_WIKIS_SCOPE || wiki_names.contains(&default_wiki),
        "DEFAULT_WIKI {default_wiki} is absent from dashboard inputs"
    );
    let observed_max = (0..range_frame.height())
        .filter_map(|row| string(range_frame, "year_month", row).transpose())
        .collect::<Result<Vec<_>>>()?
        .into_iter()
        .max()
        .context("dashboard input contains no year_month")?;
    let max_month = max_month.unwrap_or(observed_max);
    ensure!(
        max_month.len() == 7 && max_month.as_bytes()[4] == b'-',
        "MAX_MONTH must use YYYY-MM"
    );

    let mut ranges: BTreeMap<String, (String, String)> = BTreeMap::new();
    for row in 0..range_frame.height() {
        let (Some(wiki), Some(month)) = (
            string(range_frame, "wiki", row)?,
            string(range_frame, "year_month", row)?,
        ) else {
            continue;
        };
        if month > max_month {
            continue;
        }
        ranges
            .entry(wiki)
            .and_modify(|range| {
                if month < range.0 {
                    range.0 = month.clone();
                }
                if month > range.1 {
                    range.1 = month.clone();
                }
            })
            .or_insert_with(|| (month.clone(), month));
    }

    let mut namespaces: BTreeMap<String, (BTreeSet<i64>, bool)> = BTreeMap::new();
    if let Some(frame) = namespace_frame {
        for row in 0..frame.height() {
            if let Some(wiki) = string(frame, "wiki", row)? {
                let entry = namespaces.entry(wiki).or_default();
                if let Some(namespace) = integer(frame, "page_namespace", row)? {
                    entry.0.insert(namespace);
                } else {
                    entry.1 = true;
                }
            }
        }
    }

    let all_namespaces = namespaces
        .iter()
        .filter(|(wiki, _)| counts_in_all_wikipedias(wiki))
        .flat_map(|(_, (values, _))| values.iter().copied())
        .collect::<BTreeSet<_>>();
    let all_has_null = namespaces
        .iter()
        .any(|(wiki, (_, has_null))| *has_null && counts_in_all_wikipedias(wiki));
    let mut namespaces = namespaces
        .into_iter()
        .flat_map(|(wiki, (values, has_null))| {
            let mut rows = values
                .into_iter()
                .map(|page_namespace| json!({"wiki": wiki, "page_namespace": page_namespace}))
                .collect::<Vec<_>>();
            if has_null {
                rows.push(json!({"wiki": wiki, "page_namespace": Value::Null}));
            }
            rows
        })
        .collect::<Vec<_>>();
    namespaces.extend(
        all_namespaces.into_iter().map(
            |page_namespace| json!({"wiki": ALL_WIKIS_SCOPE, "page_namespace": page_namespace}),
        ),
    );
    if all_has_null {
        namespaces.push(json!({"wiki": ALL_WIKIS_SCOPE, "page_namespace": Value::Null}));
    }

    let all_ranges = ranges
        .iter()
        .filter(|(wiki, _)| counts_in_all_wikipedias(wiki))
        .map(|(_, range)| range);
    let all_min = all_ranges.clone().map(|range| range.0.clone()).min();
    let all_max = all_ranges.map(|range| range.1.clone()).max();
    let mut ranges = ranges
        .into_iter()
        .map(|(wiki, (mn, mx))| json!({"wiki": wiki, "mn": mn, "mx": mx}))
        .collect::<Vec<_>>();
    if let (Some(mn), Some(mx)) = (all_min, all_max) {
        ranges.push(json!({"wiki": ALL_WIKIS_SCOPE, "mn": mn, "mx": mx}));
    }

    Ok(CommonMeta {
        default_wiki,
        max_month,
        wikis: wiki_names
            .into_iter()
            .map(|wiki| json!({"wiki": wiki}))
            .collect(),
        namespaces,
        ranges,
    })
}

fn meta_json(meta: &CommonMeta, namespaces: bool) -> Value {
    let mut value = json!({
        "defaultWiki": meta.default_wiki,
        "maxMonth": meta.max_month,
        "wikis": meta.wikis,
        "rangeByWiki": meta.ranges,
    });
    if namespaces {
        value["nsByWiki"] = json!(meta.namespaces);
    }
    value
}

fn year(month: &str) -> Result<String> {
    ensure!(month.len() >= 4, "invalid year_month {month}");
    Ok(month[..4].to_string())
}

fn quarter(month: &str) -> Result<String> {
    ensure!(
        month.len() == 7 && month.as_bytes()[4] == b'-',
        "invalid year_month {month}"
    );
    let month_number: u8 = month[5..].parse()?;
    ensure!(
        (1..=12).contains(&month_number),
        "invalid year_month {month}"
    );
    Ok(format!("{}-Q{}", &month[..4], (month_number - 1) / 3 + 1))
}

fn selected_month_row(df: &DataFrame, row: usize, wiki: &str, max_month: &str) -> Result<bool> {
    Ok(selected_wiki_row(df, row, wiki)?
        && string(df, "year_month", row)?.is_some_and(|month| month.as_str() <= max_month))
}

fn selected_wiki_row(df: &DataFrame, row: usize, wiki: &str) -> Result<bool> {
    let row_wiki = string(df, "wiki", row)?;
    Ok(if wiki == ALL_WIKIS_SCOPE {
        row_wiki.as_deref().is_none_or(counts_in_all_wikipedias)
    } else {
        row_wiki.as_deref() == Some(wiki)
    })
}

fn selected_activity_tier_row(
    df: &DataFrame,
    row: usize,
    wiki: &str,
    max_month: &str,
    period_type: &str,
) -> Result<bool> {
    Ok(selected_wiki_row(df, row, wiki)?
        && string(df, "period_type", row)?.as_deref() == Some(period_type)
        && string(df, "period_start", row)?.is_some_and(|start| start.as_str() <= max_month))
}

type ActivityTierSummaryKey = (String, i64, String);
type ActivityTierSummary = ([f64; 4], Option<f64>);

fn gdp_artifacts(frames: &Frames) -> Result<(Value, Value)> {
    let meta = common_meta(&frames.gdp, Some(&frames.gdp))?;
    gdp_artifacts_with_meta(frames, meta)
}

fn gdp_artifacts_with_meta(frames: &Frames, meta: CommonMeta) -> Result<(Value, Value)> {
    let mut output: BTreeMap<String, [f64; 5]> = BTreeMap::new();
    let mut by_type: BTreeMap<(String, String), [f64; 4]> = BTreeMap::new();
    let mut by_namespace: BTreeMap<(String, i64), [f64; 3]> = BTreeMap::new();

    for row in 0..frames.gdp.height() {
        if !selected_month_row(&frames.gdp, row, &meta.default_wiki, &meta.max_month)? {
            continue;
        }
        let month = string(&frames.gdp, "year_month", row)?.context("gdp month is null")?;
        let Some(namespace) = integer(&frames.gdp, "page_namespace", row)? else {
            continue;
        };
        let user_type = string(&frames.gdp, "user_type", row)?.context("gdp user type is null")?;
        if namespace == 0 {
            let entry = by_type
                .entry((month.clone(), user_type.clone()))
                .or_default();
            for (index, column) in [
                "gross_bytes_added",
                "net_bytes",
                "total_edits",
                "reverted_edits",
            ]
            .iter()
            .enumerate()
            {
                entry[index] += float(&frames.gdp, column, row)?.unwrap_or_default();
            }
        }
        if user_type == "registered" && namespace == 0 {
            let entry = output.entry(year(&month)?).or_default();
            for (index, column) in [
                "gross_bytes_added",
                "net_bytes",
                "total_edits",
                "productive_edits",
                "reverted_edits",
            ]
            .iter()
            .enumerate()
            {
                entry[index] += float(&frames.gdp, column, row)?.unwrap_or_default();
            }
            let entry = by_namespace.entry((month, namespace)).or_default();
            for (index, column) in ["total_edits", "gross_bytes_added", "net_bytes"]
                .iter()
                .enumerate()
            {
                entry[index] += float(&frames.gdp, column, row)?.unwrap_or_default();
            }
        }
    }

    let has_tier_reverts = frames.tiers.column("reverted_edits").is_ok();
    let mut tiers: BTreeMap<ActivityTierSummaryKey, ActivityTierSummary> = BTreeMap::new();
    for row in 0..frames.tiers.height() {
        if !selected_activity_tier_row(
            &frames.tiers,
            row,
            &meta.default_wiki,
            &meta.max_month,
            "year",
        )? || string(&frames.tiers, "user_type", row)?.as_deref() != Some("registered")
        {
            continue;
        }
        let key = (
            string(&frames.tiers, "period", row)?.context("tier period is null")?,
            integer(&frames.tiers, "tier_rank", row)?.context("tier rank is null")?,
            string(&frames.tiers, "activity_tier", row)?.context("activity tier is null")?,
        );
        let entry = tiers
            .entry(key)
            .or_insert(([0.0; 4], has_tier_reverts.then_some(0.0)));
        for (index, column) in ["editors", "total_edits", "gross_bytes", "net_bytes"]
            .iter()
            .enumerate()
        {
            entry.0[index] += float(&frames.tiers, column, row)?.unwrap_or_default();
        }
        if has_tier_reverts {
            if let Some(value) = float(&frames.tiers, "reverted_edits", row)? {
                if let Some(total) = entry.1.as_mut() {
                    *total += value;
                }
            } else {
                entry.1 = None;
            }
        }
    }

    let mut type_share: BTreeMap<(String, String), f64> = BTreeMap::new();
    for row in 0..frames.type_share.height() {
        if !selected_month_row(&frames.type_share, row, &meta.default_wiki, &meta.max_month)? {
            continue;
        }
        let key = (
            string(&frames.type_share, "year_month", row)?.context("share month is null")?,
            string(&frames.type_share, "user_type", row)?.context("share user type is null")?,
        );
        *type_share.entry(key).or_default() +=
            float(&frames.type_share, "edits", row)?.unwrap_or_default();
    }

    let defaults = json!({
        "defaultWiki": meta.default_wiki,
        "maxMonth": meta.max_month,
        "wikis": meta.wikis,
        "nsByWiki": meta.namespaces,
        "rangeByWiki": meta.ranges,
        "output": output.into_iter().map(|(period, values)| json!({
            "period": period,
            "gross_bytes_added": number(values[0]),
            "net_bytes": number(values[1]),
            "total_edits": number(values[2]),
            "productive_edits": number(values[3]),
            "reverted_edits": number(values[4]),
        })).collect::<Vec<_>>(),
        "byType": by_type.into_iter().map(|((period, user_type), values)| json!({
            "period": period,
            "user_type": user_type,
            "gross_bytes_added": number(values[0]),
            "net_bytes": number(values[1]),
            "total_edits": number(values[2]),
            "reverted_edits": number(values[3]),
        })).collect::<Vec<_>>(),
        "byNamespace": by_namespace.into_iter().map(|((period, page_namespace), values)| json!({
            "period": period,
            "page_namespace": page_namespace,
            "edits": number(values[0]),
            "gross_bytes": number(values[1]),
            "net_bytes": number(values[2]),
        })).collect::<Vec<_>>(),
        "tiers": tiers.into_iter().map(|((period, tier_rank, activity_tier), (values, reverted_edits))| json!({
            "period": period,
            "activity_tier": activity_tier,
            "tier_rank": tier_rank,
            "period_type": "year",
            "period_months": 12,
            "editors": number(values[0]),
            "total_edits": number(values[1]),
            "gross_bytes": number(values[2]),
            "net_bytes": number(values[3]),
            "reverted_edits": reverted_edits.map(number),
        })).collect::<Vec<_>>(),
        "typeShare": type_share.into_iter().map(|((period, user_type), edits)| json!({
            "period": period,
            "user_type": user_type,
            "edits": number(edits),
        })).collect::<Vec<_>>(),
    });
    Ok((defaults, meta_json(&meta, true)))
}

fn labor_artifacts(frames: &Frames) -> Result<(Value, Value)> {
    let meta = common_meta(&frames.labor, Some(&frames.labor))?;
    labor_artifacts_with_meta(frames, meta)
}

fn labor_artifacts_with_meta(frames: &Frames, meta: CommonMeta) -> Result<(Value, Value)> {
    let mut workforce: BTreeMap<String, [f64; 2]> = BTreeMap::new();
    let mut by_type: BTreeMap<(String, String), f64> = BTreeMap::new();

    for row in 0..frames.tiers.height() {
        if !selected_wiki_row(&frames.tiers, row, &meta.default_wiki)?
            || string(&frames.tiers, "period_type", row)?.as_deref() != Some("year")
        {
            continue;
        }
        let period = string(&frames.tiers, "period", row)?.context("labor period is null")?;
        let user_type =
            string(&frames.tiers, "user_type", row)?.context("labor user type is null")?;
        let editors = float(&frames.tiers, "editors", row)?.unwrap_or_default();
        *by_type
            .entry((period.clone(), user_type.clone()))
            .or_default() += editors;
        if user_type == "registered" {
            let entry = workforce.entry(period).or_default();
            entry[0] += editors;
            entry[1] += float(&frames.tiers, "total_edits", row)?.unwrap_or_default();
        }
    }

    let churn = churn_rows(&frames.churn, &meta.default_wiki, "month", &meta.max_month)?;
    let cohorts = cohort_rows(frames, &meta.default_wiki)?;
    let cohort_activity = cohort_activity_rows(&frames.cohort_activity, &meta.default_wiki)?;

    let defaults = json!({
        "defaultWiki": meta.default_wiki,
        "maxMonth": meta.max_month,
        "wikis": meta.wikis,
        "nsByWiki": meta.namespaces,
        "rangeByWiki": meta.ranges,
        "workforce": workforce.into_iter().map(|(period, values)| json!({
            "period": period,
            "unique_editors": number(values[0]),
            "total_edits": number(values[1]),
        })).collect::<Vec<_>>(),
        "byType": by_type.into_iter().map(|((period, user_type), editors)| json!({
            "period": period,
            "user_type": user_type,
            "editors": number(editors),
        })).collect::<Vec<_>>(),
        "churn": churn,
        "cohorts": cohorts,
        "cohortActivity": cohort_activity,
    });
    Ok((defaults, meta_json(&meta, true)))
}

fn cohort_rows(frames: &Frames, wiki: &str) -> Result<Vec<Value>> {
    let mut grouped: BTreeMap<(String, String), [i64; 2]> = BTreeMap::new();
    for row in 0..frames.cohorts.height() {
        if !selected_wiki_row(&frames.cohorts, row, wiki)? {
            continue;
        }
        let key = (
            string(&frames.cohorts, "cohort_year", row)?.context("cohort year is null")?,
            string(&frames.cohorts, "year", row)?.context("cohort activity year is null")?,
        );
        let entry = grouped.entry(key).or_default();
        entry[0] += integer(&frames.cohorts, "initial_editors", row)?.unwrap_or_default();
        entry[1] += integer(&frames.cohorts, "survived_editors", row)?.unwrap_or_default();
    }
    Ok(grouped
        .into_iter()
        .map(|((cohort_year, year), values)| {
            json!({
                "cohort_year": cohort_year,
                "year": year,
                "initial_editors": values[0],
                "survived_editors": values[1],
            })
        })
        .collect())
}

fn cohort_activity_rows(frame: &DataFrame, wiki: &str) -> Result<Vec<Value>> {
    let mut rows = Vec::new();
    for row in 0..frame.height() {
        if !selected_wiki_row(frame, row, wiki)? {
            continue;
        }
        rows.push(json!({
            "cohort_year": string(frame, "cohort_year", row)?.context("cohort year is null")?,
            "activity_year": string(frame, "activity_year", row)?.context("activity year is null")?,
            "activity_tier": string(frame, "activity_tier", row)?.context("activity tier is null")?,
            "tier_rank": integer(frame, "tier_rank", row)?.context("activity tier rank is null")?,
            "editors": integer(frame, "editors", row)?.context("cohort activity editor count is null")?,
        }));
    }
    Ok(rows)
}

#[derive(Default)]
struct ChurnPeriod {
    active_editors: i64,
    arrivals: i64,
    departures: i64,
}

fn churn_rows(
    frame: &DataFrame,
    wiki: &str,
    period_type: &str,
    max_period: &str,
) -> Result<Vec<Value>> {
    let mut grouped: BTreeMap<String, ChurnPeriod> = BTreeMap::new();
    for row in 0..frame.height() {
        if !selected_wiki_row(frame, row, wiki)?
            || string(frame, "period_type", row)?.as_deref() != Some(period_type)
        {
            continue;
        }
        let period = string(frame, "period", row)?.context("churn period is null")?;
        if period.as_str() > max_period {
            continue;
        }
        let entry = grouped.entry(period).or_default();
        entry.active_editors += integer(frame, "active_editors", row)?.unwrap_or_default();
        entry.arrivals += integer(frame, "arrivals", row)?.unwrap_or_default();
        entry.departures += integer(frame, "departures", row)?.unwrap_or_default();
    }
    Ok(grouped
        .into_iter()
        .map(|(period, entry)| {
            let active = entry.active_editors as f64;
            json!({
                "period": period,
                "period_type": period_type,
                "active_editors": entry.active_editors,
                "arrivals": entry.arrivals,
                "departures": entry.departures,
                "arrival_rate": number(if active > 0.0 { entry.arrivals as f64 / active } else { 0.0 }),
                "departure_rate": number(if active > 0.0 { entry.departures as f64 / active } else { 0.0 }),
            })
        })
        .collect())
}

fn string_field<'a>(value: &'a Value, field: &str) -> &'a str {
    value.get(field).and_then(Value::as_str).unwrap_or("")
}

#[cfg(test)]
fn sort_two_strings(values: &mut [Value], first: &str, second: &str) {
    values.sort_by(|left, right| {
        string_field(left, first)
            .cmp(string_field(right, first))
            .then_with(|| string_field(left, second).cmp(string_field(right, second)))
    });
}

fn compare_optional_i64(left: Option<i64>, right: Option<i64>) -> Ordering {
    match (left, right) {
        (Some(left), Some(right)) => left.cmp(&right),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

fn business_artifacts(frames: &Frames) -> Result<(Value, Value)> {
    let meta = common_meta(&frames.labor, Some(&frames.gdp))?;
    let max_quarter = quarter(&meta.max_month)?;
    let churn = churn_rows(&frames.churn, &meta.default_wiki, "quarter", &max_quarter)?;

    let mut tiers: BTreeMap<(String, i64, String), [f64; 4]> = BTreeMap::new();
    let mut yearly_bytes: BTreeMap<String, [f64; 2]> = BTreeMap::new();
    for row in 0..frames.tiers.height() {
        if !selected_activity_tier_row(
            &frames.tiers,
            row,
            &meta.default_wiki,
            &meta.max_month,
            "year",
        )? || string(&frames.tiers, "user_type", row)?.as_deref() != Some("registered")
        {
            continue;
        }
        let key = (
            string(&frames.tiers, "period", row)?.context("tier period is null")?,
            integer(&frames.tiers, "tier_rank", row)?.context("tier rank is null")?,
            string(&frames.tiers, "activity_tier", row)?.context("activity tier is null")?,
        );
        let period = key.0.clone();
        let entry = tiers.entry(key).or_default();
        for (index, column) in ["editors", "total_edits", "net_bytes", "gross_bytes"]
            .iter()
            .enumerate()
        {
            entry[index] += float(&frames.tiers, column, row)?.unwrap_or_default();
        }
        let yearly_entry = yearly_bytes.entry(period).or_default();
        yearly_entry[0] += float(&frames.tiers, "net_bytes", row)?.unwrap_or_default();
        yearly_entry[1] += float(&frames.tiers, "editors", row)?.unwrap_or_default();
    }

    let mut survival: BTreeMap<String, [f64; 2]> = BTreeMap::new();
    let mut equilibrium: BTreeMap<(String, Option<i64>), [f64; 2]> = BTreeMap::new();
    for row in 0..frames.gdp.height() {
        if !selected_month_row(&frames.gdp, row, &meta.default_wiki, &meta.max_month)?
            || string(&frames.gdp, "user_type", row)?.as_deref() != Some("registered")
        {
            continue;
        }
        let month = string(&frames.gdp, "year_month", row)?.context("gdp month is null")?;
        let namespace = integer(&frames.gdp, "page_namespace", row)?;
        let quarterly = quarter(&month)?;
        let equilibrium_entry = equilibrium
            .entry((quarterly.clone(), namespace))
            .or_default();
        equilibrium_entry[0] += float(&frames.gdp, "total_edits", row)?.unwrap_or_default();
        equilibrium_entry[1] += float(&frames.gdp, "reverted_edits", row)?.unwrap_or_default();
        if namespace == Some(0) {
            let survival_entry = survival.entry(quarterly).or_default();
            survival_entry[0] += float(&frames.gdp, "total_edits", row)?.unwrap_or_default();
            survival_entry[1] += float(&frames.gdp, "reverted_edits", row)?.unwrap_or_default();
        }
    }

    let cohorts = cohort_rows(frames, &meta.default_wiki)?;
    let funnel = funnel_rows(&frames.business_funnel, &meta.default_wiki)?;

    let mut equilibrium = equilibrium
        .into_iter()
        .map(|((period, page_namespace), values)| {
            json!({
                "period": period,
                "page_namespace": page_namespace,
                "total_edits": number(values[0]),
                "reverted_edits": number(values[1]),
            })
        })
        .collect::<Vec<_>>();
    equilibrium.sort_by(|left, right| {
        string_field(left, "period")
            .cmp(string_field(right, "period"))
            .then_with(|| {
                compare_optional_i64(
                    left["page_namespace"].as_i64(),
                    right["page_namespace"].as_i64(),
                )
            })
    });

    let defaults = json!({
        "defaultWiki": meta.default_wiki,
        "maxMonth": meta.max_month,
        "wikis": meta.wikis,
        "nsByWiki": meta.namespaces,
        "rangeByWiki": meta.ranges,
        "churn": churn,
        "tiers": tiers.into_iter().map(|((period, tier_rank, tier), values)| json!({
            "period": period,
            "tier": tier,
            "tier_rank": tier_rank,
            "period_type": "year",
            "period_months": 12,
            "editors": number(values[0]),
            "edits": number(values[1]),
            "net_bytes": number(values[2]),
            "gross_bytes": number(values[3]),
        })).collect::<Vec<_>>(),
        "survival": survival.into_iter().map(|(period, values)| json!({
            "period": period,
            "total_edits": number(values[0]),
            "reverted_edits": number(values[1]),
        })).collect::<Vec<_>>(),
        "equilibrium": equilibrium,
        "cohorts": cohorts,
        "yearlyBytesPerEditor": yearly_bytes.into_iter().map(|(year, values)| json!({
            "year": year,
            "net_bytes": number(values[0]),
            "unique_editors": number(values[1]),
        })).collect::<Vec<_>>(),
        "funnel": funnel,
    });
    Ok((defaults, meta_json(&meta, true)))
}

fn funnel_rows(frame: &DataFrame, wiki: &str) -> Result<Vec<Value>> {
    let mut grouped: BTreeMap<String, [i64; 4]> = BTreeMap::new();
    for row in 0..frame.height() {
        if !selected_wiki_row(frame, row, wiki)? {
            continue;
        }
        let cohort_year =
            string(frame, "cohort_year", row)?.context("funnel cohort year is null")?;
        let entry = grouped.entry(cohort_year).or_default();
        for (index, column) in ["cohort_size", "reached_5", "reached_25", "reached_100"]
            .iter()
            .enumerate()
        {
            entry[index] += integer(frame, column, row)?.unwrap_or_default();
        }
    }
    Ok(grouped
        .into_iter()
        .map(|(cohort_year, values)| {
            json!({
                "cohort_year": cohort_year,
                "cohort_size": values[0],
                "reached_5": values[1],
                "reached_25": values[2],
                "reached_100": values[3],
            })
        })
        .collect())
}

#[derive(Default)]
struct InequalityYear {
    total_editors: f64,
    total_edits: f64,
    source_rows: usize,
    within_theil: f64,
    edit_mean_log: f64,
    single_min_editors_50pct: Option<f64>,
    single_gini: Option<f64>,
    single_palma: Option<f64>,
}

fn inequality_artifacts(frames: &Frames) -> Result<(Value, Value)> {
    let meta = common_meta(&frames.inequality, None)?;
    let mut default_start = None;
    for row in 0..frames.inequality.height() {
        if string(&frames.inequality, "period_type", row)?.as_deref() == Some("month")
            && let Some(month) = string(&frames.inequality, "period_start", row)?
            && month <= meta.max_month
            && month.as_str() >= INEQUALITY_DEFAULT_START_MONTH
            && default_start
                .as_ref()
                .is_none_or(|current| month < *current)
        {
            default_start = Some(month);
        }
    }
    if default_start.is_none() {
        for row in 0..frames.inequality.height() {
            if let Some(start) = string(&frames.inequality, "period_start", row)?
                && start <= meta.max_month
                && start.as_str() >= INEQUALITY_DEFAULT_START_MONTH
                && default_start
                    .as_ref()
                    .is_none_or(|current| start < *current)
            {
                default_start = Some(start);
            }
        }
    }
    let default_start =
        default_start.context("inequality input contains no row in the default date range")?;
    let mut yearly: BTreeMap<String, InequalityYear> = BTreeMap::new();
    for row in 0..frames.inequality.height() {
        if !selected_wiki_row(&frames.inequality, row, &meta.default_wiki)?
            || string(&frames.inequality, "period_type", row)?.as_deref() != Some("year")
            || string(&frames.inequality, "user_type", row)?.as_deref() != Some("registered")
        {
            continue;
        }
        let period =
            string(&frames.inequality, "period", row)?.context("inequality period is null")?;
        let period_start = string(&frames.inequality, "period_start", row)?
            .context("inequality period start is null")?;
        let period_end = string(&frames.inequality, "period_end", row)?
            .context("inequality period end is null")?;
        if period_start > meta.max_month || period_end < default_start {
            continue;
        }
        let entry = yearly.entry(period).or_default();
        let editors = float(&frames.inequality, "total_editors", row)?.unwrap_or_default();
        let edits = float(&frames.inequality, "total_edits", row)?.unwrap_or_default();
        if entry.source_rows == 0 {
            entry.single_min_editors_50pct = float(&frames.inequality, "min_editors_50pct", row)?;
            entry.single_gini = float(&frames.inequality, "gini", row)?;
            let single_palma = float(&frames.inequality, "palma", row)?;
            entry.single_palma = single_palma;
        }
        entry.source_rows += 1;
        entry.total_editors += editors;
        entry.total_edits += edits;
        if editors > 0.0
            && edits > 0.0
            && let Some(theil) = float(&frames.inequality, "theil", row)?
        {
            entry.within_theil += edits * theil;
            entry.edit_mean_log += edits * (edits / editors).ln();
        }
    }
    let data = yearly
        .into_iter()
        .map(|(period, entry)| {
            let theil = if entry.total_edits > 0.0 && entry.total_editors > 0.0 {
                Some(
                    ((entry.within_theil + entry.edit_mean_log
                        - entry.total_edits * (entry.total_edits / entry.total_editors).ln())
                        / entry.total_edits)
                        .max(0.0),
                )
            } else {
                None
            };
            let single = entry.source_rows == 1;
            json!({
                "period": period,
                "total_editors": number(entry.total_editors),
                "total_edits": number(entry.total_edits),
                "min_editors_50pct": single.then_some(entry.single_min_editors_50pct).flatten(),
                "gini": single.then_some(entry.single_gini).flatten(),
                "theil": theil,
                "palma": single.then_some(entry.single_palma).flatten(),
            })
        })
        .collect::<Vec<_>>();
    let defaults = json!({
        "defaultWiki": meta.default_wiki,
        "defaultRange": {"mn": default_start, "mx": meta.max_month},
        "maxMonth": meta.max_month,
        "wikis": meta.wikis,
        "rangeByWiki": meta.ranges,
        "data": data,
    });
    let mut metadata = meta_json(&meta, false);
    metadata["defaultRange"] = defaults["defaultRange"].clone();
    Ok((defaults, metadata))
}

#[derive(Default)]
struct PatrolYear {
    total_patrols: f64,
    patrol_new_pages: f64,
    patrol_diffs: f64,
    patrolled_revisions: f64,
    autopatrolled_revisions: f64,
    total_revisions: f64,
    source_rows: usize,
    unique_patrollers: Option<f64>,
    median_latency_hours: Option<f64>,
    p90_latency_hours: Option<f64>,
    top1_pct: Option<f64>,
    min_patrollers_50pct: Option<f64>,
}

fn patrol_artifacts(frames: &Frames) -> Result<(Value, Value)> {
    let meta = common_meta(&frames.patrol, Some(&frames.patrol))?;
    let mut yearly: BTreeMap<String, PatrolYear> = BTreeMap::new();
    for row in 0..frames.patrol.height() {
        if !selected_month_row(&frames.patrol, row, &meta.default_wiki, &meta.max_month)?
            || integer(&frames.patrol, "page_namespace", row)? != Some(0)
            || string(&frames.patrol, "user_type", row)?.as_deref() != Some("registered")
        {
            continue;
        }
        let month = string(&frames.patrol, "year_month", row)?.context("patrol month is null")?;
        let entry = yearly.entry(year(&month)?).or_default();
        let patrols = float(&frames.patrol, "total_patrols", row)?.unwrap_or_default();
        entry.total_patrols += patrols;
        if entry.source_rows == 0 {
            entry.unique_patrollers = float(&frames.patrol, "unique_patrollers", row)?;
            entry.median_latency_hours = float(&frames.patrol, "median_latency_hours", row)?;
            entry.p90_latency_hours = float(&frames.patrol, "p90_latency_hours", row)?;
            entry.top1_pct = float(&frames.patrol, "top1_pct", row)?;
            entry.min_patrollers_50pct = float(&frames.patrol, "min_patrollers_50pct", row)?;
        }
        entry.source_rows += 1;
        entry.patrol_new_pages +=
            float(&frames.patrol, "patrol_new_pages", row)?.unwrap_or_default();
        entry.patrol_diffs += float(&frames.patrol, "patrol_diffs", row)?.unwrap_or_default();
        entry.patrolled_revisions +=
            float(&frames.patrol, "patrolled_revisions", row)?.unwrap_or_default();
        entry.autopatrolled_revisions +=
            float(&frames.patrol, "autopatrolled_revisions", row)?.unwrap_or_default();
        entry.total_revisions += float(&frames.patrol, "total_revisions", row)?.unwrap_or_default();
    }
    let patrol = yearly
        .into_iter()
        .map(|(period, entry)| {
            let single = entry.source_rows == 1;
            let patrol_coverage_pct = if entry.total_revisions > 0.0 {
                entry.patrolled_revisions / entry.total_revisions * 100.0
            } else {
                0.0
            };
            let adjusted_coverage_pct = if entry.total_revisions > 0.0 {
                (entry.patrolled_revisions + entry.autopatrolled_revisions) / entry.total_revisions
                    * 100.0
            } else {
                0.0
            };
            json!({
                "period": period,
                "total_patrols": number(entry.total_patrols),
                "unique_patrollers": single.then_some(entry.unique_patrollers).flatten(),
                "patrol_new_pages": number(entry.patrol_new_pages),
                "patrol_diffs": number(entry.patrol_diffs),
                "median_latency_hours": single.then_some(entry.median_latency_hours).flatten(),
                "p90_latency_hours": single.then_some(entry.p90_latency_hours).flatten(),
                "patrolled_revisions": number(entry.patrolled_revisions),
                "autopatrolled_revisions": number(entry.autopatrolled_revisions),
                "total_revisions": number(entry.total_revisions),
                "patrol_coverage_pct": number(patrol_coverage_pct),
                "adjusted_coverage_pct": number(adjusted_coverage_pct),
                "top1_pct": single.then_some(entry.top1_pct).flatten(),
                "min_patrollers_50pct": single.then_some(entry.min_patrollers_50pct).flatten(),
            })
        })
        .collect::<Vec<_>>();
    let defaults = json!({
        "defaultWiki": meta.default_wiki,
        "maxMonth": meta.max_month,
        "wikis": meta.wikis,
        "nsByWiki": meta.namespaces,
        "rangeByWiki": meta.ranges,
        "patrol": patrol,
    });
    Ok((defaults, meta_json(&meta, true)))
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct VariationRow {
    wiki: String,
    week: String,
    title: String,
    previous_week_edits: i64,
    edits: Option<i64>,
    wow_change: Option<i64>,
    // Preserve the exact float across cache round trips.
    wow_rate_bits: Option<u64>,
}

fn variation_order(left: &VariationRow, right: &VariationRow) -> Ordering {
    right
        .wow_change
        .cmp(&left.wow_change)
        .then_with(|| right.edits.cmp(&left.edits))
        .then_with(|| left.wiki.cmp(&right.wiki))
        .then_with(|| left.title.cmp(&right.title))
        .then_with(|| left.week.cmp(&right.week))
}

fn retain_top_variation(rows: &mut Vec<VariationRow>, candidate: VariationRow) {
    if rows.len() < 20 {
        rows.push(candidate);
        return;
    }
    let worst = rows
        .iter()
        .enumerate()
        .max_by(|(_, left), (_, right)| variation_order(left, right))
        .map(|(index, _)| index)
        .expect("twenty retained variation rows cannot be empty");
    if variation_order(&candidate, &rows[worst]) == Ordering::Less {
        rows[worst] = candidate;
    }
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct VariationScope {
    matching_rows: i64,
    min_week: Option<String>,
    max_week: Option<String>,
    top: Vec<VariationRow>,
}

impl VariationScope {
    pub(crate) fn observe(
        &mut self,
        batch: &DataFrame,
        expected_wiki: &str,
        path: &Path,
    ) -> Result<()> {
        let columns = VariationColumns::new(batch, expected_wiki)?;
        let chunk_scopes = (0..batch.height())
            .step_by(VARIATION_SCAN_CHUNK_ROWS)
            .collect::<Vec<_>>()
            .into_par_iter()
            .map(|start| -> Result<VariationScope> {
                let end = (start + VARIATION_SCAN_CHUNK_ROWS).min(batch.height());
                let mut chunk_scope = VariationScope {
                    top: Vec::with_capacity(20),
                    ..VariationScope::default()
                };
                for row in start..end {
                    columns.accumulate_row(&mut chunk_scope, expected_wiki, path, row)?;
                }
                Ok(chunk_scope)
            })
            .collect::<Vec<_>>();
        for chunk_scope in chunk_scopes {
            let chunk_scope = chunk_scope?;
            self.merge(&chunk_scope)?;
        }
        Ok(())
    }

    fn merge(&mut self, other: &Self) -> Result<()> {
        self.matching_rows = self
            .matching_rows
            .checked_add(other.matching_rows)
            .context("page-week dashboard matching row count overflow")?;
        if other.min_week.as_deref().is_some_and(|week| {
            self.min_week
                .as_deref()
                .is_none_or(|current| week < current)
        }) {
            self.min_week.clone_from(&other.min_week);
        }
        if other.max_week.as_deref().is_some_and(|week| {
            self.max_week
                .as_deref()
                .is_none_or(|current| week > current)
        }) {
            self.max_week.clone_from(&other.max_week);
        }
        for row in &other.top {
            retain_top_variation(&mut self.top, row.clone());
        }
        Ok(())
    }
}

struct VariationColumns<'a> {
    content: &'static [i64],
    wiki: &'a StringChunked,
    namespace: &'a Column,
    week: &'a StringChunked,
    title: &'a StringChunked,
    previous_week_edits: &'a Column,
    edits: &'a Column,
    wow_change: &'a Column,
    wow_rate: &'a Column,
}

impl<'a> VariationColumns<'a> {
    fn new(batch: &'a DataFrame, expected_wiki: &str) -> Result<Self> {
        Ok(Self {
            content: content_namespaces(expected_wiki),
            wiki: batch.column("wiki")?.str()?,
            namespace: batch.column("page_namespace")?,
            week: batch.column("week_start")?.str()?,
            title: batch.column("page_title")?.str()?,
            previous_week_edits: batch.column("previous_week_edits")?,
            edits: batch.column("edits")?,
            wow_change: batch.column("wow_change")?,
            wow_rate: batch.column("wow_rate")?,
        })
    }

    fn accumulate_row(
        &self,
        scope: &mut VariationScope,
        expected_wiki: &str,
        path: &Path,
        row: usize,
    ) -> Result<()> {
        let wiki = self.wiki.get(row).context("variation wiki is null")?;
        ensure!(
            wiki == expected_wiki,
            "{} contains rows for unexpected wiki {wiki}",
            path.display()
        );
        let namespace = integer_value(self.namespace.get(row)?, "page_namespace")?;
        if !namespace.is_some_and(|namespace| self.content.contains(&namespace)) {
            return Ok(());
        }
        scope.matching_rows = scope
            .matching_rows
            .checked_add(1)
            .context("page-week dashboard matching row count overflow")?;
        let week = self.week.get(row).context("variation week is null")?;
        if scope
            .min_week
            .as_deref()
            .is_none_or(|minimum| week < minimum)
        {
            scope.min_week = Some(week.to_string());
        }
        if scope
            .max_week
            .as_deref()
            .is_none_or(|maximum| week > maximum)
        {
            scope.max_week = Some(week.to_string());
        }
        let previous_week_edits =
            integer_value(self.previous_week_edits.get(row)?, "previous_week_edits")?
                .unwrap_or_default();
        if previous_week_edits <= 0 {
            return Ok(());
        }
        retain_top_variation(
            &mut scope.top,
            VariationRow {
                wiki: wiki.to_string(),
                week: week.to_string(),
                title: self
                    .title
                    .get(row)
                    .context("variation title is null")?
                    .to_string(),
                previous_week_edits,
                edits: integer_value(self.edits.get(row)?, "edits")?,
                wow_change: integer_value(self.wow_change.get(row)?, "wow_change")?,
                wow_rate_bits: float_value(self.wow_rate.get(row)?, "wow_rate")?.map(f64::to_bits),
            },
        );
        Ok(())
    }
}

fn scan_variation_partition(output_dir: &Path, expected_wiki: &str) -> Result<VariationScope> {
    scan_variation_partition_with_batch_rows(output_dir, expected_wiki, LARGE_METRIC_BATCH_ROWS)
}

fn scan_variation_partition_with_batch_rows(
    output_dir: &Path,
    expected_wiki: &str,
    batch_rows: usize,
) -> Result<VariationScope> {
    let path = output_dir
        .join(expected_wiki)
        .join("page_weekly_edits.parquet");
    let columns = Some(
        [
            "wiki",
            "page_namespace",
            "week_start",
            "page_title",
            "previous_week_edits",
            "edits",
            "wow_change",
            "wow_rate",
        ]
        .into_iter()
        .map(str::to_string)
        .collect(),
    );
    let mut reader =
        storage::SequentialParquetReader::new_with_column_parallelism(&path, columns, batch_rows)?;
    let rows = reader.rows();
    ensure!(rows > 0, "page_weekly_edits.parquet is empty");
    let mut scope = VariationScope {
        top: Vec::with_capacity(20),
        ..VariationScope::default()
    };
    let mut observed_rows = 0_usize;
    let mut batch_count = 0_usize;
    while let Some(batch) = reader.next_batch()? {
        batch_count = batch_count
            .checked_add(1)
            .context("page-week dashboard batch count overflow")?;
        observed_rows = observed_rows
            .checked_add(batch.height())
            .context("page-week dashboard row count overflow")?;
        scope.observe(&batch, expected_wiki, &path)?;
        if batch_count == 1 || batch_count.is_multiple_of(100) {
            tracing::info!(
                wiki = expected_wiki,
                scanned_rows = observed_rows,
                total_rows = rows,
                batches = batch_count,
                "scanning page-week dashboard partition"
            );
        }
    }
    ensure!(
        observed_rows == rows,
        "page-week dashboard row conservation failed: footer {rows}, scanned {observed_rows}"
    );
    scope.top.sort_by(variation_order);
    tracing::info!(
        wiki = expected_wiki,
        scanned_rows = observed_rows,
        matching_rows = scope.matching_rows,
        batches = batch_count,
        "finished page-week dashboard partition"
    );
    Ok(scope)
}

fn variation_payload(scope: &VariationScope) -> Result<Value> {
    let mut best = Vec::with_capacity(scope.top.len());
    for row in &scope.top {
        let parsed_week = NaiveDate::parse_from_str(&row.week, "%Y-%m-%d")?;
        best.push(json!({
            "wiki": row.wiki,
            "week_start": row.week,
            "week_end": (parsed_week + Duration::days(6)).to_string(),
            "page_title": row.title,
            "previous_week_edits": row.previous_week_edits,
            "edits": row.edits.unwrap_or_default(),
            "wow_change": row.wow_change.unwrap_or_default(),
            "wow_rate": row.wow_rate_bits.map(f64::from_bits).map(number).unwrap_or(Value::Null),
        }));
    }

    Ok(json!({
        "summary": [{
            "rows": scope.matching_rows,
            "min_week": scope.min_week,
            "max_week": scope.max_week,
        }],
        "topVariation": best,
    }))
}

// Prefer the summary computed from the writer's final batches. Both the
// candidate and fallback caches must match the selected Parquet receipt.
fn variation_for_publication(output_dir: &Path, wiki: &str) -> Result<VariationScope> {
    if !output_dir.join("publication-gate.json").is_file() {
        return scan_variation_partition(output_dir, wiki);
    }
    let prepared = output_dir.join(wiki).join(".variation");
    if let Some(scope) = variation_cache(output_dir, wiki, &prepared, None)? {
        return Ok(scope);
    }
    // Older candidates have no embedded summary. Keep fallback writes outside
    // immutable generations, under the publication lock.
    let dir = output_dir.join("_stages/variation").join(hex::encode(wiki));
    if let Some(scope) = variation_cache(output_dir, wiki, &dir, None)? {
        return Ok(scope);
    }
    let scope = scan_variation_partition(output_dir, wiki)?;
    variation_cache(output_dir, wiki, &dir, Some(&scope))?;
    Ok(scope)
}

pub(crate) fn record_weekly_summary(
    output_dir: &Path,
    wiki: &str,
    mut scope: VariationScope,
) -> Result<()> {
    scope.top.sort_by(variation_order);
    let dir = output_dir.join(wiki).join(".variation");
    variation_cache(output_dir, wiki, &dir, Some(&scope))?;
    Ok(())
}

/// Weeks and titles of the pages that surged most, as published for one edition.
pub(crate) fn surge_titles(output_dir: &Path, wiki: &str) -> Result<Vec<(String, String)>> {
    let prepared = output_dir.join(wiki).join(".variation");
    let scope = match variation_cache(output_dir, wiki, &prepared, None)? {
        Some(scope) => scope,
        None => scan_variation_partition(output_dir, wiki)?,
    };
    let surges = scope.top.into_iter().map(|row| (row.week, row.title));
    Ok(surges.collect())
}

fn variation_cache(
    output_dir: &Path,
    wiki: &str,
    dir: &Path,
    write: Option<&VariationScope>,
) -> Result<Option<VariationScope>> {
    use crate::fingerprint::{self, StageSpec, TrackedPath};
    let receipt = dir.join("receipt.json");
    // Another set of content namespaces selects other pages.
    let content = match content_namespaces(wiki) {
        [0] => String::new(),
        spaces => format!("-content{spaces:?}"),
    };
    let algorithm_version = format!("weekly-top-20-v1{content}");
    let spec = StageSpec {
        stage: "dashboard_variation",
        scope: wiki,
        selected_snapshot: None,
        algorithm_version: &algorithm_version,
    };
    let input = format!("{wiki}/page_weekly_edits.parquet");
    let inputs = [TrackedPath::new(&input, output_dir.join(&input))];
    let outputs = [TrackedPath::new("summary.json", dir.join("summary.json"))];
    if let Some(scope) = write {
        let summary = serde_json::to_value(scope)?;
        publish_json_set(dir, &BTreeMap::from([("summary.json", summary)]))?;
        fingerprint::record(&receipt, spec, &inputs, &outputs)?;
    } else if fingerprint::reusable(&receipt, spec, &inputs, &outputs)? {
        tracing::info!(wiki, "reusing verified page-week dashboard summary");
        let bytes = fs::read(&outputs[0].path)?;
        return Ok(Some(serde_json::from_slice(&bytes)?));
    }
    Ok(None)
}

fn edit_variation_artifact(
    output_dir: &Path,
    default_wiki: &str,
    dashboard_wikis: &BTreeSet<String>,
) -> Result<Value> {
    ensure!(
        !dashboard_wikis.is_empty(),
        "dashboard input contains no wiki"
    );
    ensure!(
        default_wiki == ALL_WIKIS_SCOPE || dashboard_wikis.contains(default_wiki),
        "default edit-variation wiki {default_wiki} is absent from dashboard inputs"
    );

    let mut all = VariationScope::default();
    let mut scopes = BTreeMap::new();
    for wiki in dashboard_wikis {
        let scope = variation_for_publication(output_dir, wiki)?;
        if counts_in_all_wikipedias(wiki) {
            all.merge(&scope)?;
        }
        scopes.insert(wiki.clone(), scope);
    }
    all.top.sort_by(variation_order);
    scopes.insert(ALL_WIKIS_SCOPE.to_string(), all);

    let selected = scopes
        .get(default_wiki)
        .context("default edit-variation scope was not generated")?;
    let selected_payload = variation_payload(selected)?;
    let mut by_wiki = Vec::with_capacity(scopes.len());
    for (wiki, scope) in &scopes {
        let payload = variation_payload(scope)?;
        by_wiki.push(json!({
            "wiki": wiki,
            "summary": payload["summary"],
            "topVariation": payload["topVariation"],
        }));
    }

    Ok(json!({
        "defaultWiki": default_wiki,
        "wikis": dashboard_wikis.iter().map(|wiki| json!({"wiki": wiki})).collect::<Vec<_>>(),
        "summary": selected_payload["summary"],
        "topVariation": selected_payload["topVariation"],
        "byWiki": by_wiki,
    }))
}

fn write_parquet(output_dir: &Path, name: &str, mut frame: DataFrame) -> Result<()> {
    let path = output_dir.join(format!("{name}.parquet"));
    let sidecar = crate::artifact_receipt::sidecar_path(&path)?;
    if sidecar.is_file() {
        fs::remove_file(sidecar)?;
    }
    let mut file = File::create(path)?;
    ParquetWriter::new(&mut file)
        .with_compression(ParquetCompression::Zstd(None))
        .set_parallel(false)
        .finish(&mut frame)?;
    Ok(())
}

pub fn write_site_fixture(output_dir: &Path) -> Result<()> {
    fs::create_dir_all(output_dir)?;
    let staging_account_dir = output_dir.join("_staging/account-creations");
    fs::create_dir_all(&staging_account_dir)?;
    let account_fixture = serde_json::to_vec_pretty(&json!({
        "schema_version": 2,
        "metric_version": crate::patrol::ACCOUNT_CREATION_METRIC_VERSION,
        "license_spdx": "MIT",
        "attribution": "Derived from Wikimedia Foundation public datasets",
        "wiki": "svwiki",
        "snapshot": "2026-01",
        "logging_dump_date": "20260201",
        "source_plan_sha256": "a".repeat(64),
        "compressed_source_bytes": 100,
        "total_log_items": 50,
        "account_creation_events": 47,
        "permanent_account_creation_events": 45,
        "permanent_accounts": 45,
        "duplicate_permanent_creation_events": 0,
        "cross_month_duplicate_events": 0,
        "fallback_identity_accounts": 0,
        "opaque_identity_accounts": 0,
        "temporary_accounts": 2,
        "local_account_block_events": 5,
        "indefinite_block_events": 2,
        "finite_block_events": 1,
        "unblock_events": 2,
        "unclassified_block_duration_events": 0,
        "indefinitely_blocked_accounts": 3,
        "history_scan_mode": "deterministic_fixture",
        "history_sources": 1,
        "history_source_bytes": 200,
        "history_revision_rows": 18,
        "definition": "Deterministic site fixture",
        "rows": [
            {"year_month": "2025-12", "accounts_created": 20, "accounts_with_edits": 8, "accounts_without_edits": 12, "indefinitely_blocked_accounts": 1, "indefinitely_blocked_with_edits": 1, "indefinitely_blocked_without_edits": 0, "temporary_accounts_excluded": 0},
            {"year_month": "2026-01", "accounts_created": 25, "accounts_with_edits": 10, "accounts_without_edits": 15, "indefinitely_blocked_accounts": 2, "indefinitely_blocked_with_edits": 1, "indefinitely_blocked_without_edits": 1, "temporary_accounts_excluded": 2}
        ]
    }))?;
    fs::write(staging_account_dir.join("svwiki.json"), account_fixture)?;
    let fixtures = [
        (
        "business_funnel",
        df!(
            "cohort_year" => &["2025", "2024", "2025"],
            "cohort_size" => &[10_u32, 4, 8],
            "reached_5" => &[7_u32, 3, 6],
            "reached_25" => &[3_u32, 1, 2],
            "reached_100" => &[1_u32, 0, 1],
            "wiki" => &["nlwiki", "nlwiki", "ptwiki"],
        )
        .expect("static fixture columns have equal lengths")),
        (
        "gdp",
        df!(
            "year_month" => &["2025-12", "2026-01", "2026-01", "2026-01", "2026-01"],
            "page_namespace" => &[Some(0_i32), Some(0), Some(0), None, Some(1)],
            "user_type" => &["registered", "registered", "registered", "registered", "registered"],
            "gross_bytes_added" => &[100_i64, 120, 80, 0, 2],
            "net_bytes" => &[80_i64, 90, 60, 0, 1],
            "total_edits" => &[10_u32, 12, 8, 0, 1],
            "productive_edits" => &[8_u32, 10, 6, 0, 1],
            "reverted_edits" => &[2_u32, 2, 2, 0, 0],
            "unique_editors" => &[5_u32, 6, 4, 0, 1],
            "minor_edits" => &[1_u32, 1, 1, 0, 0],
            "bytes_per_edit" => &[10.0_f64, 10.0, 10.0, 0.0, 2.0],
            "bytes_per_editor" => &[20.0_f64, 20.0, 20.0, 0.0, 2.0],
            "revert_rate" => &[0.2_f64, 1.0 / 6.0, 0.25, 0.0, 0.0],
            "wiki" => &["nlwiki", "nlwiki", "ptwiki", "nlwiki", "nlwiki"],
        )
        .expect("static fixture columns have equal lengths")),
        (
        "gdp_activity_tiers",
        df!(
            "year_month" => &["2026-01", "2026-01"],
            "period" => &["2026", "2026"],
            "period_start" => &["2026-01", "2026-01"],
            "period_end" => &["2026-12", "2026-12"],
            "period_type" => &["year", "year"],
            "period_months" => &[12_u32, 12],
            "user_type" => &["registered", "registered"],
            "activity_tier" => &["1-12 edits", "1-12 edits"],
            "tier_rank" => &[0_u32, 0],
            "editors" => &[6_u32, 4],
            "total_edits" => &[12_u32, 8],
            "reverted_edits" => &[Some(2_u32), None],
            "net_bytes" => &[90_i64, 60],
            "gross_bytes" => &[120_i64, 80],
            "wiki" => &["nlwiki", "ptwiki"],
        )
        .expect("static fixture columns have equal lengths")),
        (
        "gdp_user_type_share",
        df!(
            "year_month" => &["2026-01", "2026-01"],
            "user_type" => &["registered", "registered"],
            "edits" => &[12_u32, 8],
            "net_bytes" => &[90_i64, 60],
            "editors" => &[6_u32, 4],
            "wiki" => &["nlwiki", "ptwiki"],
        )
        .expect("static fixture columns have equal lengths")),
        (
        "inequality",
        df!(
            "year_month" => &["2026-01", "2026-01", "2026-01", "2026-01"],
            "period" => &["2026-01", "2026-01", "2026", "2026"],
            "period_start" => &["2026-01", "2026-01", "2026-01", "2026-01"],
            "period_end" => &["2026-01", "2026-01", "2026-12", "2026-12"],
            "period_type" => &["month", "month", "year", "year"],
            "period_months" => &[1_u32, 1, 12, 12],
            "user_type" => &["registered", "registered", "registered", "registered"],
            "gini" => &[0.4_f64, 0.5, 0.4, 0.5],
            "theil" => &[0.3_f64, 0.4, 0.3, 0.4],
            "palma" => &[1.2_f64, 1.3, 1.2, 1.3],
            "min_editors_50pct" => &[2_u32, 2, 2, 2],
            "total_editors" => &[6_u32, 4, 6, 4],
            "total_edits" => &[12_u32, 8, 12, 8],
            "wiki" => &["nlwiki", "ptwiki", "nlwiki", "ptwiki"],
        )
        .expect("static fixture columns have equal lengths")),
        (
        "labor_churn",
        df!(
            "period" => &["2026-01", "2026-Q1", "2025-12", "2025-Q4", "2026-01", "2026-Q1"],
            "active_editors" => &[6_u32, 6, 5, 5, 4, 4],
            "arrivals" => &[2_u32, 2, 1, 1, 1, 1],
            "departures" => &[1_u32, 1, 1, 1, 1, 1],
            "period_type" => &["month", "quarter", "month", "quarter", "month", "quarter"],
            "arrival_rate" => &[0.3_f64, 0.3, 0.2, 0.2, 0.25, 0.25],
            "departure_rate" => &[0.1_f64, 0.1, 0.2, 0.2, 0.25, 0.25],
            "wiki" => &["nlwiki", "nlwiki", "nlwiki", "nlwiki", "ptwiki", "ptwiki"],
        )
        .expect("static fixture columns have equal lengths")),
        (
        "labor_cohorts",
        df!(
            "cohort_year" => &["2025", "2024", "2025"],
            "year" => &["2026", "2025", "2026"],
            "survived_editors" => &[5_u32, 2, 3],
            "initial_editors" => &[10_u32, 4, 8],
            "wiki" => &["nlwiki", "nlwiki", "ptwiki"],
        )
        .expect("static fixture columns have equal lengths")),
        (
        "labor_cohort_activity",
        df!(
            "cohort_year" => &["2025", "2025", "2026"],
            "activity_year" => &["2026", "2026", "2026"],
            "activity_tier" => &["0 edits", "1200+ edits", "1-12 edits"],
            "tier_rank" => &[0_u32, 5, 1],
            "editors" => &[2_u32, 3, 4],
            "wiki" => &["nlwiki", "nlwiki", "ptwiki"],
        )
        .expect("static fixture columns have equal lengths")),
        (
        "labor_monthly",
        df!(
            "year_month" => &["2025-12", "2026-01", "2026-01", "2026-01", "2026-01", "2026-01"],
            "page_namespace" => &[Some(0_i32), Some(0), Some(0), None, Some(0), Some(1)],
            "user_type" => &["registered", "registered", "registered", "registered", "anonymous", "registered"],
            "unique_editors" => &[5_u32, 6, 4, 0, 1, 1],
            "total_edits" => &[10_u32, 12, 8, 0, 1, 1],
            "net_bytes" => &[80_i64, 90, 60, 0, 1, 1],
            "reverted_edits" => &[2_u32, 2, 2, 0, 0, 0],
            "wiki" => &["nlwiki", "nlwiki", "ptwiki", "nlwiki", "nlwiki", "nlwiki"],
        )
        .expect("static fixture columns have equal lengths")),
        (
        "page_weekly_edits",
        df!(
            "week_start" => &["2026-01-05", "2026-01-12", "2026-01-05"],
            "iso_year" => &[2026_i32, 2026, 2026],
            "iso_week" => &[2_i32, 3, 2],
            "page_id" => &[1_i64, 1, 2],
            "page_title" => &["Alpha", "Alpha", "Zulu"],
            "page_namespace" => &[0_i32, 0, 0],
            "edits" => &[5_u32, 9, 4],
            "previous_week_edits" => &[0_u32, 5, 0],
            "wow_change" => &[5_i64, 4, 4],
            "wow_rate" => &[None, Some(0.8_f64), None],
            "wiki" => &["nlwiki", "nlwiki", "ptwiki"],
        )
        .expect("static fixture columns have equal lengths")),
        (
        "patrol",
        df!(
            "year_month" => &["2026-01", "2026-01"],
            "wiki" => &["nlwiki", "ptwiki"],
            "page_namespace" => &[0_i32, 0],
            "user_type" => &["registered", "registered"],
            "total_patrols" => &[10_i64, 8],
            "unique_patrollers" => &[3_i32, 2],
            "patrol_new_pages" => &[4_i64, 3],
            "patrol_diffs" => &[6_i64, 5],
            "median_latency_hours" => &[1.5_f64, 2.0],
            "p90_latency_hours" => &[4.0_f64, 5.0],
            "patrolled_revisions" => &[8_i64, 6],
            "autopatrolled_revisions" => &[2_i64, 2],
            "total_revisions" => &[12_i64, 10],
            "patrol_coverage_pct" => &[80.0_f64, 75.0],
            "adjusted_coverage_pct" => &[85.0_f64, 80.0],
            "top1_pct" => &[40.0_f64, 45.0],
            "min_patrollers_50pct" => &[2_i32, 1],
        )
        .expect("static fixture columns have equal lengths")),
    ];
    for (name, source_frame) in &fixtures {
        let frwiki = source_frame
            .clone()
            .lazy()
            .filter(col("wiki").eq(lit("nlwiki")))
            .with_columns([lit("frwiki").alias("wiki")])
            .collect()?;
        let mut frame = source_frame.clone();
        frame.vstack_mut(&frwiki)?;
        for wiki in wiki_set(&frame)? {
            let wiki_dir = output_dir.join(&wiki);
            fs::create_dir_all(&wiki_dir)?;
            let partition = frame
                .clone()
                .lazy()
                .filter(col("wiki").eq(lit(wiki.as_str())))
                .collect()?;
            write_parquet(&wiki_dir, name, partition)?;
        }
        write_parquet(output_dir, name, frame)?;
    }
    crate::browser_data::materialize(output_dir, None)?;
    materialize(output_dir)?;
    let browser_index =
        crate::browser_data::read_index(&output_dir.join(crate::browser_data::INDEX_FILENAME))?;
    let downloadable_artifacts: Vec<Value> = fixtures
        .iter()
        .map(|(name, _)| {
            json!({
                "name": format!("{name}.parquet"),
                "license_spdx": licensing::ARTIFACT_LICENSE_SPDX,
                "media_type": "application/vnd.apache.parquet",
            })
        })
        .chain(ARTIFACTS.map(|name| {
            json!({
                "name": name,
                "license_spdx": licensing::ARTIFACT_LICENSE_SPDX,
                "media_type": "application/json",
            })
        }))
        .chain(std::iter::once(json!({
            "name": crate::browser_data::INDEX_FILENAME,
            "license_spdx": licensing::ARTIFACT_LICENSE_SPDX,
            "media_type": "application/json",
        })))
        .chain(std::iter::once(json!({
            "name": "svwiki.json",
            "license_spdx": licensing::ARTIFACT_LICENSE_SPDX,
            "media_type": "application/json",
        })))
        .chain(browser_index.entries.iter().map(|entry| {
            json!({
                "name": entry.file,
                "license_spdx": licensing::ARTIFACT_LICENSE_SPDX,
                "media_type": "application/vnd.apache.parquet",
                "rows": entry.rows,
                "bytes": entry.bytes,
                "sha256": entry.sha256,
            })
        }))
        .collect();
    let policy = licensing::publication_policy()?;
    let root_package: Value = serde_json::from_str(include_str!("../package.json"))?;
    let site_package: Value = serde_json::from_str(include_str!("../site/package.json"))?;
    let browser_closure: Value =
        serde_json::from_str(include_str!("../config/site-dependency-closure.json"))?;
    publish_json_set(
        output_dir,
        &BTreeMap::from([(
            "manifest.json",
            json!({
                "schema_version": 3,
                "generated_at": "2026-01-31T00:00:00Z",
                "license": policy.license,
                "attribution": policy.attribution,
                "independence_notice": policy.independence_notice,
                "source_datasets": policy.source_datasets,
                "trademark": policy.trademark,
                "privacy": policy.privacy,
                "toolforge_open_licensing": policy.toolforge,
                "provenance": {
                    "run_id": "site-fixture",
                    "generating_commit": licensing::generating_commit(),
                    "generated_at": "2026-01-31T00:00:00Z",
                    "selected_snapshot_versions": {"frwiki": "2026-01", "nlwiki": "2026-01", "ptwiki": "2026-01"},
                    "release_environment": {
                        "schema_version": 1,
                        "source": "deterministic-site-fixture",
                        "runtime": {
                            "node": root_package["engines"]["node"],
                            "npm": root_package["engines"]["npm"],
                            "rust": env!("CARGO_PKG_RUST_VERSION"),
                        },
                        "browser_packages": {
                            "direct": site_package["dependencies"],
                            "generated": browser_closure["generated_packages"],
                        },
                        "system": {"status": "not-applicable-to-deterministic-fixture"},
                    },
                },
                "data_dir": "fixture",
                "output_dir": "fixture",
                "lifecycle": {"wikis": {}},
                "wikis": {"frwiki": {"status": "complete"}, "nlwiki": {"status": "complete"}, "ptwiki": {"status": "complete"}},
                "merged": [],
                "browser_data": browser_index,
                "downloadable_artifacts": downloadable_artifacts,
            }),
        )]),
    )
}

pub fn write_browser_performance_fixture(output_dir: &Path) -> Result<()> {
    write_site_fixture(output_dir)?;
    for (wiki, target_rows) in [
        ("nlwiki", 6_000_usize),
        ("ptwiki", 3_000),
        ("frwiki", 21_000),
    ] {
        for definition in crate::browser_data::browser_metrics() {
            let metric = definition.name;
            let path = output_dir.join(wiki).join(definition.id.parquet_name());
            let frame = ParquetReader::new(File::open(&path)?)
                .set_low_memory(true)
                .read_parallel(ParallelStrategy::None)
                .finish()?;
            ensure!(frame.height() > 0, "performance fixture source is empty");
            let indices = (0..target_rows)
                .map(|index| (index % frame.height()) as IdxSize)
                .collect();
            let expanded = frame.take(&IdxCa::from_vec("fixture_rows".into(), indices))?;
            write_parquet(&output_dir.join(wiki), metric, expanded)?;
        }
    }
    crate::browser_data::materialize(output_dir, None)?;
    refresh_fixture_browser_manifest(output_dir)
}

fn refresh_fixture_browser_manifest(output_dir: &Path) -> Result<()> {
    let index =
        crate::browser_data::read_index(&output_dir.join(crate::browser_data::INDEX_FILENAME))?;
    let manifest_path = output_dir.join("manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&manifest_path)?)?;
    let downloads = manifest
        .get_mut("downloadable_artifacts")
        .and_then(Value::as_array_mut)
        .context("fixture manifest has no downloadable artifact list")?;
    downloads.retain(|artifact| {
        artifact["name"].as_str().is_none_or(|name| {
            name != crate::browser_data::INDEX_FILENAME && !name.starts_with("browser-data/")
        })
    });
    downloads.push(json!({
        "name": crate::browser_data::INDEX_FILENAME,
        "license_spdx": licensing::ARTIFACT_LICENSE_SPDX,
        "media_type": "application/json",
    }));
    downloads.extend(index.entries.iter().map(|entry| {
        json!({
            "name": entry.file,
            "license_spdx": licensing::ARTIFACT_LICENSE_SPDX,
            "media_type": "application/vnd.apache.parquet",
            "rows": entry.rows,
            "bytes": entry.bytes,
            "sha256": entry.sha256,
        })
    }));
    downloads.sort_by(|left, right| left["name"].as_str().cmp(&right["name"].as_str()));
    manifest["browser_data"] = serde_json::to_value(index)?;
    publish_json_set(output_dir, &BTreeMap::from([("manifest.json", manifest)]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDir;

    fn read_json(path: &Path) -> Result<Value> {
        Ok(serde_json::from_slice(&fs::read(path)?)?)
    }

    #[test]
    fn missing_merged_cohort_activity_keeps_historical_cohort_defaults() -> Result<()> {
        let input = TestDir::new()?;
        let destination = TestDir::new()?;
        write_site_fixture(input.path())?;
        let activity = input.path().join("labor_cohort_activity.parquet");
        let sidecar = crate::artifact_receipt::sidecar_path(&activity)?;
        // Model a copied publication receipt so the test exercises stale
        // sidecar cleanup before removing the unavailable aggregate.
        fs::write(&sidecar, b"fixture receipt")?;
        if sidecar.is_file() {
            fs::remove_file(sidecar)?;
        }
        fs::remove_file(activity)?;

        materialize_into(input.path(), destination.path())?;

        let labor = read_json(&destination.path().join("defaults_labor.json"))?;
        assert_eq!(labor["cohortActivity"], json!([]));
        assert!(
            labor["cohorts"]
                .as_array()
                .is_some_and(|rows| !rows.is_empty())
        );
        Ok(())
    }

    #[test]
    fn unreadable_optional_cohort_activity_returns_an_error() -> Result<()> {
        let input = TestDir::new()?;
        let not_a_directory = input.path().join("not-a-directory");
        fs::write(&not_a_directory, b"file")?;

        let error = read_optional_parquet(&not_a_directory, "labor_cohort_activity")
            .expect_err("a non-NotFound open error must not be treated as missing data");

        assert!(format!("{error:#}").contains("failed to open"));
        Ok(())
    }

    #[test]
    fn fixture_generates_complete_deterministic_dashboard_contract() -> Result<()> {
        let first = TestDir::new()?;
        let second = TestDir::new()?;

        fs::write(first.path().join("defaults_overview.json"), b"retired")?;
        write_site_fixture(first.path())?;
        write_site_fixture(second.path())?;
        assert!(!first.path().join("defaults_overview.json").exists());

        for artifact in ARTIFACTS {
            let first_bytes = fs::read(first.path().join(artifact))?;
            let second_bytes = fs::read(second.path().join(artifact))?;
            assert_eq!(first_bytes, second_bytes, "{artifact} is not deterministic");
            serde_json::from_slice::<Value>(&first_bytes)?;
        }
        let first_account = fs::read(first.path().join(ACCOUNT_CREATION_STAGING_PATH))?;
        let second_account = fs::read(second.path().join(ACCOUNT_CREATION_STAGING_PATH))?;
        assert_eq!(first_account, second_account);
        validate_account_creation_staging_report(&serde_json::from_slice(&first_account)?)?;
        let gdp = read_json(&first.path().join("defaults_gdp.json"))?;
        assert_eq!(gdp["defaultWiki"], ALL_WIKIS_SCOPE);
        assert_eq!(gdp["maxMonth"], "2026-01");
        assert_eq!(gdp["output"][1]["total_edits"], 32);
        assert_eq!(gdp["tiers"][0]["activity_tier"], "1-12 edits");
        assert_eq!(gdp["tiers"][0]["editors"], 16);
        assert_eq!(gdp["tiers"][0]["period_type"], "year");
        assert_eq!(gdp["tiers"][0]["reverted_edits"], Value::Null);
        assert_eq!(
            gdp["rangeByWiki"]
                .as_array()
                .and_then(|ranges| ranges.iter().find(|range| range["wiki"] == ALL_WIKIS_SCOPE)),
            Some(&json!({"wiki": ALL_WIKIS_SCOPE, "mn": "2025-12", "mx": "2026-01"}))
        );

        let inequality = read_json(&first.path().join("defaults_inequality.json"))?;
        let inequality_meta = read_json(&first.path().join("meta_inequality.json"))?;
        assert_eq!(
            inequality["defaultRange"],
            json!({"mn": "2026-01", "mx": "2026-01"})
        );
        assert_eq!(inequality_meta["defaultRange"], inequality["defaultRange"]);
        assert_eq!(inequality["data"][0]["total_editors"], 16);
        assert_eq!(inequality["data"][0]["gini"], Value::Null);
        assert!(inequality["data"][0]["theil"].is_number());

        let labor = read_json(&first.path().join("defaults_labor.json"))?;
        assert_eq!(labor["churn"][1]["active_editors"], 16);
        assert_eq!(labor["churn"][1]["arrivals"], 5);
        assert_eq!(labor["cohortActivity"].as_array().unwrap().len(), 5);
        assert!(
            labor["cohortActivity"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["activity_year"] == "2026")
        );

        let business = read_json(&first.path().join("defaults_business.json"))?;
        assert_eq!(business["tiers"][0]["tier"], "1-12 edits");
        assert_eq!(business["tiers"][0]["period"], "2026");
        assert_eq!(business["tiers"][0]["reverted_edits"], Value::Null);
        assert_eq!(business["yearlyBytesPerEditor"][0]["net_bytes"], 240);
        assert_eq!(business["yearlyBytesPerEditor"][0]["unique_editors"], 16);

        let variation = read_json(&first.path().join("defaults_edit_variation.json"))?;
        assert_eq!(variation["defaultWiki"], ALL_WIKIS_SCOPE);
        assert_eq!(variation["summary"][0]["rows"], 5);
        assert_eq!(variation["topVariation"][0]["week_end"], "2026-01-18");
        assert_eq!(variation["topVariation"][0]["wiki"], "frwiki");
        assert_eq!(variation["topVariation"][0]["page_title"], "Alpha");
        assert_eq!(variation["byWiki"].as_array().map(Vec::len), Some(4));

        let manifest = read_json(&first.path().join("manifest.json"))?;
        assert_eq!(manifest["generated_at"], "2026-01-31T00:00:00Z");
        assert_eq!(manifest["license"]["spdx_identifier"], "MIT");
        assert_eq!(manifest["provenance"]["run_id"], "site-fixture");
        assert_eq!(manifest["browser_data"]["schema_version"], 3);
        assert_eq!(manifest["downloadable_artifacts"][0]["license_spdx"], "MIT");
        assert_eq!(
            manifest["toolforge_open_licensing"]["open_data_license_spdx"],
            "MIT"
        );

        let patrol = read_json(&first.path().join("defaults_patrol.json"))?;
        assert!(patrol["patrol"][0]["unique_patrollers"].is_null());
        assert!(patrol["patrol"][0]["median_latency_hours"].is_null());
        assert!(patrol["patrol"][0]["min_patrollers_50pct"].is_null());

        let browser_index_path = first.path().join(crate::browser_data::INDEX_FILENAME);
        let browser_index = crate::browser_data::read_index(&browser_index_path)?;
        let global_metrics = browser_index
            .entries
            .iter()
            .filter(|entry| entry.scope == "global" && entry.wiki == ALL_WIKIS_SCOPE)
            .map(|entry| entry.metric.as_str())
            .collect::<BTreeSet<_>>();
        assert_eq!(
            global_metrics.len(),
            crate::browser_data::browser_metrics().count()
        );
        let global_inequality_file =
            File::open(first.path().join("_browser-global/inequality/2026.parquet"))?;
        let global_inequality = ParquetReader::new(global_inequality_file).finish()?;
        assert_eq!(global_inequality.column("wiki")?.str()?.get(0), Some("all"));
        assert_eq!(global_inequality.column("gini")?.f64()?.get(0), None);
        assert!(global_inequality.column("theil")?.f64()?.get(0).is_some());
        Ok(())
    }

    #[test]
    fn gdp_activity_tier_reverts_sum_when_every_source_is_known() -> Result<()> {
        let output = TestDir::new()?;
        write_site_fixture(output.path())?;
        let mut frames = Frames::read(output.path())?;
        let tier_rows = frames.tiers.height();
        frames.tiers.with_column(Column::new(
            "reverted_edits".into(),
            vec![Some(1_u32); tier_rows],
        ))?;

        let meta = common_meta(&frames.gdp, Some(&frames.gdp))?;
        let (gdp, _) = gdp_artifacts_with_meta(&frames, meta)?;
        assert!(gdp["tiers"][0]["reverted_edits"].is_number());
        Ok(())
    }

    #[test]
    fn immutable_dashboard_bundle_contains_only_a_valid_account_report() -> Result<()> {
        let input = TestDir::new()?;
        let destination = TestDir::new()?;
        write_site_fixture(input.path())?;
        materialize_into(input.path(), destination.path())?;
        let published = destination.path().join(ACCOUNT_CREATION_STAGING_PATH);
        assert!(published.is_file());
        validate_account_creation_staging_report(&serde_json::from_slice(&fs::read(published)?)?)?;

        let report_path = input.path().join(ACCOUNT_CREATION_STAGING_PATH);
        let mut report: Value = serde_json::from_slice(&fs::read(&report_path)?)?;
        let dutch = report_path.with_file_name("nlwiki.json");
        fs::write(&dutch, serde_json::to_vec(&report)?)?;
        assert!(
            materialize_into(input.path(), destination.path())
                .unwrap_err()
                .to_string()
                .contains("does not match nlwiki")
        );
        let mut localized = report.clone();
        localized["wiki"] = json!("nlwiki");
        fs::write(&dutch, serde_json::to_vec(&localized)?)?;
        materialize_into(input.path(), destination.path())?;
        assert_eq!(
            fs::read(
                destination
                    .path()
                    .join("_staging/account-creations/nlwiki.json")
            )?,
            fs::read(dutch)?
        );
        // A report published with the edition replaces the older staged one.
        localized["snapshot"] = json!("2026-02");
        let own = input.path().join("nlwiki/account_creations.json");
        crate::atomic_json::write(&own, &localized)?;
        materialize_into(input.path(), destination.path())?;
        let shown: Value = serde_json::from_slice(&fs::read(
            destination
                .path()
                .join("_staging/account-creations/nlwiki.json"),
        )?)?;
        assert_eq!(shown["snapshot"], "2026-02");
        report["rows"][0]["accounts_without_edits"] = json!(11);
        fs::write(&report_path, serde_json::to_vec(&report)?)?;
        let rejected = TestDir::new()?;
        let error = materialize_into(input.path(), rejected.path())
            .expect_err("a non-conserving account report must fail closed");
        assert!(error.to_string().contains("row conservation failed"));
        assert!(!rejected.path().join(ACCOUNT_CREATION_STAGING_PATH).exists());

        write_site_fixture(input.path())?;
        let mut invalid_blocked: Value = serde_json::from_slice(&fs::read(&report_path)?)?;
        invalid_blocked["rows"][0]["indefinitely_blocked_without_edits"] = json!(1);
        fs::write(&report_path, serde_json::to_vec(&invalid_blocked)?)?;
        let rejected = TestDir::new()?;
        let error = materialize_into(input.path(), rejected.path())
            .expect_err("a non-conserving indefinite-block split must fail closed");
        assert!(
            error
                .to_string()
                .contains("blocked row conservation failed")
        );
        assert!(!rejected.path().join(ACCOUNT_CREATION_STAGING_PATH).exists());

        let valid_report = serde_json::to_vec(&json!({
            "schema_version": 2,
            "metric_version": crate::patrol::ACCOUNT_CREATION_METRIC_VERSION,
            "license_spdx": "MIT",
            "wiki": "svwiki",
            "snapshot": "2026-01",
            "source_plan_sha256": "a".repeat(64),
            "permanent_account_creation_events": 1,
            "permanent_accounts": 1,
            "duplicate_permanent_creation_events": 0,
            "local_account_block_events": 1,
            "indefinite_block_events": 1,
            "finite_block_events": 0,
            "unblock_events": 0,
            "unclassified_block_duration_events": 0,
            "indefinitely_blocked_accounts": 1,
            "rows": [{
                "year_month": "2026-01",
                "accounts_created": 1,
                "accounts_with_edits": 1,
                "accounts_without_edits": 0,
                "indefinitely_blocked_accounts": 1,
                "indefinitely_blocked_with_edits": 1,
                "indefinitely_blocked_without_edits": 0,
                "temporary_accounts_excluded": 0
            }]
        }))
        .expect("valid account fixture should serialize");
        fs::write(&report_path, valid_report).expect("valid account fixture should be written");
        let blocked = TestDir::new()?;
        let blocked_path = blocked.path().join(ACCOUNT_CREATION_STAGING_PATH);
        fs::create_dir_all(&blocked_path)?;
        let error = materialize_into(input.path(), blocked.path())
            .expect_err("a directory cannot be replaced by the account report");
        assert!(
            error
                .to_string()
                .contains("failed to publish account-creation staging report")
        );
        let temporary = blocked_path
            .parent()
            .expect("blocked fixture has a parent")
            .join(format!(".svwiki.json.{}.tmp", std::process::id()));
        assert!(!temporary.exists());
        Ok(())
    }

    #[test]
    fn scoped_dashboard_reducers_enforce_bounds_and_zero_denominators() -> Result<()> {
        let output = TestDir::new()?;
        write_site_fixture(output.path())?;
        let mut frames = Frames::read(output.path())?;

        let gdp_meta = common_meta_with_overrides(
            &frames.gdp,
            Some(&frames.gdp),
            Some("nlwiki".to_string()),
            Some("2025-12".to_string()),
        )
        .expect("bounded GDP metadata is valid");
        let (gdp, _) = gdp_artifacts_with_meta(&frames, gdp_meta)?;
        assert_eq!(gdp["output"].as_array().map(Vec::len), Some(1));
        assert_eq!(gdp["typeShare"].as_array().map(Vec::len), Some(0));

        let labor_meta = common_meta_with_overrides(
            &frames.labor,
            Some(&frames.labor),
            Some("nlwiki".to_string()),
            Some("2025-12".to_string()),
        )
        .expect("bounded labor metadata is valid");
        let (labor, _) = labor_artifacts_with_meta(&frames, labor_meta)?;
        assert_eq!(labor["workforce"].as_array().map(Vec::len), Some(1));

        assert_eq!(cohort_rows(&frames, "nlwiki")?.len(), 2);
        assert_eq!(funnel_rows(&frames.business_funnel, "nlwiki")?.len(), 2);
        assert_eq!(
            churn_rows(&frames.churn, "nlwiki", "month", "2025-12")?.len(),
            1
        );

        frames
            .patrol
            .replace(
                "total_revisions",
                Column::new(
                    "total_revisions".into(),
                    vec![0_i64; frames.patrol.height()],
                ),
            )
            .expect("fixture patrol schema accepts a zero revision denominator");
        let (patrol, _) = patrol_artifacts(&frames)?;
        assert_eq!(patrol["patrol"][0]["patrol_coverage_pct"], 0);
        assert_eq!(patrol["patrol"][0]["adjusted_coverage_pct"], 0);

        for column in ["total_editors", "total_edits"] {
            let replacement = frames.inequality.replace(
                column,
                Column::new(column.into(), vec![0_i64; frames.inequality.height()]),
            );
            replacement?;
        }
        let (inequality, _) = inequality_artifacts(&frames)?;
        assert!(
            inequality["data"]
                .as_array()
                .is_some_and(|rows| rows.iter().all(|row| row["theil"].is_null()))
        );
        Ok(())
    }

    #[test]
    fn inequality_defaults_exclude_rows_before_the_canonical_start() -> Result<()> {
        let output = TestDir::new()?;
        write_site_fixture(output.path())?;
        let mut frames = Frames::read(output.path())?;
        frames.inequality = df!(
            "wiki" => &["nlwiki", "nlwiki", "nlwiki", "nlwiki"],
            "year_month" => &["2001-05", "2001-06", "2001-01", "2000-01"],
            "period" => &["2001-05", "2001-06", "2001", "2000"],
            "period_start" => &["2001-05", "2001-06", "2001-01", "2000-01"],
            "period_end" => &["2001-05", "2001-06", "2001-12", "2000-12"],
            "period_type" => &["month", "month", "year", "year"],
            "period_months" => &[1_i64, 1, 12, 12],
            "user_type" => &["registered", "registered", "registered", "registered"],
            "total_editors" => &[10_i64, 20_i64, 25_i64, 99_i64],
            "total_edits" => &[100_i64, 200_i64, 300_i64, 999_i64],
            "min_editors_50pct" => &[2_i64, 3_i64, 4_i64, 9_i64],
            "gini" => &[0.5_f64, 0.6_f64, 0.7_f64, 0.9_f64],
            "theil" => &[0.2_f64, 0.3_f64, 0.4_f64, 0.9_f64],
            "palma" => &[1.0_f64, 1.5_f64, 2.0_f64, 9.0_f64],
        )
        .expect("inequality boundary fixture columns have equal lengths");

        let (defaults, metadata) = inequality_artifacts(&frames)?;
        assert_eq!(
            defaults["defaultRange"],
            json!({"mn": "2001-06", "mx": "2001-06"})
        );
        assert_eq!(metadata["defaultRange"], defaults["defaultRange"]);
        assert_eq!(defaults["data"].as_array().map(Vec::len), Some(1));
        assert_eq!(defaults["data"][0]["total_editors"], 25);
        assert_eq!(defaults["data"][0]["total_edits"], 300);
        Ok(())
    }

    #[test]
    fn browser_performance_fixture_has_deterministic_nl_pt_and_fr_profiles() -> Result<()> {
        let first = TestDir::new()?;
        let second = TestDir::new()?;
        write_browser_performance_fixture(first.path())?;
        write_browser_performance_fixture(second.path())?;
        let first_index = crate::browser_data::read_index(
            &first.path().join(crate::browser_data::INDEX_FILENAME),
        )
        .expect("first performance fixture index is valid");
        let second_index = crate::browser_data::read_index(
            &second.path().join(crate::browser_data::INDEX_FILENAME),
        )
        .expect("second performance fixture index is valid");
        assert_eq!(first_index, second_index);
        for (wiki, expected) in [("nlwiki", 6_000), ("ptwiki", 3_000), ("frwiki", 21_000)] {
            assert!(
                first_index
                    .entries
                    .iter()
                    .filter(|entry| entry.wiki == wiki)
                    .all(|entry| entry.rows == expected)
            );
        }
        Ok(())
    }

    #[test]
    fn empty_page_weekly_metric_fails_closed() -> Result<()> {
        let output = TestDir::new()?;
        write_site_fixture(output.path())?;
        let default_weekly = output.path().join("frwiki/page_weekly_edits.parquet");
        let empty = ParquetReader::new(File::open(&default_weekly)?)
            .finish()?
            .head(Some(0));
        write_parquet(
            default_weekly
                .parent()
                .expect("default weekly fixture has a parent"),
            "page_weekly_edits",
            empty,
        )
        .expect("the empty fixture is written to a valid temporary directory");

        let previous = fs::read(output.path().join("defaults_edit_variation.json"))?;
        let error = materialize(output.path()).expect_err("an empty metric must fail publication");
        assert!(
            error
                .to_string()
                .contains("page_weekly_edits.parquet is empty")
        );
        assert_eq!(
            fs::read(output.path().join("defaults_edit_variation.json"))?,
            previous
        );
        Ok(())
    }

    #[test]
    fn default_weekly_partition_rejects_rows_for_another_wiki() -> Result<()> {
        let output = TestDir::new()?;
        write_site_fixture(output.path())?;
        let default_dir = output.path().join("frwiki");
        let mut mislabeled =
            ParquetReader::new(File::open(default_dir.join("page_weekly_edits.parquet"))?)
                .finish()?;
        let wiki = Column::new("wiki".into(), vec!["nlwiki"; mislabeled.height()]);
        mislabeled.replace("wiki", wiki)?;
        write_parquet(&default_dir, "page_weekly_edits", mislabeled)?;

        let error = materialize(output.path())
            .expect_err("a per-wiki partition carrying another wiki must fail");
        assert!(error.to_string().contains("unexpected wiki nlwiki"));
        Ok(())
    }

    #[test]
    fn scalar_conversion_helpers_cover_supported_and_invalid_types() -> Result<()> {
        let frame = DataFrame::new(
            1,
            vec![
                Column::new("null".into(), &[None::<i64>]),
                Column::new("string".into(), &["value"]),
                Column::new("u32".into(), &[7_u32]),
                Column::new("u64".into(), &[11_u64]),
                Column::new("i32".into(), &[-3_i32]),
                Column::new("i64".into(), &[-9_i64]),
                Column::new("f64".into(), &[1.5_f64]),
            ],
        )
        .expect("scalar fixture columns have equal lengths");

        assert_eq!(string(&frame, "null", 0)?, None);
        assert!(string(&frame, "u32", 0).is_err());
        assert_eq!(integer(&frame, "null", 0)?, None);
        assert_eq!(integer(&frame, "u32", 0)?, Some(7));
        assert_eq!(integer(&frame, "i32", 0)?, Some(-3));
        assert_eq!(integer(&frame, "i64", 0)?, Some(-9));
        assert!(integer(&frame, "string", 0).is_err());
        assert!(integer(&frame, "u64", 0).is_err());
        assert_eq!(float(&frame, "null", 0)?, None);
        assert_eq!(float(&frame, "u32", 0)?, Some(7.0));
        assert_eq!(float(&frame, "i32", 0)?, Some(-3.0));
        assert_eq!(float(&frame, "i64", 0)?, Some(-9.0));
        assert_eq!(float(&frame, "f64", 0)?, Some(1.5));
        assert!(float(&frame, "string", 0).is_err());
        assert!(float(&frame, "u64", 0).is_err());

        assert_eq!(number(f64::NAN), Value::Null);
        assert_eq!(number(4.0), json!(4));
        assert_eq!(number(1.25), json!(1.25));
        Ok(())
    }

    #[test]
    fn metadata_date_and_sort_helpers_cover_edge_cases() -> Result<()> {
        let range = df!(
            "wiki" => &[Some("awiki"), Some("awiki"), Some("awiki"), None, Some("awiki")],
            "year_month" => &[Some("2026-02"), Some("2026-01"), Some("2026-03"), Some("2026-01"), None],
            "page_namespace" => &[Some(0_i32), None, Some(1), Some(2), Some(3)],
        )
        .expect("metadata fixture columns have equal lengths");
        let meta = common_meta(&range, Some(&range))?;
        assert_eq!(meta.default_wiki, ALL_WIKIS_SCOPE);
        assert_eq!(
            meta.ranges,
            vec![
                json!({"wiki":"awiki", "mn":"2026-01", "mx":"2026-03"}),
                json!({"wiki":ALL_WIKIS_SCOPE, "mn":"2026-01", "mx":"2026-03"}),
            ]
        );
        assert!(
            meta.namespaces
                .contains(&json!({"wiki":"awiki", "page_namespace": Value::Null}))
        );
        let mixed = df!(
            "wiki" => &["awiki", "frwiktionary"],
            "year_month" => &["2026-02", "2026-01"],
            "page_namespace" => &[0_i32, 100],
        )
        .expect("mixed project columns have equal lengths");
        let meta = common_meta(&mixed, Some(&mixed))?;
        assert_eq!(
            meta.ranges.last(),
            Some(&json!({"wiki":ALL_WIKIS_SCOPE, "mn":"2026-02", "mx":"2026-02"}))
        );
        assert!(
            !meta
                .namespaces
                .contains(&json!({"wiki":ALL_WIKIS_SCOPE, "page_namespace": 100}))
        );
        assert!(selected_wiki_row(&mixed, 0, ALL_WIKIS_SCOPE)?);
        assert!(!selected_wiki_row(&mixed, 1, ALL_WIKIS_SCOPE)?);
        assert!(selected_wiki_row(&mixed, 1, "frwiktionary")?);
        let bounded = common_meta_with_overrides(
            &range,
            None,
            Some("awiki".to_string()),
            Some("2026-02".to_string()),
        )
        .expect("the fixture contains a valid bounded range");
        assert_eq!(bounded.ranges[0]["mx"], "2026-02");
        assert!(
            common_meta_with_overrides(&range, None, None, Some("invalid".to_string())).is_err()
        );
        let empty = df!(
            "wiki" => &[None::<&str>],
            "year_month" => &[None::<&str>],
        )
        .expect("empty metadata fixture columns have equal lengths");
        assert!(common_meta_with_overrides(&empty, None, None, None).is_err());

        assert!(year("20").is_err());
        assert!(quarter("2026").is_err());
        assert!(quarter("2026-00").is_err());
        assert_eq!(quarter("2026-12")?, "2026-Q4");
        assert_eq!(compare_optional_i64(Some(1), Some(2)), Ordering::Less);
        assert_eq!(compare_optional_i64(Some(1), None), Ordering::Less);
        assert_eq!(compare_optional_i64(None, Some(1)), Ordering::Greater);
        assert_eq!(compare_optional_i64(None, None), Ordering::Equal);

        let mut values = vec![json!({"a":"z", "b":"a"}), json!({"a":"a"})];
        sort_two_strings(&mut values, "a", "b");
        assert_eq!(string_field(&values[0], "missing"), "");
        assert_eq!(values[0]["a"], "a");
        Ok(())
    }

    #[test]
    fn variation_selector_retains_only_the_deterministic_top_twenty() {
        let row = |change: i64, edits: i64, title: &str, week: &str| VariationRow {
            wiki: "nlwiki".to_string(),
            week: week.to_string(),
            title: title.to_string(),
            previous_week_edits: 1,
            edits: Some(edits),
            wow_change: Some(change),
            wow_rate_bits: None,
        };
        let mut rows = Vec::new();
        for change in 0..20 {
            retain_top_variation(&mut rows, row(change, 1, "Same", "2026-01-01"));
        }
        retain_top_variation(&mut rows, row(-1, 99, "Ignored", "2026-01-01"));
        retain_top_variation(&mut rows, row(100, 1, "Best", "2026-01-01"));
        assert_eq!(rows.len(), 20);
        rows.sort_by(variation_order);
        assert_eq!(rows[0].wow_change, Some(100));
        assert_eq!(rows.last().and_then(|row| row.wow_change), Some(1));

        assert_eq!(
            variation_order(
                &row(5, 2, "Zulu", "2026-01-02"),
                &row(5, 1, "Alpha", "2026-01-01")
            ),
            Ordering::Less
        );
        assert_eq!(
            variation_order(
                &row(5, 1, "Alpha", "2026-01-02"),
                &row(5, 1, "Alpha", "2026-01-01")
            ),
            Ordering::Greater
        );
    }

    #[test]
    fn variation_partition_scan_parallelizes_chunks_without_changing_tie_order() -> Result<()> {
        let row_count = VARIATION_SCAN_CHUNK_ROWS * 2 + 32;
        let output = TestDir::new()?;
        let partition = output.path().join("nlwiki");
        fs::create_dir_all(&partition)?;
        let frame = df!(
            "wiki" => vec!["nlwiki"; row_count],
            "page_namespace" => vec![0_i32; row_count],
            "week_start" => vec!["2026-01-01"; row_count],
            "page_title" => vec!["Same"; row_count],
            "previous_week_edits" => (1..=i64::try_from(row_count)?).collect::<Vec<_>>(),
            "edits" => vec![7_i64; row_count],
            "wow_change" => vec![5_i64; row_count],
            "wow_rate" => (0..row_count).map(|row| row as f64).collect::<Vec<_>>(),
        )
        .expect("variation scan fixture columns have equal lengths");
        let mut inline = VariationScope::default();
        inline.observe(&frame, "nlwiki", &partition)?;
        write_parquet(&partition, "page_weekly_edits", frame)?;

        fs::write(output.path().join("publication-gate.json"), b"{}")?;
        record_weekly_summary(output.path(), "nlwiki", inline)?;
        let prepared = variation_for_publication(output.path(), "nlwiki")?;
        assert!(!output.path().join("_stages/variation").exists());
        fs::write(partition.join(".variation/summary.json"), b"broken")?;
        let cold = variation_for_publication(output.path(), "nlwiki")?;
        assert_eq!(variation_payload(&prepared)?, variation_payload(&cold)?);
        let cache = output
            .path()
            .join("_stages/variation")
            .join(hex::encode("nlwiki"))
            .join("summary.json");
        let before = fs::metadata(&cache)?.modified()?;
        let warm = variation_for_publication(output.path(), "nlwiki")?;
        assert_eq!(fs::metadata(&cache)?.modified()?, before);
        assert_eq!(variation_payload(&warm)?, variation_payload(&cold)?);
        fs::write(&cache, b"partial")?;
        let repaired = variation_for_publication(output.path(), "nlwiki")?;
        assert_eq!(variation_payload(&repaired)?, variation_payload(&cold)?);
        let source = partition.join("page_weekly_edits.parquet");
        let original = fs::read(&source)?;
        fs::write(&source, b"changed")?;
        assert!(variation_for_publication(output.path(), "nlwiki").is_err());
        fs::write(source, original)?;
        let scope = scan_variation_partition(output.path(), "nlwiki")?;

        assert_eq!(scope.matching_rows, i64::try_from(row_count)?);
        assert_eq!(scope.min_week.as_deref(), Some("2026-01-01"));
        assert_eq!(scope.max_week.as_deref(), Some("2026-01-01"));
        assert_eq!(scope.top.len(), 20);
        for (index, row) in scope.top.iter().enumerate() {
            assert_eq!(row.previous_week_edits, (index + 1) as i64);
            assert_eq!(row.wow_rate_bits.map(f64::from_bits), Some(index as f64));
        }
        Ok(())
    }

    #[test]
    fn variation_partition_scan_logs_progress_on_the_hundredth_batch() -> Result<()> {
        let row_count = 100;
        let output = TestDir::new()?;
        let partition = output.path().join("nlwiki");
        fs::create_dir_all(&partition)?;
        let frame = df!(
            "wiki" => vec!["nlwiki"; row_count],
            "page_namespace" => vec![0_i32; row_count],
            "week_start" => vec!["2026-01-01"; row_count],
            "page_title" => vec!["Same"; row_count],
            "previous_week_edits" => vec![1_i64; row_count],
            "edits" => vec![7_i64; row_count],
            "wow_change" => vec![5_i64; row_count],
            "wow_rate" => vec![1.0_f64; row_count],
        )
        .expect("variation scan progress fixture columns have equal lengths");
        write_parquet(&partition, "page_weekly_edits", frame)?;

        let scope = scan_variation_partition_with_batch_rows(output.path(), "nlwiki", 1)?;

        assert_eq!(scope.matching_rows, i64::try_from(row_count)?);
        assert_eq!(scope.top.len(), 20);
        Ok(())
    }

    #[test]
    fn atomic_json_publication_cleans_staged_files_on_rename_failure() -> Result<()> {
        let output = TestDir::new()?;
        fs::create_dir(output.path().join("blocked.json"))?;
        let artifacts = BTreeMap::from([
            ("blocked.json", json!({"blocked": true})),
            ("later.json", json!({"later": true})),
        ]);

        let error = publish_json_set(output.path(), &artifacts)
            .expect_err("a directory cannot be replaced by a staged JSON file");
        assert!(
            error
                .to_string()
                .contains("failed to publish dashboard artifact")
        );
        assert!(
            !output
                .path()
                .join(format!(".later.json.{}.tmp", std::process::id()))
                .exists()
        );
        Ok(())
    }

    #[test]
    fn artifact_queries_propagate_malformed_input_errors() -> Result<()> {
        let output = TestDir::new()?;
        write_site_fixture(output.path())?;

        let mut labor_frames = Frames::read(output.path())?;
        labor_frames.churn.drop_in_place("period")?;
        assert!(labor_artifacts(&labor_frames).is_err());

        let mut business_churn_frames = Frames::read(output.path())?;
        business_churn_frames.churn.drop_in_place("period")?;
        assert!(business_artifacts(&business_churn_frames).is_err());

        let mut business_funnel_frames = Frames::read(output.path())?;
        business_funnel_frames
            .business_funnel
            .drop_in_place("cohort_size")?;
        assert!(business_artifacts(&business_funnel_frames).is_err());
        Ok(())
    }

    #[test]
    fn fixture_writer_reports_parquet_publication_failures() -> Result<()> {
        let output = TestDir::new()?;
        fs::create_dir(output.path().join("business_funnel.parquet"))?;
        assert!(write_site_fixture(output.path()).is_err());
        Ok(())
    }
}
