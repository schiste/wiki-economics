use anyhow::{Context, Result, ensure};
use polars::prelude::{
    BooleanChunked, DataFrame, DataType, Int32Chunked, Int64Chunked, StringChunked,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::{schema, storage};

pub(crate) const LOGICAL_SCHEMA_VERSION: u32 = 3;
pub(crate) const ENCODING_VERSION: &str = "metric-input-canonical-row-v2-historical-actor";
const RECEIPT_SCHEMA_VERSION: u32 = 1;
const BATCH_ROWS: usize = 100_000;
const DIGEST_BYTES: usize = 1 << 16;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MonthIdentity {
    pub(crate) schema_version: u32,
    pub(crate) wiki: String,
    pub(crate) event_month: String,
    pub(crate) logical_schema_version: u32,
    pub(crate) encoding_version: String,
    pub(crate) ordering_contract: String,
    pub(crate) digest: String,
    pub(crate) rows: u64,
    pub(crate) edits: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MonthInventory {
    pub(crate) schema_version: u32,
    pub(crate) wiki: String,
    pub(crate) snapshot: String,
    pub(crate) generation_manifest_sha256: String,
    pub(crate) identities: Vec<MonthIdentity>,
}

#[derive(Eq, Ord, PartialEq, PartialOrd)]
struct CanonicalRow<'a> {
    event_timestamp: Option<&'a str>,
    event_user_id: Option<i64>,
    event_user_text_historical: Option<&'a str>,
    event_user_text: Option<&'a str>,
    event_user_is_bot_by: Option<&'a str>,
    event_user_is_anonymous: Option<bool>,
    event_user_is_temporary: Option<bool>,
    page_id: Option<i64>,
    page_title: Option<&'a str>,
    page_namespace: Option<i32>,
    revision_id: Option<i64>,
    revision_text_bytes_diff: Option<i64>,
    is_reverted: Option<bool>,
    is_minor: Option<bool>,
}

impl CanonicalRow<'_> {
    fn encode(&self, bytes: &mut Vec<u8>) {
        encode_string(bytes, self.event_timestamp);
        encode(bytes, self.event_user_id.map(i64::to_be_bytes));
        encode_string(bytes, self.event_user_text_historical);
        encode_string(bytes, self.event_user_text);
        encode_string(bytes, self.event_user_is_bot_by);
        encode(
            bytes,
            self.event_user_is_anonymous.map(|value| [u8::from(value)]),
        );
        encode(
            bytes,
            self.event_user_is_temporary.map(|value| [u8::from(value)]),
        );
        encode(bytes, self.page_id.map(i64::to_be_bytes));
        encode_string(bytes, self.page_title);
        encode(bytes, self.page_namespace.map(i32::to_be_bytes));
        encode(bytes, self.revision_id.map(i64::to_be_bytes));
        encode(bytes, self.revision_text_bytes_diff.map(i64::to_be_bytes));
        encode(bytes, self.is_reverted.map(|value| [u8::from(value)]));
        encode(bytes, self.is_minor.map(|value| [u8::from(value)]));
    }
}

fn encode<const N: usize>(bytes: &mut Vec<u8>, value: Option<[u8; N]>) {
    bytes.push(u8::from(value.is_some()));
    bytes.extend(value.into_iter().flatten());
}

fn encode_string(bytes: &mut Vec<u8>, value: Option<&str>) {
    encode(bytes, value.map(|value| (value.len() as u64).to_be_bytes()));
    bytes.extend_from_slice(value.unwrap_or_default().as_bytes());
}

/// The typed columns of one batch, looked up once instead of for every row.
struct Columns {
    rows: usize,
    event_timestamp: StringChunked,
    event_user_id: Int64Chunked,
    event_user_text_historical: StringChunked,
    event_user_text: StringChunked,
    event_user_is_bot_by: StringChunked,
    event_user_is_anonymous: BooleanChunked,
    event_user_is_temporary: BooleanChunked,
    page_id: Int64Chunked,
    page_title: StringChunked,
    page_namespace: Int32Chunked,
    revision_id: Int64Chunked,
    revision_text_bytes_diff: Int64Chunked,
    is_reverted: BooleanChunked,
    is_minor: BooleanChunked,
}

