//! Page-week aggregation without scratch files, for histories that fit in memory.
//!
//! The disk route writes and re-reads several hundred small files whatever the
//! size of the wiki. On Toolforge's network disk that fixed cost dominated the
//! run of every small edition. This route keeps the monthly contributions in
//! memory, then applies the same formula to the same buckets in the same order,
//! so the published file is byte-identical.

use super::*;

/// Largest history held in memory. Rows never outnumber edits, so this and
/// `BYTES_PER_EDIT` bound the reservation at three gibibytes. Workers with less
/// free memory refuse the reservation and use the disk route.
pub(super) const MAX_EDITS: u64 = 33_554_432;
/// Measured on Toolforge from the start of this step to its peak: 69 bytes per
/// edit for nnwiki, 67 for rowiki and 51 for huwiki. The rest is margin.
const BYTES_PER_EDIT: u64 = 96;
/// Finished buckets handed to the output writer at once.
const BUCKETS_PER_APPEND: usize = 32;

pub(super) struct HeldContributions {
    frames: Vec<DataFrame>,
    _permit: BucketPermit,
}

/// Reserve memory for the whole history, or return `None` to use the disk route.
pub(super) fn hold_contributions(
    config: &WeeklyAggregationConfig,
    source_rows: &[u64],
    governor: &ResourceGovernor,
) -> Option<HeldContributions> {
    let edits = source_rows
        .iter()
        .try_fold(0_u64, |total, rows| total.checked_add(*rows))?;
    if edits > config.in_memory_edit_limit {
        return None;
    }
    match governor.admit_bucket(edits.checked_mul(BYTES_PER_EDIT)?, 0) {
        Ok(permit) => Some(HeldContributions {
            frames: Vec::with_capacity(source_rows.len()),
            _permit: permit,
        }),
        Err(error) => {
            info!(edits, reason = %error, "page_weekly_edits: using disk-backed buckets");
            None
        }
    }
}

impl HeldContributions {
    pub(super) fn push(&mut self, contribution: DataFrame) {
        self.frames.push(contribution);
    }

    /// Reconcile every non-empty bucket in ascending logical order.
    pub(super) fn reconcile(
        self,
        config: &WeeklyAggregationConfig,
        wiki: &str,
        bucket_rows: &mut [usize],
        mut append: impl FnMut(Vec<WeeklyBucketResult>) -> Result<()>,
    ) -> Result<()> {
        let (primary_count, secondary_count) =
            (config.primary_bucket_count, config.secondary_bucket_count);
        let mut contributions = concat_frames(self.frames)?;
        contributions.rechunk_mut();
        let mut row_indices: Vec<Vec<IdxSize>> = vec![Vec::new(); config.logical_bucket_count()];
        for (row, page_id) in contributions.column("page_id")?.i64()?.iter().enumerate() {
            let bucket = stable_weekly_bucket(page_id, primary_count) * secondary_count
                + stable_weekly_secondary_bucket(page_id, primary_count, secondary_count);
            row_indices[bucket].push(IdxSize::try_from(row)?);
        }
        let mut finished = Vec::with_capacity(BUCKETS_PER_APPEND);
        for (logical_bucket, indices) in row_indices.into_iter().enumerate() {
            bucket_rows[logical_bucket] = indices.len();
            if indices.is_empty() {
                continue;
            }
            let started = Instant::now();
            let bucket = PreparedWeeklyBucket {
                logical_bucket,
                primary_bucket: logical_bucket / secondary_count,
                secondary_bucket: logical_bucket % secondary_count,
                staged_rows: indices.len(),
                staged_path: None,
            };
            let rows = IdxCa::from_vec("weekly_bucket_rows".into(), indices);
            let staged = contributions.take(&rows)?;
            finished.push(reconcile_weekly_frame(staged, &bucket, wiki, started)?);
            if finished.len() == BUCKETS_PER_APPEND {
                append(std::mem::take(&mut finished))?;
            }
        }
        append(finished)
    }
}
