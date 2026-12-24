//! Unpacks bz2 files about as fast as one processor core can.
//!
//! A block is rebuilt by following links through a large table. The usual
//! library follows them one by one, and waits for memory at each byte. This
//! reader starts at many places at once, so that the waits overlap, and then
//! puts the pieces in order. Every block and stream checksum is verified.

use std::io::{self, BufRead, Read};

/// Pieces of a block rebuilt side by side.
const WALKERS: usize = 8;
/// Pieces per block. Many short ones keep every walker busy until the end.
const PIECES: usize = 1024;
/// Marks the link of a place where a piece starts.
const START: u32 = 1 << 31;
/// Largest number of bytes in a block, before its short runs are expanded.
const BLOCK_BYTES: usize = 900_000;
/// More slots than a block has bytes, so that a masked index is always valid.
const SLOTS: usize = 1 << 20;
/// More than any block takes in the file: 18,002 groups of 50 codes of 20 bits.
const PACKED_BYTES: usize = 3 << 20;
const GROUP_CODES: usize = 50;
const MAX_CODE_BITS: u32 = 20;
/// Codes up to this length are found with one table read.
const QUICK_BITS: u32 = 10;
const BLOCK_START: u64 = 0x3141_5926_5359;
const STREAM_END: u64 = 0x1772_4538_5090;
const PADDING: usize = 8;

fn invalid(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}

fn check(valid: bool, reason: &'static str) -> io::Result<()> {
    valid.then_some(()).ok_or_else(|| invalid(reason))
}

/// Checksums of one byte followed by 0 to 7 zero bytes.
static CRC: [[u32; 256]; 8] = crc_tables();

const fn crc_tables() -> [[u32; 256]; 8] {
    let mut tables = [[0; 256]; 8];
    let mut index = 0;
    while index < 256 * 8 {
        let (table, byte) = (index / 256, index % 256);
        let mut crc = if table == 0 {
            (byte as u32) << 24
        } else {
            tables[table - 1][byte]
        };
        let mut bit = 0;
        while bit < 8 {
            crc = (crc << 1) ^ (if crc >> 31 == 1 { 0x04c1_1db7 } else { 0 });
            bit += 1;
        }
        tables[table][byte] = crc;
        index += 1;
    }
    tables
}

fn checksum(bytes: &[u8]) -> u32 {
    let (words, rest) = bytes.as_chunks::<8>();
    let mut crc = u32::MAX;
    for word in words {
        let mixed = u64::from_be_bytes(*word) ^ (u64::from(crc) << 32);
        let mixed = mixed.to_le_bytes();
        crc = (0..8).fold(0, |crc, at| crc ^ CRC[at][usize::from(mixed[at])]);
    }
    for byte in rest {
        crc = (crc << 8) ^ CRC[0][usize::from((crc >> 24) as u8 ^ byte)];
    }
    !crc
}

/// Reads big-endian bit fields. Past the end it returns zeros.
struct Bits<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Bits<'_> {
    /// The next bits, first bit highest. At least 57 of them are real.
    fn peek(&self) -> u64 {
        let start = self.at / 8;
        let word = self.bytes.get(start..).and_then(|rest| rest.first_chunk());
        u64::from_be_bytes(*word.unwrap_or(&[0; 8])) << (self.at % 8)
    }

    fn take(&mut self, count: u32) -> u64 {
        let value = self.peek() >> (64 - count);
        self.at += count as usize;
        value
    }
}

/// One set of Huffman codes.
struct Codes {
    /// `symbol << 5 | length` for each start of a short code; 0 for others.
    quick: [u16; 1 << QUICK_BITS],
    /// For each length, the first 20-bit value after its codes.
    limits: [u32; MAX_CODE_BITS as usize + 1],
    /// For each length, what to subtract from a code to get its place in `symbols`.
    offsets: [u32; MAX_CODE_BITS as usize + 1],
    symbols: [u16; 258],
}

