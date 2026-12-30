//! The private file of one edition: a row for each account and month.
//!
//! Rows are grouped into buckets by account, so that all editions can be read
//! together one bucket at a time.

use anyhow::{Context, Result, ensure};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

pub(super) const BUCKETS: usize = 64;
const HEADER: usize = 8 * (BUCKETS + 1);
const ROW: usize = 14;

/// What one account did in one month of one edition.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Row {
    pub(super) person: u32,
    /// Months since January 2001.
    pub(super) month: u16,
    pub(super) edits: u32,
    /// The part of the edits that is in articles or other content pages.
    pub(super) articles: u32,
}

#[derive(Debug)]
pub(super) struct EditionFile {
    path: PathBuf,
    /// Edits of registered people that have no account number shared by all editions.
    pub(super) unlinked: u64,
    /// Rows before each bucket, and in total.
    starts: Vec<u64>,
}

/// Write the rows where only the tool itself can read them.
pub(super) fn write(path: &Path, mut rows: Vec<Row>, unlinked: u64) -> Result<()> {
    let bucket = |row: &Row| row.person as usize % BUCKETS;
    rows.sort_unstable_by_key(|row| (bucket(row), row.person, row.month));
    let mut header = vec![0_u64; BUCKETS + 1];
    header[0] = unlinked;
    rows.iter().for_each(|row| header[bucket(row) + 1] += 1);
    replace(path, |file| {
        for number in header {
            file.write_all(&number.to_le_bytes())?;
        }
        for row in rows {
            file.write_all(&row.person.to_le_bytes())?;
            file.write_all(&row.month.to_le_bytes())?;
            file.write_all(&row.edits.to_le_bytes())?;
            file.write_all(&row.articles.to_le_bytes())?;
        }
        Ok(())
    })
}

/// Put a complete file in place that only the tool itself can read.
pub(super) fn replace(
    path: &Path,
    write: impl FnOnce(&mut BufWriter<File>) -> Result<()>,
) -> Result<()> {
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true).mode(0o600);
    let mut file = BufWriter::with_capacity(1 << 20, options.open(&temporary)?);
    write(&mut file)?;
    file.into_inner()?.sync_all()?;
    Ok(fs::rename(temporary, path)?)
}

impl EditionFile {
    pub(super) fn open(path: &Path) -> Result<Self> {
        let mut header = [0; HEADER];
        let mut file = File::open(path)?;
        file.read_exact(&mut header)
            .with_context(|| format!("{} has no header", path.display()))?;
        let (numbers, _) = header.as_chunks::<8>();
        let numbers: Vec<u64> = numbers.iter().map(|n| u64::from_le_bytes(*n)).collect();
        let mut starts = vec![0];
        starts.extend(numbers[1..].iter().scan(0, |sum, rows| {
            *sum += rows;
            Some(*sum)
        }));
        let bytes = HEADER as u64 + starts[BUCKETS] * ROW as u64;
        ensure!(
            file.metadata()?.len() == bytes,
            "{} is cut off",
            path.display()
        );
        Ok(Self {
            path: path.to_path_buf(),
            unlinked: numbers[0],
            starts,
        })
    }

    /// The rows of one bucket, by account and then by month.
    pub(super) fn rows(&self, bucket: usize) -> Result<Vec<Row>> {
        let (from, to) = (self.starts[bucket], self.starts[bucket + 1]);
        let mut bytes = vec![0; usize::try_from(to - from)? * ROW];
        if !bytes.is_empty() {
            let mut file = File::open(&self.path)?;
            file.seek(SeekFrom::Start(HEADER as u64 + from * ROW as u64))?;
            file.read_exact(&mut bytes)?;
        }
        let (rows, _) = bytes.as_chunks::<ROW>();
        let number = |row: &[u8; ROW], at: usize| {
            u32::from_le_bytes([row[at], row[at + 1], row[at + 2], row[at + 3]])
        };
        let read = |row: &[u8; ROW]| Row {
            person: number(row, 0),
            month: u16::from_le_bytes([row[4], row[5]]),
            edits: number(row, 6),
            articles: number(row, 10),
        };
        Ok(rows.iter().map(read).collect())
    }
}
