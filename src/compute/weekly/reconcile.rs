//! The page-week formula applied to one stable bucket, wherever its rows were held.

use super::*;

pub(super) fn reconcile_weekly_frame(
    staged: DataFrame,
    bucket: &PreparedWeeklyBucket,
    wiki: &str,
    started: Instant,
) -> Result<WeeklyBucketResult> {
    anyhow::ensure!(
        staged.height() == bucket.staged_rows,
        "page_weekly_edits bucket {}/{} row count changed: expected {}",
        bucket.primary_bucket,
        bucket.secondary_bucket,
        bucket.staged_rows
    );
    let edits_before = sum_edits_column(std::slice::from_ref(&staged))?;
    let merged = staged
        .lazy()
        .group_by(weekly_group_keys())
        .agg([col("edits").sum()])
        .collect()?;
    let merged = sort_frame(merged, weekly_sort_keys())?;
    let weeks = merged.column("week_start")?.date()?.physical();
    let minimum_week_start = weeks.min();
    let maximum_week_start = weeks.max();
    let edits_after = sum_edits_column(std::slice::from_ref(&merged))?;
    anyhow::ensure!(
        edits_before == edits_after,
        "page_weekly_edits bucket {}/{} lost or duplicated edits: {edits_before} before, {edits_after} after",
        bucket.primary_bucket,
        bucket.secondary_bucket
    );
    let frame = add_weekly_change_columns(merged, wiki)?;
    Ok(WeeklyBucketResult {
        logical_bucket: bucket.logical_bucket,
        primary_bucket: bucket.primary_bucket,
        secondary_bucket: bucket.secondary_bucket,
        staged_rows: bucket.staged_rows,
        edits: edits_after,
        minimum_week_start,
        maximum_week_start,
        frame,
        elapsed_ms: started.elapsed().as_millis() as u64,
        memory: MemorySnapshot::capture(),
    })
}