impl Codes {
    fn new(lengths: &[u8]) -> Self {
        let mut codes = Self {
            quick: [0; 1 << QUICK_BITS],
            limits: [0; MAX_CODE_BITS as usize + 1],
            offsets: [0; MAX_CODE_BITS as usize + 1],
            symbols: [0; 258],
        };
        let (mut code, mut place) = (0_u32, 0_u32);
        for length in 1..=MAX_CODE_BITS {
            code <<= 1;
            codes.offsets[length as usize] = code.wrapping_sub(place);
            for (symbol, _) in lengths
                .iter()
                .enumerate()
                .filter(|(_, own)| u32::from(**own) == length)
            {
                codes.symbols[place as usize] = symbol as u16;
                if length <= QUICK_BITS {
                    let spread = QUICK_BITS - length;
                    let start = (code << spread) as usize;
                    let entry = (symbol as u16) << 5 | length as u16;
                    let slots = codes.quick.iter_mut().skip(start).take(1 << spread);
                    slots.for_each(|slot| *slot = entry);
                }
                code += 1;
                place += 1;
            }
            codes.limits[length as usize] = code << (MAX_CODE_BITS - length);
        }
        codes
    }

    /// Symbol and length of a code longer than the quick table covers.
    #[cold]
    fn long(&self, bits: u64) -> Option<(u16, u32)> {
        let value = (bits >> (64 - MAX_CODE_BITS)) as u32;
        let length = (1..=MAX_CODE_BITS).find(|length| value < self.limits[*length as usize])?;
        let code = value >> (MAX_CODE_BITS - length);
        let place = code.wrapping_sub(self.offsets[length as usize]);
        Some((*self.symbols.get(place as usize)?, length))
    }
}

/// Symbols ordered by last use, the most recent first.
struct Recent {
    /// The first 16 symbols, the first one lowest: nearly every use is here.
    front: u128,
    rest: [u8; 256],
}

impl Recent {
    fn new(symbols: &[u8]) -> Self {
        let mut rest = [0; 256];
        rest[..symbols.len()].copy_from_slice(symbols);
        let front = u128::from_le_bytes(*rest.first_chunk().unwrap_or(&[0; 16]));
        Self { front, rest }
    }

    #[inline(always)]
    fn take(&mut self, place: usize) -> u8 {
        if place < 15 {
            let symbol = (self.front >> (8 * place)) as u8;
            let moved = (1_u128 << (8 * (place + 1))) - 1;
            self.front = self.front & !moved | (self.front << 8) & moved | u128::from(symbol);
            return symbol;
        }
        self.rest[..16].copy_from_slice(&self.front.to_le_bytes());
        let symbol = self.rest[place];
        self.rest.copy_within(..place, 1);
        self.rest[0] = symbol;
        self.front = u128::from_le_bytes(*self.rest.first_chunk().unwrap_or(&[0; 16]));
        symbol
    }
}

/// One block while it is being rebuilt.
struct Block {
    /// The block's bytes in sorted-context order, as stored in the file.
    sorted: Vec<u8>,
    /// For each place, the next place and this place's byte: `next << 8 | byte`.
    links: Box<[u32; SLOTS]>,
    /// The bytes that each walker found.
    walked: [Box<[u8; SLOTS]>; WALKERS],
    /// The rebuilt bytes, with short runs still to expand.
    text: Vec<u8>,
    first: usize,
    crc: u32,
}

fn table<T: Copy + Default>() -> Box<[T; SLOTS]> {
    let table = vec![T::default(); SLOTS].into_boxed_slice().try_into();
    table.unwrap_or_else(|_| unreachable!("the size is fixed"))
}

/// Bytes that one walker found from a start up to the next start.
#[derive(Clone, Copy, Default)]
struct Piece {
    walker: usize,
    from: usize,
    to: usize,
    next: usize,
}

impl Block {
    fn new() -> Self {
        Self {
            sorted: vec![0; BLOCK_BYTES],
            links: table(),
            walked: std::array::from_fn(|_| table()),
            text: Vec::with_capacity(BLOCK_BYTES),
            first: 0,
            crc: 0,
        }
    }

