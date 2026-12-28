//! One read of a calendar month, shared by every statistic computed from it.

use super::weekly::parquet_paths_row_count;
use super::*;

/// Months above this size keep streaming from disk, so that the few very large
/// editions never hold a whole month. The shared projection is mostly numeric
/// and stays below about 100 MB at this limit.
const MAX_ROWS: u64 = 1_000_000;

/// Load a month's shared columns once when it is small, or scan it lazily.
///
/// Seven statistics consume the returned frame. A lazy scan is read and
/// decompressed again by each of them, which on Toolforge's network disk cost
/// more than the statistics themselves.
pub(super) fn load(files: &[PathBuf]) -> Result<LazyFrame> {
    load_up_to(files, MAX_ROWS)
}

fn load_up_to(files: &[PathBuf], max_rows: u64) -> Result<LazyFrame> {
    let month = load_partition_lazy(files)?;
    if parquet_paths_row_count(files)? > max_rows {
        return Ok(month);
    }
    Ok(collect_streaming(month)?.lazy())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDir;

    #[test]
    fn a_small_month_is_read_once_and_a_large_one_streams() -> Result<()> {
        let dir = TestDir::new()?;
        let path = dir.path().join("part-0.parquet");
        let mut frame = df!(
            "event_entity" => ["revision", "page", "revision"],
            "event_type" => ["create", "create", "create"],
            "event_timestamp" => ["2024-01-01 00:00:00.0"; 3],
            "event_user_id" => [Some(1_i64), Some(2), None],
            "event_user_text" => ["A", "B", "203.0.113.7"],
            "event_user_is_bot_by" => [None::<&str>, Some("name"), None],
            "event_user_is_anonymous" => ["false", "false", "true"],
            "event_user_is_temporary" => ["false"; 3],
            "page_namespace" => [0_i32, 0, 1],
            "revision_id" => [10_i64, 11, 12],
            "revision_text_bytes_diff" => [5_i64, 6, -7],
            "revision_is_identity_reverted" => ["false", "false", "true"],
            "revision_minor_edit" => ["true", "false", "false"],
        )?;
        ParquetWriter::new(File::create(&path)?).finish(&mut frame)?;
        let files = [path.clone()];

        let held = load_up_to(&files, 3)?;
        let streamed = load_up_to(&files, 2)?;
        let expected = streamed.clone().collect()?;
        assert_eq!(expected.height(), 2);
        fs::remove_file(&path)?;
        assert!(held.collect()?.equals_missing(&expected));
        assert!(streamed.collect().is_err());
        Ok(())
    }
}