impl Columns {
    fn new(frame: &DataFrame) -> Result<Self> {
        Ok(Self {
            rows: frame.height(),
            event_timestamp: frame.column("event_timestamp")?.str()?.clone(),
            event_user_id: frame.column("event_user_id")?.i64()?.clone(),
            event_user_text_historical: frame.column("event_user_text_historical")?.str()?.clone(),
            event_user_text: frame.column("event_user_text")?.str()?.clone(),
            event_user_is_bot_by: frame.column("event_user_is_bot_by")?.str()?.clone(),
            event_user_is_anonymous: frame.column("event_user_is_anonymous")?.bool()?.clone(),
            event_user_is_temporary: frame.column("event_user_is_temporary")?.bool()?.clone(),
            page_id: frame.column("page_id")?.i64()?.clone(),
            page_title: frame.column("page_title")?.str()?.clone(),
            page_namespace: frame.column("page_namespace")?.i32()?.clone(),
            revision_id: frame.column("revision_id")?.i64()?.clone(),
            revision_text_bytes_diff: frame.column("revision_text_bytes_diff")?.i64()?.clone(),
            is_reverted: frame.column("is_reverted")?.bool()?.clone(),
            is_minor: frame.column("is_minor")?.bool()?.clone(),
        })
    }

    fn row(&self, row: usize) -> CanonicalRow<'_> {
        CanonicalRow {
            event_timestamp: self.event_timestamp.get(row),
            event_user_id: self.event_user_id.get(row),
            event_user_text_historical: self.event_user_text_historical.get(row),
            event_user_text: self.event_user_text.get(row),
            event_user_is_bot_by: self.event_user_is_bot_by.get(row),
            event_user_is_anonymous: self.event_user_is_anonymous.get(row),
            event_user_is_temporary: self.event_user_is_temporary.get(row),
            page_id: self.page_id.get(row),
            page_title: self.page_title.get(row),
            page_namespace: self.page_namespace.get(row),
            revision_id: self.revision_id.get(row),
            revision_text_bytes_diff: self.revision_text_bytes_diff.get(row),
            is_reverted: self.is_reverted.get(row),
            is_minor: self.is_minor.get(row),
        }
    }
}

struct SortedRun {
    reader: storage::SequentialParquetReader,
    /// The batch that holds the current row; `None` after the last row.
    columns: Option<Columns>,
    row: usize,
}

impl SortedRun {
    fn new(path: &Path) -> Result<Self> {
        let reader_result = storage::SequentialParquetReader::new(
            path,
            Some(
                schema::METRIC_INPUT_COLUMNS
                    .iter()
                    .map(|column| (*column).to_string())
                    .collect(),
            ),
            BATCH_ROWS,
        );
        let reader = reader_result?;
        validate_schema(&reader.schema_frame()?)?;
        let mut run = Self {
            reader,
            columns: None,
            row: 0,
        };
        run.columns = run.next_columns()?;
        Ok(run)
    }

    fn next_columns(&mut self) -> Result<Option<Columns>> {
        let batch = self.reader.next_batch()?;
        let batch = batch.filter(|batch| batch.height() > 0);
        batch.as_ref().map(Columns::new).transpose()
    }

    fn current(&self) -> Option<CanonicalRow<'_>> {
        self.columns.as_ref().map(|columns| columns.row(self.row))
    }

    fn advance(&mut self) -> Result<()> {
        let columns = self.columns.take().context("no current canonical row")?;
        let previous = columns.row(self.row);
        self.row += 1;
        let next = if self.row < columns.rows {
            None
        } else {
            self.row = 0;
            Some(self.next_columns()?)
        };
        let following = match &next {
            None => Some(columns.row(self.row)),
            Some(next) => next.as_ref().map(|next| next.row(0)),
        };
        ensure!(
            following.is_none_or(|following| previous <= following),
            "canonical month input fragment violates the logical row order"
        );
        self.columns = next.unwrap_or(Some(columns));
        Ok(())
    }
}