    /// Read one block, from just after its start marker, up to its links.
    fn read(&mut self, bits: &mut Bits<'_>, limit: usize) -> io::Result<()> {
        self.crc = bits.take(32) as u32;
        check(bits.take(1) == 0, "randomised bz2 blocks are not supported")?;
        self.first = bits.take(24) as usize;
        let used = bits.take(16);
        let mut symbols = Vec::with_capacity(256);
        for high in (0..16).filter(|high| used >> (15 - high) & 1 == 1) {
            let low = bits.take(16);
            let own = (0..16).filter(|own| low >> (15 - own) & 1 == 1);
            symbols.extend(own.map(|own| (high * 16 + own) as u8));
        }
        check(!symbols.is_empty(), "bz2 block without symbols")?;
        let tables = bits.take(3) as usize;
        let groups = bits.take(15) as usize;
        check(
            (2..=6).contains(&tables) && groups > 0,
            "invalid bz2 tables",
        )?;
        let selectors = selectors(bits, tables, groups)?;
        let tables = (0..tables)
            .map(|_| code_lengths(bits, symbols.len() + 2).map(|lengths| Codes::new(&lengths)))
            .collect::<io::Result<Vec<_>>>()?;
        let mut counts = [0; 256];
        let size = self.read_symbols(bits, &symbols, &selectors, &tables, limit, &mut counts)?;
        check(self.first < size, "invalid bz2 block start")?;
        self.link(size, counts);
        self.rebuild(size);
        Ok(())
    }

    fn read_symbols(
        &mut self,
        bits: &mut Bits<'_>,
        symbols: &[u8],
        selectors: &[u8],
        tables: &[Codes],
        limit: usize,
        counts: &mut [u32; 256],
    ) -> io::Result<usize> {
        let end = symbols.len() + 1;
        let mut recent = Recent::new(symbols);
        let sorted = &mut self.sorted[..limit];
        let (mut size, mut run, mut run_bits) = (0, 0_usize, 0_u32);
        for selector in selectors {
            let codes = &tables[usize::from(*selector)];
            let (mut word, mut left) = (0, 0);
            for _ in 0..GROUP_CODES {
                if left < MAX_CODE_BITS {
                    word = bits.peek();
                    left = 57;
                }
                let entry = codes.quick[(word >> (64 - QUICK_BITS)) as usize];
                let (symbol, length) = if entry == 0 {
                    codes
                        .long(word)
                        .ok_or_else(|| invalid("invalid bz2 code"))?
                } else {
                    (entry >> 5, u32::from(entry & 31))
                };
                word <<= length;
                left -= length;
                bits.at += length as usize;
                let symbol = usize::from(symbol);
                if symbol < 2 {
                    check(run_bits < 20, "bz2 run is too long")?;
                    run += (symbol + 1) << run_bits;
                    run_bits += 1;
                    continue;
                }
                if run > 0 {
                    let byte = recent.front as u8;
                    let slots = sorted.get_mut(size..size + run);
                    slots
                        .ok_or_else(|| invalid("bz2 block is too long"))?
                        .fill(byte);
                    counts[usize::from(byte)] += run as u32;
                    size += run;
                    (run, run_bits) = (0, 0);
                }
                if symbol == end {
                    return Ok(size);
                }
                let byte = recent.take(symbol - 1);
                *sorted
                    .get_mut(size)
                    .ok_or_else(|| invalid("bz2 block is too long"))? = byte;
                counts[usize::from(byte)] += 1;
                size += 1;
            }
        }
        Err(invalid("bz2 block has no end"))
    }

    /// Link each place to the place of the byte that follows it in the text.
    fn link(&mut self, size: usize, counts: [u32; 256]) {
        let mut total = 0;
        let mut places = counts.map(|count| {
            total += count;
            total - count
        });
        for (next, byte) in self.sorted[..size].iter().enumerate() {
            let place = &mut places[usize::from(*byte)];
            self.links[*place as usize % SLOTS] = (next as u32) << 8 | u32::from(*byte);
            *place += 1;
        }
    }

    /// Follow the links from many places at once, then put the pieces in order.
    fn rebuild(&mut self, size: usize) {
        let mut starts: Vec<usize> = (0..PIECES).map(|piece| piece * size / PIECES).collect();
        starts.push(self.first);
        starts.sort_unstable();
        starts.dedup();
        for start in &starts {
            self.links[*start] |= START;
        }
        let pieces = self.walk(&starts);
        self.text.clear();
        let mut place = self.first;
        while self.text.len() < size {
            let piece = pieces[starts.binary_search(&place).unwrap_or(0)];
            let bytes = &self.walked[piece.walker][piece.from..piece.to];
            self.text.extend_from_slice(bytes);
            place = piece.next;
        }
        self.text.truncate(size);
    }

