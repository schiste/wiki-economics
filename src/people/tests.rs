use super::file::{EditionFile, Row};
use super::privacy::{Known, show};
use super::*;
use crate::schema;
use crate::test_support::{TestDir, init_test_tracing};
use bzip2::{Compression, write::BzEncoder};
use clap::Parser;
use flate2::write::GzEncoder;
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::Write;

const VERSION: &str = "2004-02";

/// A line of the history dump, with the columns that matter filled in.
pub(super) fn line(person: &str, month: &str, article: bool, changes: &[(&str, &str)]) -> String {
    let time = format!("{month}-15 12:00:00.0");
    let mut row = vec![""; schema::COLUMNS.len()];
    let usual = [
        ("event_entity", "revision"),
        ("event_type", "create"),
        ("event_timestamp", time.as_str()),
        ("event_user_central_id", person),
        ("event_user_is_anonymous", "false"),
        ("event_user_is_temporary", "false"),
        (
            "page_namespace_is_content",
            if article { "true" } else { "false" },
        ),
    ];
    for (name, value) in usual.iter().chain(changes) {
        let column = schema::COLUMNS.iter().position(|column| column == name);
        row[column.expect("the column exists")] = value;
    }
    row.join("\t") + "\n"
}

/// The list of people with a role now.
pub(super) fn write_table(root: &Path, wiki: &str, date: &str, rows: &str) -> Result<()> {
    write_log(root, wiki, date, "user_groups.sql", rows)
}

pub(super) fn write_log(root: &Path, wiki: &str, date: &str, name: &str, text: &str) -> Result<()> {
    let folder = root.join("logs").join(wiki).join(date);
    fs::create_dir_all(&folder)?;
    let file = File::create(folder.join(format!("{wiki}-{date}-{name}.gz")))?;
    let mut encoder = GzEncoder::new(file, flate2::Compression::fast());
    encoder.write_all(text.as_bytes())?;
    encoder.finish()?;
    Ok(())
}

/// Edits as (person, month, edits), all of them in articles.
fn history(edits: &[(u32, &str, usize)]) -> String {
    let lines = edits.iter();
    lines
        .map(|(person, month, edits)| line(&person.to_string(), month, true, &[]).repeat(*edits))
        .collect()
}

fn write_dump(root: &Path, wiki: &str, part: &str, text: &str) -> Result<()> {
    pack_dump(root, VERSION, wiki, part, text)?;
    write_table(root, wiki, "20040301", "")
}

pub(super) fn pack_dump(
    root: &Path,
    version: &str,
    wiki: &str,
    part: &str,
    text: &str,
) -> Result<()> {
    let folder = root.join("dumps/mediawiki_history");
    let folder = folder.join(version).join(wiki);
    fs::create_dir_all(&folder)?;
    let file = File::create(folder.join(format!("{version}.{wiki}.{part}.tsv.bz2")))?;
    let mut encoder = BzEncoder::new(file, Compression::fast());
    encoder.write_all(text.as_bytes())?;
    encoder.finish()?;
    Ok(())
}

fn options(root: &Path) -> Run {
    Run {
        version: VERSION.to_string(),
        workers: 2,
        dumps_dir: root.join("dumps"),
        logs_dir: root.join("logs"),
    }
}

fn step(root: &Path, wikis: &[&str]) -> Result<()> {
    let run = options(root);
    let step = if wikis.is_empty() {
        PeopleStep::Tables { run }
    } else {
        let wikis = wikis.iter().map(ToString::to_string).collect();
        PeopleStep::Count { wikis, run }
    };
    super::run(&step, &root.join("data"), &root.join("output"))
}