fn validate_schema(frame: &DataFrame) -> Result<()> {
    let expected = [
        ("event_timestamp", DataType::String),
        ("event_user_id", DataType::Int64),
        ("event_user_text_historical", DataType::String),
        ("event_user_text", DataType::String),
        ("event_user_is_bot_by", DataType::String),
        ("event_user_is_anonymous", DataType::Boolean),
        ("event_user_is_temporary", DataType::Boolean),
        ("page_id", DataType::Int64),
        ("page_title", DataType::String),
        ("page_namespace", DataType::Int32),
        ("revision_id", DataType::Int64),
        ("revision_text_bytes_diff", DataType::Int64),
        ("is_reverted", DataType::Boolean),
        ("is_minor", DataType::Boolean),
    ];
    ensure!(
        frame.width() == expected.len(),
        "canonical month schema width changed"
    );
    for (name, data_type) in expected {
        let column = frame
            .column(name)
            .with_context(|| format!("canonical month schema is missing {name}"))?;
        ensure!(
            column.dtype() == &data_type,
            "canonical month column {name} has {:?}, expected {data_type:?}",
            column.dtype()
        );
    }
    Ok(())
}

fn digest_header(digest: &mut Sha256) {
    digest.update(b"wiki-economics\0canonical-month\0");
    digest.update(LOGICAL_SCHEMA_VERSION.to_be_bytes());
    digest.update((ENCODING_VERSION.len() as u64).to_be_bytes());
    digest.update(ENCODING_VERSION.as_bytes());
    for column in schema::METRIC_INPUT_COLUMNS {
        digest.update((column.len() as u64).to_be_bytes());
        digest.update(column.as_bytes());
    }
}

pub(crate) fn compute(
    wiki: &str,
    event_month: &str,
    mut files: Vec<PathBuf>,
) -> Result<MonthIdentity> {
    ensure!(
        event_month.len() == 7
            && event_month.as_bytes()[4] == b'-'
            && event_month
                .bytes()
                .enumerate()
                .all(|(index, byte)| index == 4 || byte.is_ascii_digit()),
        "invalid canonical event month {event_month:?}"
    );
    ensure!(!files.is_empty(), "canonical month has no fragments");
    files.sort();
    files.dedup();
    let mut runs = files
        .iter()
        .map(|path| SortedRun::new(path))
        .collect::<Result<Vec<_>>>()?;
    let mut digest = Sha256::new();
    digest_header(&mut digest);
    let mut encoded = Vec::new();
    let mut rows = 0_u64;
    loop {
        let current = runs.iter().enumerate();
        let current = current.filter_map(|(run, reader)| Some((reader.current()?, run)));
        let Some((row, run)) = current.min() else {
            break;
        };
        let timestamp = row
            .event_timestamp
            .context("canonical month row has no event timestamp")?;
        ensure!(
            timestamp.starts_with(event_month),
            "canonical month row escaped event-month partition"
        );
        row.encode(&mut encoded);
        if encoded.len() >= DIGEST_BYTES {
            digest.update(&encoded);
            encoded.clear();
        }
        rows += 1;
        runs[run].advance()?;
    }
    digest.update(&encoded);
    ensure!(rows > 0, "canonical month cannot be empty");
    Ok(MonthIdentity {
        schema_version: RECEIPT_SCHEMA_VERSION,
        wiki: wiki.to_string(),
        event_month: event_month.to_string(),
        logical_schema_version: LOGICAL_SCHEMA_VERSION,
        encoding_version: ENCODING_VERSION.to_string(),
        ordering_contract: "null-first-lexicographic-all-13-columns-v1".to_string(),
        digest: hex::encode(digest.finalize()),
        rows,
        edits: rows,
    })
}

pub(crate) fn receipt_path(
    data_dir: &Path,
    wiki: &str,
    snapshot: &str,
    event_month: &str,
) -> Result<PathBuf> {
    storage::validate_snapshot_version(snapshot)?;
    ensure!(
        event_month
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'-'),
        "unsafe canonical event month"
    );
    Ok(data_dir
        .join("incremental")
        .join("month-identities")
        .join(wiki)
        .join(snapshot)
        .join(format!("{event_month}.json")))
}

pub(crate) fn inventory_path(data_dir: &Path, wiki: &str, snapshot: &str) -> Result<PathBuf> {
    storage::validate_snapshot_version(snapshot)?;
    Ok(data_dir
        .join("incremental")
        .join("month-identities")
        .join(wiki)
        .join(snapshot)
        .join("inventory.json"))
}