    /// Find the piece that begins at each start.
    fn walk(&mut self, starts: &[usize]) -> Vec<Piece> {
        let links = &*self.links;
        let follow = |link: u32| {
            let next = (link >> 8) as usize % SLOTS;
            (next, links[next])
        };
        let mut pieces = vec![Piece::default(); starts.len()];
        let mut waiting = starts.iter().map(|start| links[*start]).enumerate();
        // The piece each walker is in, and the link whose byte it writes next.
        let mut walkers: [Option<(usize, u32)>; WALKERS] = std::array::from_fn(|walker| {
            let begun = waiting.next()?;
            pieces[begun.0].walker = walker;
            Some(begun)
        });
        let mut written = 0;
        if let [
            Some(a),
            Some(b),
            Some(c),
            Some(d),
            Some(e),
            Some(f),
            Some(g),
            Some(h),
        ] = walkers
        {
            let begun = [a, b, c, d, e, f, g, h];
            let (mut inside, mut held) = (begun.map(|own| own.0), begun.map(|own| own.1));
            let mut busy = [true; WALKERS];
            while busy == [true; WALKERS] {
                for walker in 0..WALKERS {
                    self.walked[walker][written % SLOTS] = held[walker] as u8;
                    let (next, link) = follow(held[walker]);
                    held[walker] = link;
                    if link >= START {
                        let piece = &mut pieces[inside[walker]];
                        (piece.to, piece.next) = (written + 1, next);
                        if let Some((index, link)) = waiting.next() {
                            (inside[walker], held[walker]) = (index, link);
                            pieces[index].walker = walker;
                            pieces[index].from = written + 1;
                        } else {
                            busy[walker] = false;
                        }
                    }
                }
                written += 1;
            }
            walkers = std::array::from_fn(|walker| {
                busy[walker].then_some((inside[walker], held[walker]))
            });
        }
        // No start is left: finish the open pieces one by one.
        for (walker, open) in walkers.iter().enumerate() {
            let Some((index, mut link)) = *open else {
                continue;
            };
            let mut to = written;
            loop {
                self.walked[walker][to] = link as u8;
                to += 1;
                let next;
                (next, link) = follow(link);
                if link >= START {
                    (pieces[index].to, pieces[index].next) = (to, next);
                    break;
                }
            }
        }
        pieces
    }

    /// Append the text to `output`: four equal bytes are followed by a count of more.
    fn expand(&self, output: &mut Vec<u8>) -> io::Result<()> {
        const STEP: usize = 32;
        let start = output.len();
        let text = &self.text[..];
        let mut at = 0;
        while let Some(window) = text.get(at..at + STEP + 3) {
            let equal = |back: usize| window[back] == window[back + 1];
            let runs = (0..STEP).fold(false, |found, place| {
                found | (equal(place) & equal(place + 1) & equal(place + 2))
            });
            if runs {
                at += expand_next(&text[at..], output)?;
            } else {
                output.extend_from_slice(&window[..STEP]);
                at += STEP;
            }
        }
        while at < text.len() {
            at += expand_next(&text[at..], output)?;
        }
        check(
            checksum(&output[start..]) == self.crc,
            "bz2 block checksum mismatch",
        )
    }
}

/// Copy up to and including the next run, and return how much of `text` was used.
fn expand_next(text: &[u8], output: &mut Vec<u8>) -> io::Result<usize> {
    let run = text
        .windows(4)
        .position(|four| four.iter().all(|byte| *byte == four[0]));
    let Some(run) = run else {
        output.extend_from_slice(text);
        return Ok(text.len());
    };
    let more = text
        .get(run + 4)
        .ok_or_else(|| invalid("bz2 run has no length"))?;
    output.extend_from_slice(&text[..run + 4]);
    output.resize(output.len() + usize::from(*more), text[run]);
    Ok(run + 5)
}

/// Which table each group of codes uses.
fn selectors(bits: &mut Bits<'_>, tables: usize, groups: usize) -> io::Result<Vec<u8>> {
    let mut order = [0, 1, 2, 3, 4, 5];
    let mut selectors = Vec::with_capacity(groups);
    for _ in 0..groups {
        let place = (!bits.peek()).leading_zeros() as usize;
        check(place < tables, "invalid bz2 selector")?;
        bits.at += place + 1;
        order[..=place].rotate_right(1);
        selectors.push(order[0]);
    }
    Ok(selectors)
}

