//! Reads what the history does not tell about roles: the day a role runs out by
//! itself, and who holds a role that was given before there was a log.

use crate::in_parallel::map_in_order;
use anyhow::{Context, Result, ensure};
use flate2::read::MultiGzDecoder;
use regex::{Captures, Regex};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

/// The end of each role that was given for a limited time, by event number.
pub(super) type Ends = HashMap<u64, HashMap<String, String>>;

/// The files of a table or log in the dump of an edition. Many small parts are
/// read faster than the one file that has them all.
fn files(folder: &Path, name: &str, kind: &str) -> Result<Vec<PathBuf>> {
    let entries = fs::read_dir(folder).with_context(|| format!("no {}", folder.display()))?;
    let paths = entries.map(|entry| Ok(entry?.path()));
    let mut paths = paths.collect::<Result<Vec<_>>>()?;
    let pattern = Regex::new(&format!(r"^\w+-\d{{8}}-{name}(\d*)\.{kind}\.gz$"))?;
    let part = |path: &PathBuf| {
        let file = path.file_name()?.to_str()?;
        Some(!pattern.captures(file)?[1].is_empty())
    };
    let parts = paths.iter().any(|path| part(path) == Some(true));
    paths.retain(|path| part(path) == Some(parts));
    ensure!(!paths.is_empty(), "no {name} in {}", folder.display());
    Ok(paths)
}

/// Every account that has a role now, with its roles.
pub(super) fn listed(folder: &Path) -> Result<HashMap<u32, HashSet<String>>> {
    let row = Regex::new(r"\((\d+),'([^']+)',(?:NULL|'[^']*')\)")?;
    let mut listed: HashMap<u32, HashSet<String>> = HashMap::new();
    for path in files(folder, "user_groups", "sql")? {
        let mut table = String::new();
        MultiGzDecoder::new(File::open(path)?).read_to_string(&mut table)?;
        for row in row.captures_iter(&table) {
            let roles = listed.entry(row[1].parse()?).or_default();
            roles.insert(row[2].to_string());
        }
    }
    Ok(listed)
}

/// Reads from the log of an edition when roles end by themselves.
pub(super) fn ends(folder: &Path, workers: usize) -> Result<Ends> {
    let given = Regex::new(r#"i:\d+;s:\d+:"([^"]+)""#)?;
    let until = Regex::new(r#""expiry";(?:N|s:14:"(\d{14})")"#)?;
    let roles = |params: &str| -> Option<HashMap<String, String>> {
        let (_, after) = params.split_once(r#""5::newgroups""#)?;
        let (names, dates) = after.split_once(r#""newmetadata""#)?;
        let names = given.captures_iter(names.split('}').next()?);
        let pairs = names.zip(until.captures_iter(dates));
        let limited = |(name, date): (Captures<'_>, Captures<'_>)| {
            Some((name[1].to_string(), date.get(1)?.as_str().to_string()))
        };
        Some(pairs.filter_map(limited).collect()).filter(|roles: &HashMap<_, _>| !roles.is_empty())
    };
    let read = |path: &PathBuf| -> Result<Ends> {
        let mut ends = Ends::new();
        let mut lines = BufReader::with_capacity(1 << 20, MultiGzDecoder::new(File::open(path)?));
        let (mut line, mut event, mut rights) = (Vec::new(), None, false);
        while lines.read_until(b'\n', &mut line)? > 0 {
            let text = line.trim_ascii();
            if text == b"<logitem>" {
                (event, rights) = (None, false);
            } else if event.is_none() && text.starts_with(b"<id>") {
                // The first number is that of the event, a later one that of a person.
                event = Some(String::from_utf8_lossy(&text[4..]).replace("</id>", ""));
            } else if text == b"<type>rights</type>" {
                rights = true;
            } else if rights && text.starts_with(b"<params") {
                let limited = roles(&String::from_utf8_lossy(text));
                let event = event.as_deref().and_then(|event| event.parse().ok());
                ends.extend(event.zip(limited));
            }
            line.clear();
        }
        Ok(ends)
    };
    let parts = map_in_order(&files(folder, "pages-logging", "xml")?, workers, read);
    let parts = parts.into_iter().collect::<Result<Vec<_>>>()?;
    Ok(parts.into_iter().flatten().collect())
}