pub(crate) fn write_receipt(path: &Path, identity: &MonthIdentity) -> Result<()> {
    let parent = path.parent().context("month identity has no parent")?;
    fs::create_dir_all(parent)?;
    let name = path
        .file_name()
        .context("month identity has no filename")?
        .to_string_lossy();
    let temporary = parent.join(format!(".{name}.{}.tmp", std::process::id()));
    let mut bytes = serde_json::to_vec_pretty(identity)?;
    bytes.push(b'\n');
    let result = (|| -> Result<()> {
        let mut file = File::create(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, path)?;
        File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub(crate) fn read_receipt(path: &Path) -> Result<MonthIdentity> {
    let identity: MonthIdentity = serde_json::from_slice(&fs::read(path)?)
        .with_context(|| format!("invalid canonical month receipt {}", path.display()))?;
    ensure!(
        identity.schema_version == RECEIPT_SCHEMA_VERSION
            && identity.logical_schema_version == LOGICAL_SCHEMA_VERSION
            && identity.encoding_version == ENCODING_VERSION
            && identity.digest.len() == 64
            && identity.digest.bytes().all(|byte| byte.is_ascii_hexdigit())
            && identity.rows > 0
            && identity.edits == identity.rows,
        "canonical month receipt violates its contract"
    );
    Ok(identity)
}

fn validate_inventory(
    data_dir: &Path,
    wiki: &str,
    snapshot: &str,
    generation_manifest_sha256: &str,
    inventory: &MonthInventory,
) -> Result<()> {
    ensure!(
        inventory.schema_version == RECEIPT_SCHEMA_VERSION
            && inventory.wiki == wiki
            && inventory.snapshot == snapshot
            && inventory.generation_manifest_sha256 == generation_manifest_sha256
            && !inventory.identities.is_empty(),
        "canonical month inventory identity changed"
    );
    let mut previous = None;
    for identity in &inventory.identities {
        ensure!(
            identity.wiki == wiki
                && previous
                    .as_deref()
                    .is_none_or(|month| month < identity.event_month.as_str()),
            "canonical month inventory is duplicated or unordered"
        );
        let path = receipt_path(data_dir, wiki, snapshot, &identity.event_month)?;
        ensure!(
            read_receipt(&path)? == *identity,
            "canonical month receipt and inventory disagree"
        );
        previous = Some(identity.event_month.clone());
    }
    Ok(())
}

pub(crate) fn ensure_snapshot_inventory(
    data_dir: &Path,
    wiki: &str,
    snapshot: &str,
) -> Result<MonthInventory> {
    storage::validate_snapshot_version(snapshot)?;
    let manifest = storage::read_generation_manifest(data_dir, wiki, snapshot)?;
    ensure!(
        manifest.schema_version == 3,
        "cross-snapshot identities require a compacted schema-v3 generation"
    );
    let manifest_path = storage::generation_manifest_path(data_dir, wiki, snapshot)?;
    let (_, generation_manifest_sha256) = storage::sha256_file(&manifest_path)?;
    let inventory_path = inventory_path(data_dir, wiki, snapshot)?;
    if inventory_path.is_file() {
        let bytes = fs::read(&inventory_path)?;
        let parsed = serde_json::from_slice(&bytes);
        let inventory: MonthInventory = parsed.with_context(|| {
            format!(
                "invalid canonical month inventory {}",
                inventory_path.display()
            )
        })?;
        let validation = validate_inventory(
            data_dir,
            wiki,
            snapshot,
            &generation_manifest_sha256,
            &inventory,
        );
        validation?;
        return Ok(inventory);
    }

    let partitions_result = storage::snapshot_partition_specs(
        data_dir,
        wiki,
        snapshot,
        storage::GenerationLayer::MetricInput,
    );
    let partitions = partitions_result?;
    ensure!(
        !partitions.is_empty(),
        "compacted generation has no metric-input months"
    );
    let identities = storage::side_by_side(&partitions, |partition| {
        let identity = compute(wiki, &partition.year_month, partition.files.clone())?;
        let path = receipt_path(data_dir, wiki, snapshot, &identity.event_month)?;
        write_receipt(&path, &identity)?;
        Ok(identity)
    })?;
    let inventory = MonthInventory {
        schema_version: RECEIPT_SCHEMA_VERSION,
        wiki: wiki.to_string(),
        snapshot: snapshot.to_string(),
        generation_manifest_sha256,
        identities,
    };
    let validation = validate_inventory(
        data_dir,
        wiki,
        snapshot,
        &inventory.generation_manifest_sha256,
        &inventory,
    );
    validation?;
    write_receipt_json(&inventory_path, &inventory)?;
    Ok(inventory)
}

fn write_receipt_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let parent = path.parent().context("canonical receipt has no parent")?;
    fs::create_dir_all(parent)?;
    let name = path
        .file_name()
        .context("canonical receipt has no filename")?
        .to_string_lossy();
    let temporary = parent.join(format!(".{name}.{}.tmp", std::process::id()));
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    let result = (|| -> Result<()> {
        let mut file = File::create(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, path)?;
        File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDir;
    use anyhow::Result;
    use polars::prelude::{Column, ParquetCompression, ParquetWriter};

    fn frame(revisions: &[i64]) -> Result<DataFrame> {
        let len = revisions.len();
        DataFrame::new_infer_height(vec![
            Column::new("event_timestamp".into(), vec!["2024-02-01 00:00:00.0"; len]),
            Column::new(
                "event_user_id".into(),
                revisions.iter().map(|id| Some(*id)).collect::<Vec<_>>(),
            ),
            Column::new(
                "event_user_text_historical".into(),
                revisions
                    .iter()
                    .map(|id| Some(format!("historical-u{id}")))
                    .collect::<Vec<_>>(),
            ),
            Column::new(
                "event_user_text".into(),
                revisions
                    .iter()
                    .map(|id| Some(format!("u{id}")))
                    .collect::<Vec<_>>(),
            ),
            Column::new("event_user_is_bot_by".into(), vec![None::<String>; len]),
            Column::new("event_user_is_anonymous".into(), vec![Some(false); len]),
            Column::new("event_user_is_temporary".into(), vec![Some(false); len]),
            Column::new(
                "page_id".into(),
                revisions.iter().map(|id| Some(*id)).collect::<Vec<_>>(),
            ),
            Column::new(
                "page_title".into(),
                revisions
                    .iter()
                    .map(|id| Some(format!("p{id}")))
                    .collect::<Vec<_>>(),
            ),
            Column::new("page_namespace".into(), vec![Some(0_i32); len]),
            Column::new(
                "revision_id".into(),
                revisions.iter().map(|id| Some(*id)).collect::<Vec<_>>(),
            ),
            Column::new("revision_text_bytes_diff".into(), vec![Some(1_i64); len]),
            Column::new("is_reverted".into(), vec![Some(false); len]),
            Column::new("is_minor".into(), vec![Some(false); len]),
        ])
        .map_err(Into::into)
    }

    fn parquet(path: &Path, revisions: &[i64]) -> Result<()> {
        path.parent().map(fs::create_dir_all).transpose()?;
        let mut frame = frame(revisions)?;
        write_frame(path, &mut frame)
    }

    fn write_frame(path: &Path, frame: &mut DataFrame) -> Result<()> {
        path.parent().map(fs::create_dir_all).transpose()?;
        let mut file = File::create(path)?;
        ParquetWriter::new(&mut file)
            .with_compression(ParquetCompression::Zstd(None))
            .finish(frame)?;
        Ok(())
    }

    #[test]
    fn identity_ignores_filenames_and_fragment_boundaries_but_counts_duplicates() -> Result<()> {
        let root = TestDir::new()?;
        let first = root.path().join("first");
        parquet(&first.join("a.parquet"), &[1, 3])?;
        parquet(&first.join("b.parquet"), &[2, 4])?;
        let second = root.path().join("second");
        parquet(&second.join("renamed.parquet"), &[1, 2, 3, 4])?;
        let left = compute(
            "testwiki",
            "2024-02",
            vec![first.join("b.parquet"), first.join("a.parquet")],
        );
        let left = left?;
        let right = compute("testwiki", "2024-02", vec![second.join("renamed.parquet")])?;
        assert_eq!(left.digest, right.digest);
        assert_eq!(left.rows, 4);

        parquet(&second.join("duplicate.parquet"), &[4])?;
        let duplicate = compute(
            "testwiki",
            "2024-02",
            vec![
                second.join("renamed.parquet"),
                second.join("duplicate.parquet"),
            ],
        );
        let duplicate = duplicate?;
        assert_ne!(duplicate.digest, left.digest);
        assert_eq!(duplicate.rows, 5);
        Ok(())
    }

    #[test]
    fn digest_matches_an_independent_implementation() -> Result<()> {
        let root = TestDir::new()?;
        let path = root.path().join("month.parquet");
        parquet(&path, &[1, 2])?;
        let identity = compute("testwiki", "2024-02", vec![path])?;
        // Computed in Python from the encoding rules.
        let expected = "3e9f5139b9cf8c59d82470f6c832eb4f1ae34516af763096a35abf2bbb3a8306";
        assert_eq!(identity.digest, expected);
        Ok(())
    }

    #[test]
    fn row_order_is_checked_across_batches() -> Result<()> {
        let root = TestDir::new()?;
        let path = root.path().join("month.parquet");
        let mut revisions: Vec<i64> = (0..BATCH_ROWS as i64 + 1).collect();
        parquet(&path, &revisions)?;
        let identity = compute("testwiki", "2024-02", vec![path.clone()])?;
        assert_eq!(identity.rows, revisions.len() as u64);
        revisions[BATCH_ROWS] = 5;
        parquet(&path, &revisions)?;
        assert!(compute("testwiki", "2024-02", vec![path]).is_err());
        Ok(())
    }

    #[test]
    fn historical_actor_text_is_part_of_the_canonical_identity() -> Result<()> {
        let root = TestDir::new()?;
        let first = root.path().join("first.parquet");
        let second = root.path().join("second.parquet");
        let mut left = frame(&[1])?;
        let mut right = left.clone();
        right
            .replace(
                "event_user_text_historical",
                Column::new(
                    "event_user_text_historical".into(),
                    [Some("different-historical-actor")],
                ),
            )
            .expect("historical actor fixture column should be replaceable");
        write_frame(&first, &mut left)?;
        write_frame(&second, &mut right)?;
        let left = compute("testwiki", "2024-02", vec![first])?;
        let right = compute("testwiki", "2024-02", vec![second])?;
        assert_ne!(left.digest, right.digest);
        Ok(())
    }

    #[test]
    fn rejects_unsorted_or_wrong_month_input() -> Result<()> {
        let root = TestDir::new()?;
        let unsorted = root.path().join("unsorted.parquet");
        parquet(&unsorted, &[2, 1])?;
        assert!(compute("testwiki", "2024-02", vec![unsorted]).is_err());
        assert!(
            compute(
                "testwiki",
                "2024-02",
                vec![root.path().join("missing.parquet")],
            )
            .is_err()
        );
        let ordered = root.path().join("ordered.parquet");
        parquet(&ordered, &[1])?;
        assert!(compute("testwiki", "2024-03", vec![ordered]).is_err());
        assert!(compute("testwiki", "bad", Vec::new()).is_err());
        assert!(compute("testwiki", "2024-02", Vec::new()).is_err());

        let wrong_type = root.path().join("wrong-type.parquet");
        let mut wrong_type_frame = frame(&[1])?;
        wrong_type_frame
            .replace(
                "page_namespace",
                Column::new("page_namespace".into(), ["zero"]),
            )
            .expect("test column replacement should succeed");
        write_frame(&wrong_type, &mut wrong_type_frame)?;
        assert!(compute("testwiki", "2024-02", vec![wrong_type]).is_err());

        let missing = root.path().join("missing.parquet");
        let mut missing_frame = frame(&[1])?;
        missing_frame.drop_in_place("is_minor")?;
        write_frame(&missing, &mut missing_frame)?;
        assert!(compute("testwiki", "2024-02", vec![missing]).is_err());
        Ok(())
    }

    #[test]
    fn receipt_is_atomic_and_strict() -> Result<()> {
        let root = TestDir::new()?;
        let artifact = root.path().join("month.parquet");
        parquet(&artifact, &[1])?;
        let identity = compute("testwiki", "2024-02", vec![artifact])?;
        let path = receipt_path(root.path(), "testwiki", "2026-08", "2024-02")?;
        write_receipt(&path, &identity)?;
        assert_eq!(read_receipt(&path)?, identity);
        assert!(receipt_path(root.path(), "testwiki", "2026-08", "../bad").is_err());
        let blocked = root.path().join("blocked.json");
        fs::create_dir(&blocked)?;
        assert!(write_receipt(&blocked, &identity).is_err());
        let blocked_inventory = root.path().join("blocked-inventory.json");
        fs::create_dir(&blocked_inventory)?;
        assert!(write_receipt_json(&blocked_inventory, &identity).is_err());
        fs::write(&path, b"{\"schema_version\":1}")?;
        assert!(read_receipt(&path).is_err());
        Ok(())
    }
}