fn code_lengths(bits: &mut Bits<'_>, count: usize) -> io::Result<Vec<u8>> {
    let mut length = bits.take(5);
    let mut lengths = Vec::with_capacity(count);
    for _ in 0..count {
        while bits.take(1) == 1 {
            length = if bits.take(1) == 0 {
                length + 1
            } else {
                length.wrapping_sub(1)
            };
            check(
                (1..=u64::from(MAX_CODE_BITS)).contains(&length),
                "invalid bz2 code length",
            )?;
        }
        check(
            (1..=u64::from(MAX_CODE_BITS)).contains(&length),
            "invalid bz2 code length",
        )?;
        lengths.push(length as u8);
    }
    Ok(lengths)
}

/// Unpacks every bz2 stream of `inner`, one after the other.
pub(crate) struct Bz2Reader<R> {
    inner: R,
    /// Bytes from the file, followed by zeros so that whole words can be read.
    packed: Vec<u8>,
    /// Next bit to read in `packed`.
    at: usize,
    inner_done: bool,
    /// Block size limit and running checksum of the stream being read.
    stream: Option<(usize, u32)>,
    done: bool,
    block: Block,
    output: Vec<u8>,
    used: usize,
}

impl<R: Read> Bz2Reader<R> {
    pub(crate) fn new(inner: R) -> Self {
        Self {
            inner,
            packed: vec![0; PADDING],
            at: 0,
            inner_done: false,
            stream: None,
            done: false,
            block: Block::new(),
            output: Vec::new(),
            used: 0,
        }
    }

    /// The file reader. It can be ahead of the bytes returned so far.
    pub(crate) fn into_inner(self) -> R {
        self.inner
    }

    /// Unpack the next block into `output`, or read a stream's end.
    fn unpack(&mut self) -> io::Result<()> {
        self.output.clear();
        self.used = 0;
        self.refill()?;
        let end = (self.packed.len() - PADDING) * 8;
        let mut bits = Bits {
            bytes: &self.packed,
            at: self.at,
        };
        let found = next_block(&mut bits, end, &mut self.stream, &mut self.block);
        self.at = bits.at;
        if self.at > end {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "bz2 file is cut short",
            ));
        }
        self.done = self.stream.is_none() && self.at.div_ceil(8) * 8 == end && self.inner_done;
        if found? {
            self.block.expand(&mut self.output)?;
        }
        Ok(())
    }

    /// Keep enough packed bytes for any block, or all that are left.
    fn refill(&mut self) -> io::Result<()> {
        let start = self.at / 8;
        let left = self.packed.len() - PADDING - start;
        if left <= PACKED_BYTES && !self.inner_done {
            self.packed.truncate(start + left);
            self.packed.drain(..start);
            self.at %= 8;
            let wanted = 2 * PACKED_BYTES as u64;
            let read = self
                .inner
                .by_ref()
                .take(wanted)
                .read_to_end(&mut self.packed)?;
            self.inner_done = (read as u64) < wanted;
            self.packed.extend([0; PADDING]);
        }
        Ok(())
    }
}

fn next_block(
    bits: &mut Bits<'_>,
    end: usize,
    stream: &mut Option<(usize, u32)>,
    block: &mut Block,
) -> io::Result<bool> {
    let (limit, crc) = match *stream {
        Some(stream) => stream,
        None => {
            bits.at = bits.at.div_ceil(8) * 8;
            let level = bits.peek() >> 32;
            bits.at += 32;
            let level = level.wrapping_sub(u64::from(u32::from_be_bytes(*b"BZh0")));
            check(bits.at > end || (1..=9).contains(&level), "not a bz2 file")?;
            (level.min(9) as usize * 100_000, 0)
        }
    };
    match bits.take(48) {
        BLOCK_START => {
            block.read(bits, limit)?;
            *stream = Some((limit, crc.rotate_left(1) ^ block.crc));
            Ok(true)
        }
        STREAM_END => {
            *stream = None;
            check(bits.take(32) as u32 == crc, "bz2 stream checksum mismatch")?;
            Ok(false)
        }
        _ => Err(invalid("invalid bz2 block marker")),
    }
}

impl<R: Read> BufRead for Bz2Reader<R> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        while self.used == self.output.len() && !self.done {
            self.unpack()?;
        }
        Ok(&self.output[self.used..])
    }

    fn consume(&mut self, amount: usize) {
        self.used += amount;
    }
}