fn read(root: &Path, name: &str) -> Result<Value> {
    let path = root.join("output/_people").join(name);
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

#[test]
fn only_edits_of_registered_people_are_counted() -> Result<()> {
    init_test_tracing();
    let root = TestDir::new()?;
    let edit = |changes: &[(&str, &str)]| line("70", "2004-01", true, changes);
    let text = [
        edit(&[]),
        line("70", "2004-01", false, &[]),
        line("6", "2003-12", true, &[]),
        line("", "2004-01", true, &[]),
        line("70", "2004-03", true, &[]),
        edit(&[("event_user_is_bot_by", "group")]),
        edit(&[("revision_is_deleted_by_page_deletion", "true")]),
        edit(&[("event_user_is_anonymous", "true")]),
        edit(&[("event_user_is_temporary", "true")]),
        edit(&[("event_type", "delete")]),
        edit(&[("event_entity", "page")]),
        edit(&[("event_timestamp", "")]),
        "short\n".to_string(),
    ];
    write_dump(root.path(), "lvwiki", "all-time", &text.concat())?;
    step(root.path(), &["lvwiki"])?;
    let path = root.path().join("data/people/2004-02/lvwiki.bin");
    let file = EditionFile::open(&path)?;
    let row = |person, month, edits, articles| Row {
        person,
        month,
        edits,
        articles,
    };
    assert_eq!(file.unlinked, 1);
    // 70 and 6 share a bucket.
    assert_eq!(file.rows(6)?, [row(6, 35, 1, 1), row(70, 36, 2, 1)]);
    assert_eq!(file.rows(7)?, []);
    assert_eq!(mode(&path)?, 0o600);

    // A counted edition is not read again, and its file must be complete.
    fs::remove_dir_all(root.path().join("dumps"))?;
    step(root.path(), &["lvwiki"])?;
    let bytes = fs::read(&path)?;
    fs::write(&path, &bytes[..bytes.len() - 1])?;
    let error = EditionFile::open(&path).expect_err("the file is cut off");
    assert!(error.to_string().ends_with("is cut off"), "{error}");
    fs::write(&path, b"")?;
    let error = EditionFile::open(&path).expect_err("the file is empty");
    assert!(error.to_string().ends_with("has no header"), "{error}");
    Ok(())
}

fn mode(path: &Path) -> Result<u32> {
    use std::os::unix::fs::PermissionsExt;
    Ok(fs::metadata(path)?.permissions().mode() & 0o777)
}

#[test]
fn the_command_line_reaches_this_module() -> Result<()> {
    let root = TestDir::new()?;
    let place = |name: &str| root.path().join(name).display().to_string();
    let (data, output, dumps) = (place("data"), place("output"), place("dumps"));
    let options = ["wiki-econ", "--data-dir", &data, "--output-dir", &output];
    let step = [
        "people",
        "tables",
        "--version",
        VERSION,
        "--dumps-dir",
        &dumps,
    ];
    let cli = crate::Cli::try_parse_from(options.into_iter().chain(step))?;
    fs::create_dir_all(root.path().join("data/people").join(VERSION))?;
    let error = crate::run_with_ops(cli, &crate::RealOps).expect_err("nothing has been counted");
    assert_eq!(error.to_string(), "no edition has been counted");
    Ok(())
}

#[test]
fn a_run_needs_a_month_a_history_and_a_known_project() -> Result<()> {
    let root = TestDir::new()?;
    fs::create_dir_all(root.path().join("dumps/mediawiki_history/2004-02/lvwiki"))?;
    write_table(root.path(), "lvwiki", "20040301", "")?;
    let failure = |wikis: &[&str]| step(root.path(), wikis).map_err(|error| error.to_string());
    assert_eq!(
        failure(&["lvwiki"]),
        Err("lvwiki has no history of 2004-02".to_string())
    );
    assert_eq!(failure(&[]), Err("no edition has been counted".to_string()));
    write_dump(root.path(), "other", "all-time", "")?;
    step(root.path(), &["other"])?;
    assert_eq!(failure(&[]), Err("other belongs to no project".to_string()));
    let mut run = options(root.path());
    run.version = "soon".to_string();
    let error = run.months().expect_err("this is not a month");
    assert_eq!(error.to_string(), "the version is not a month");
    Ok(())
}

#[test]
fn people_are_followed_over_years_levels_and_editions() -> Result<()> {
    let root = TestDir::new()?;
    // 30 people start in Latvian in 2002. A year later, all of them edit more, but in English.
    let movers = 1..=30;
    let latvian: Vec<_> = movers.clone().map(|id| (id, "2002-03", 5)).collect();
    let english: Vec<_> = movers.map(|id| (id, "2003-03", 60)).collect();
    // 40 people stay in Latvian. 26 of them also edit in English in the first year.
    let stayers = (101..=140).flat_map(|id| [(id, "2002-03", 60), (id, "2003-03", 30)]);
    let both: Vec<_> = (101..=126).map(|id| (id, "2002-03", 6)).collect();
    // Three people stop, which is too few to be shown.
    let few: Vec<_> = (201..=203).map(|id| (id, "2002-03", 7)).collect();
    let latvian = history(&latvian) + &history(&stayers.collect::<Vec<_>>()) + &history(&few);
    write_dump(root.path(), "lvwiki", "all-time", &latvian)?;
    write_dump(root.path(), "enwiki", "2002", &history(&both))?;
    write_dump(root.path(), "enwiki", "2003", &history(&english))?;
    step(root.path(), &["lvwiki", "enwiki"])?;
    step(root.path(), &[])?;

    let lv = read(root.path(), "lvwiki.json")?;
    let march =
        |report: &Value, year: usize| report["levels"]["articles"][(year - 2001) * 12 + 2].clone();
    assert_eq!(march(&lv, 2002), json!([0, 33, 40, 0]));
    assert_eq!(march(&lv, 2003), json!([0, 0, 40, 0]));
    assert_eq!(
        lv["start_years"]["here"]["all_pages"]["2003"][1],
        json!([0, 0, 40, 0])
    );
    let year = &lv["changes"]["after_12_months"]["all_pages"]["2002"];
    // 33 people left from the second level, 40 stayed on the third.
    assert_eq!(year[3][0], 33);
    assert_eq!(year[4][4], 40);
    // Within a month everyone stops, and in the months before everyone is new.
    let month = &lv["changes"]["after_1_months"]["all_pages"]["2002"];
    assert_eq!((&month[0][3], &month[3][0]), (&json!(33), &json!(33)));

    let en = read(root.path(), "enwiki.json")?;
    assert_eq!(march(&en, 2003), json!([0, 0, 30, 0]));
    // New in English in 2003, but active since 2002.
    let started = |place: &str| en["start_years"][place]["all_pages"]["2003"].clone();
    assert_eq!(started("here")[2], json!([0, 0, 30, 0]));
    assert_eq!(started("anywhere")[1], json!([0, 0, 30, 0]));

    let all = read(root.path(), "all.json")?;
    let once = |least: &str| all["people_once"]["wiki"]["all_pages"][least][14].clone();
    assert_eq!(once("5"), json!([99, 73, 26]));
    assert_eq!(once("25"), json!([40, 40, 0]));
    assert_eq!(
        all["people_once"]["all"]["all_pages"]["5"][14],
        json!([99, 73, 26])
    );
    let moved = |least: &str| all["movement"]["wiki"][least]["2002"].clone();
    // The three who stopped are hidden, and so is the next smallest count.
    assert_eq!(moved("5")["lvwiki"], json!([73, [40, null, 0, 0, null]]));
    assert_eq!(moved("60")["lvwiki"], json!([40, [40, 0, 0, 0, 0]]));
    // A pair would tell the count for English, and with it the three who stopped.
    assert_eq!(all["pairs"]["5"], json!([]));
    let beside = json!([73, 26, 150 + 2_400 + 156 + 21, 156]);
    assert_eq!(all["beside_english"]["2002"]["lvwiki"], beside);
    Ok(())
}

#[test]
fn people_can_pause_return_change_edition_or_edit_little() -> Result<()> {
    let root = TestDir::new()?;
    let people = |ids: std::ops::Range<u32>, month: &'static str, edits| {
        history(&ids.map(|id| (id, month, edits)).collect::<Vec<_>>())
    };
    // Everyone is active in January 2002; 30 pause until February 2003, 30 return in March 2003.
    let lv = people(0..120, "2002-01", 5)
        + &people(0..30, "2002-06", 1)
        + &people(30..60, "2003-03", 5)
        + &people(60..90, "2003-01", 2)
        // Nobody knows yet where people of the last year go.
        + &people(300..301, "2004-01", 5);
    write_dump(root.path(), "lvwiki", "all-time", &lv)?;
    write_dump(
        root.path(),
        "etwiki",
        "all-time",
        &people(90..120, "2003-01", 9),
    )?;
    step(root.path(), &["lvwiki", "etwiki"])?;
    step(root.path(), &[])?;
    let changes = read(root.path(), "lvwiki.json")?["changes"]["after_12_months"].clone();
    let changes = &changes["all_pages"]["2002"];
    assert_eq!(changes[3], json!([60, 30, 30, 0, 0, 0]));
    assert_eq!(changes[1][3], 30);
    let all = read(root.path(), "all.json")?;
    // Stayed, English, another edition, little, nothing.
    let moved = &all["movement"]["wiki"]["5"]["2002"]["lvwiki"];
    assert_eq!(*moved, json!([120, [30, 0, 30, 30, 30]]));
    assert_eq!(all["pairs"]["5"], json!([[2002, "lvwiki", "etwiki", 30]]));
    Ok(())
}

#[test]
fn a_withheld_count_cannot_be_worked_out_from_known_totals() {
    let table = |rows: [[u64; 3]; 3], known| {
        let sums: Vec<_> = rows.iter().map(|row| row.to_vec()).collect();
        let counts = |row: &Vec<u64>| row.iter().map(|count| *count as u32).collect();
        let people: Vec<_> = sums.iter().map(counts).collect();
        json!(show(&sums, &people, known))
    };
    let few = [[24, 90, 30], [40, 50, 60], [25, 0, 80]];
    assert_eq!(
        table(few, Known::Both),
        json!([[null, 90, null], [40, 50, 60], [null, 0, null]])
    );
    assert_eq!(
        table(few, Known::Rows),
        json!([[null, 90, null], [40, 50, 60], [25, 0, 80]])
    );
    assert_eq!(
        table(few, Known::Columns),
        json!([[null, 90, 30], [40, 50, 60], [null, 0, 80]])
    );
    let enough = [[25, 0, 90]; 3];
    assert_eq!(table(enough, Known::Both), json!(enough));
    assert_eq!(show(&[], &[], Known::Both).len(), 0);
}
