//! Column-wise checks of the page-week table, by far the largest output.
//!
//! The generic checks look a column up by name for every value. That is fine
//! for tables of a few thousand rows, but took seconds per ten million.

use super::{close_enough, metric_bounds, non_negative_metric_column};
use chrono::NaiveDate;
use polars::prelude::*;

/// Whether every row certainly satisfies the page-week contract.
///
/// `false` proves nothing: the caller then runs the generic checks, which
/// decide and name the failing row. An unexpected schema also ends up there.
pub(super) fn rows_certainly_hold(frame: &DataFrame) -> bool {
    let others_hold = frame.columns().iter().all(|column| {
        let name = column.name().as_str();
        matches!(
            name,
            "edits" | "previous_week_edits" | "wow_change" | "wow_rate"
        ) || column.dtype() == &DataType::String
            || (column.dtype().is_integer()
                && !non_negative_metric_column(name)
                && metric_bounds(name).is_none())
    });
    others_hold && changes_certainly_hold(frame).unwrap_or(false)
}

fn changes_certainly_hold(frame: &DataFrame) -> PolarsResult<bool> {
    // Unsigned counts cannot be negative, and integers are always finite.
    let edits = frame.column("edits")?.u32()?;
    let previous = frame.column("previous_week_edits")?.u32()?;
    let changes = frame.column("wow_change")?.i64()?;
    let rates = frame.column("wow_rate")?.f64()?;
    let counts = edits.iter().zip(previous.iter());
    Ok(counts
        .zip(changes.iter().zip(rates.iter()))
        .all(|((edits, previous), (change, rate))| {
            let (Some(edits), Some(previous), Some(change)) = (edits, previous, change) else {
                return false;
            };
            change == i64::from(edits) - i64::from(previous)
                && rate.is_none_or(|rate| {
                    rate.is_finite()
                        && previous > 0
                        && close_enough(rate, change as f64 / f64::from(previous))
                })
        }))
}

/// Parse a `YYYY-MM-DD` day, leaving every other form to the general parser.
pub(super) fn parse_day(value: &str) -> chrono::ParseResult<NaiveDate> {
    let bytes = value.as_bytes();
    let number = |range: std::ops::Range<usize>| {
        bytes[range].iter().try_fold(0_u32, |total, byte| {
            byte.is_ascii_digit()
                .then(|| total * 10 + u32::from(byte - b'0'))
        })
    };
    if bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && let (Some(year), Some(month), Some(day)) = (number(0..4), number(5..7), number(8..10))
        && let Some(date) = NaiveDate::from_ymd_opt(year as i32, month, day)
    {
        return Ok(date);
    }
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
}

#[cfg(test)]
mod tests {
    use super::super::{MetricId, validate_metric_invariants};
    use super::*;

    type Row = (Option<u32>, Option<u32>, Option<i64>, Option<f64>);

    fn table(rows: &[Row]) -> DataFrame {
        df!(
            "week_start" => vec!["2024-01-01"; rows.len()],
            "iso_week" => vec![1_i32; rows.len()],
            "page_id" => vec![Some(-1_i64); rows.len()],
            "edits" => rows.iter().map(|row| row.0).collect::<Vec<_>>(),
            "previous_week_edits" => rows.iter().map(|row| row.1).collect::<Vec<_>>(),
            "wow_change" => rows.iter().map(|row| row.2).collect::<Vec<_>>(),
            "wow_rate" => rows.iter().map(|row| row.3).collect::<Vec<_>>(),
        )
        .expect("page-week fixture should be valid")
    }

    #[test]
    fn column_checks_agree_with_the_generic_checks() {
        let good = (Some(6), Some(4), Some(2), Some(0.5));
        let cases: [(Row, bool); 9] = [
            (good, true),
            ((Some(3), Some(0), Some(3), None), true),
            ((Some(3), Some(0), Some(3), Some(1.0)), false),
            ((Some(6), Some(4), Some(1), Some(0.25)), false),
            ((Some(6), Some(4), Some(2), Some(0.6)), false),
            ((Some(6), Some(4), Some(2), Some(f64::NAN)), false),
            ((None, Some(4), Some(2), None), false),
            ((Some(6), None, Some(2), None), false),
            ((Some(6), Some(4), None, None), false),
        ];
        for (row, valid) in cases {
            let frame = table(&[good, row]);
            assert_eq!(rows_certainly_hold(&frame), valid, "{row:?}");
            let decided = validate_metric_invariants(&frame, MetricId::PageWeeklyEdits, 0);
            assert_eq!(decided.is_ok(), valid, "{row:?}");
        }
    }

    #[test]
    fn an_unexpected_schema_is_left_to_the_generic_checks() {
        let mut frame = table(&[(Some(6), Some(4), Some(2), Some(0.5))]);
        let bounded = Column::new("gini".into(), [2.0_f64]);
        frame.with_column(bounded).expect("column should fit");
        assert!(!rows_certainly_hold(&frame));
        assert!(!rows_certainly_hold(&DataFrame::empty()));
    }

    #[test]
    fn days_parse_like_the_general_parser() {
        for value in [
            "2024-02-29",
            "2023-02-29",
            "2024-13-01",
            "2024-1-02",
            "20x4-01-02",
            "2024-01-02 ",
            "",
            "ééééé",
        ] {
            let general = NaiveDate::parse_from_str(value, "%Y-%m-%d");
            assert_eq!(parse_day(value), general, "{value}");
        }
    }
}
