//! Reads a file before its bytes are needed.
//!
//! Toolforge's dump disk answers one reader slowly but several at once well.
//! Each file is therefore read by a few threads, which take turns: the reader
//! gets the parts in order while the next ones are on their way.

use crate::storage;
use std::fs::File;
use std::io::{self, Cursor, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::mpsc::{Receiver, sync_channel};

const READERS: usize = 4;
/// Each reader holds at most two parts, so a file takes up to 32 MiB of memory.
const PART_BYTES: usize = 4 << 20;

pub(crate) struct ReadAhead {
    /// Part `n` comes from reader `n % READERS`.
    readers: Vec<Receiver<io::Result<Vec<u8>>>>,
    next: usize,
    part: Cursor<Vec<u8>>,
    done: bool,
}

impl ReadAhead {
    pub(crate) fn open(path: &Path) -> io::Result<Self> {
        let start = |reader| {
            let file = File::open(path)?;
            let (parts, received) = sync_channel(1);
            std::thread::spawn(move || {
                for part in (reader..).step_by(READERS) {
                    let bytes = read_part(&file, part);
                    let last = !bytes.as_ref().is_ok_and(|bytes| bytes.len() == PART_BYTES);
                    if parts.send(bytes).is_err() || last {
                        break;
                    }
                }
            });
            Ok(received)
        };
        Ok(Self {
            readers: (0..READERS).map(start).collect::<io::Result<_>>()?,
            next: 0,
            part: Cursor::default(),
            done: false,
        })
    }
}

/// Read one part; only the last one is shorter than the others.
fn read_part(mut file: &File, part: usize) -> io::Result<Vec<u8>> {
    let start = part as u64 * PART_BYTES as u64;
    let mut bytes = Vec::with_capacity(PART_BYTES);
    file.seek(SeekFrom::Start(start))?;
    file.take(PART_BYTES as u64).read_to_end(&mut bytes)?;
    storage::discard_file_cache(file, start, bytes.len() as u64);
    Ok(bytes)
}

impl Read for ReadAhead {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        loop {
            let read = self.part.read(buffer)?;
            if read > 0 || self.done || buffer.is_empty() {
                return Ok(read);
            }
            let received = self.readers[self.next % READERS].recv();
            // A failed or stopped reader ends the file with an error, not early.
            let bytes = received.map_err(io::Error::other)??;
            self.done = bytes.len() < PART_BYTES;
            self.next += 1;
            self.part = Cursor::new(bytes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDir;
    use anyhow::Result;

    #[test]
    fn parts_arrive_in_order_whatever_the_file_length() -> Result<()> {
        let directory = TestDir::new()?;
        let path = directory.path().join("dump");
        for length in [0, 5, PART_BYTES, PART_BYTES * 5 + 3] {
            let bytes: Vec<u8> = (0..length).map(|at| (at >> 12) as u8 ^ at as u8).collect();
            std::fs::write(&path, &bytes)?;
            let mut read = Vec::new();
            ReadAhead::open(&path)?.read_to_end(&mut read)?;
            assert!(read == bytes, "{length} bytes");
        }
        Ok(())
    }

    #[test]
    fn missing_and_unreadable_files_are_errors() -> Result<()> {
        let directory = TestDir::new()?;
        assert!(ReadAhead::open(&directory.path().join("missing")).is_err());
        let mut unreadable = ReadAhead::open(directory.path())?;
        assert!(unreadable.read(&mut [0; 8]).is_err());
        Ok(())
    }

    #[test]
    fn dropping_the_reader_early_is_harmless() -> Result<()> {
        let directory = TestDir::new()?;
        let path = directory.path().join("dump");
        std::fs::write(&path, vec![1; PART_BYTES * 9])?;
        let mut reader = ReadAhead::open(&path)?;
        assert_eq!(reader.read(&mut [0; 8])?, 8);
        Ok(())
    }
}