impl<R: Read> Read for Bz2Reader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let mut ready = self.fill_buf()?;
        let read = ready.read(buffer)?;
        self.consume(read);
        Ok(read)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bzip2::Compression;
    use bzip2::read::BzEncoder;

    fn pack(bytes: &[u8], level: u32) -> io::Result<Vec<u8>> {
        let mut packed = Vec::new();
        BzEncoder::new(bytes, Compression::new(level)).read_to_end(&mut packed)?;
        Ok(packed)
    }

    fn unpack(packed: &[u8]) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        Bz2Reader::new(packed).read_to_end(&mut bytes)?;
        Ok(bytes)
    }

    /// Repeatable bytes below `variety`, without any pattern.
    fn noise(count: usize, variety: u64) -> Vec<u8> {
        let mut state = 7_u64;
        let next = |_| {
            state = state.wrapping_mul(0x5851_f42d_4c95_7f2d).wrapping_add(11);
            ((state >> 33) % variety) as u8
        };
        (0..count).map(next).collect()
    }

    #[test]
    fn checksums_match_the_published_check_value() {
        assert!(crc_tables() == CRC);
        assert_eq!(checksum(b"123456789"), 0xfc89_1918);
    }

    #[test]
    fn unpacks_what_the_reference_library_packs() -> io::Result<()> {
        let source = include_bytes!("bz2_blocks.rs");
        let mut runs = b"a".repeat(1_000_000);
        runs.extend(b"\t\t\t\t\tb".repeat(20_000));
        let samples = [
            Vec::new(),
            b"a".to_vec(),
            b"ab".repeat(400),
            b"abc".repeat(100_000),
            runs,
            source.repeat(8),
            noise(250_000, 256),
            noise(3_000, 2),
        ];
        for sample in &samples {
            for level in [1, 9] {
                assert!(unpack(&pack(sample, level)?)? == *sample);
            }
        }
        Ok(())
    }

    #[test]
    fn unpacks_every_stream_and_returns_the_inner_reader() -> io::Result<()> {
        let packed = [pack(b"first\n", 9)?, pack(b"second\n", 1)?].concat();
        let mut reader = Bz2Reader::new(&packed[..]);
        let mut line = Vec::new();
        reader.read_until(b'\n', &mut line)?;
        assert_eq!(line, b"first\n");
        reader.read_until(b'\n', &mut line)?;
        assert_eq!(line, b"first\nsecond\n");
        assert!(reader.into_inner().is_empty());
        Ok(())
    }

    #[test]
    fn uneven_codes_longer_than_the_quick_table_are_read() -> io::Result<()> {
        // Each byte is about half as frequent as the one before it.
        let sample: Vec<u8> = noise(400_000, 256)
            .chunks(2)
            .map(|pair| (u16::from_le_bytes([pair[0], pair[1]]) | 1 << 15).trailing_zeros() as u8)
            .collect();
        assert!(unpack(&pack(&sample, 9)?)? == sample);
        Ok(())
    }

    #[test]
    fn damaged_files_are_never_read_as_valid() -> io::Result<()> {
        let sample = [&include_bytes!("bz2_blocks.rs")[..400], &b"x".repeat(50)].concat();
        let packed = pack(&sample, 1)?;
        for bit in 0..packed.len() * 8 {
            let mut damaged = packed.clone();
            damaged[bit / 8] ^= 1 << (bit % 8);
            // The block size limit and the last padding bits can change harmlessly.
            assert!(
                unpack(&damaged).map_or(true, |bytes| bytes == sample),
                "bit {bit}"
            );
        }
        for length in 0..packed.len() {
            assert!(unpack(&packed[..length]).is_err(), "cut to {length}");
        }
        let trailing = [&packed[..], b"not bz2"].concat();
        assert!(unpack(&trailing).is_err());
        Ok(())
    }

    #[test]
    fn a_block_needs_an_end_and_a_length_after_each_run() {
        let mut bits = Bits { bytes: &[], at: 0 };
        let mut block = Block::new();
        let end = block.read_symbols(&mut bits, b"a", &[], &[], BLOCK_BYTES, &mut [0; 256]);
        assert!(end.is_err());
        assert!(expand_next(b"baaaa", &mut Vec::new()).is_err());
        assert!(Codes::new(&[1, 2]).long(u64::MAX).is_none());
    }
}
