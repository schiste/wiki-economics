use super::topics::{MASKS, THEMES, month_index, share_edits, theme_mask};
use super::*;
use crate::orchestration::MetricComputeOps;
use crate::test_support::{TestDir, init_test_tracing};
use crate::{compute, ingest, schema};
use bzip2::{Compression, write::BzEncoder};
use polars::prelude::*;
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::Write;

const WIKI: &str = "tinywiki";
const SNAPSHOT: &str = "2024-02";

fn names(topics: &[&str]) -> Vec<&'static str> {
    let mask = theme_mask(topics);
    let themes = THEMES.iter().enumerate();
    let themes = themes.filter(|(bit, _)| mask >> bit & 1 == 1);
    themes.map(|(_, theme)| theme.id.as_str()).collect()
}

fn write_bz2(path: &Path, text: &str) -> Result<()> {
    fs::create_dir_all(path.parent().context("fixture has no directory")?)?;
    let mut encoder = BzEncoder::new(File::create(path)?, Compression::fast());
    encoder.write_all(text.as_bytes())?;
    encoder.finish()?;
    Ok(())
}

fn write_table(path: &Path, columns: Vec<Column>) -> Result<()> {
    let mut frame = DataFrame::new_infer_height(columns)?;
    ParquetWriter::new(File::create(path)?).finish(&mut frame)?;
    Ok(())
}

fn edit(
    wiki: &str,
    revision: usize,
    (day, page, namespace, bot): (&str, &str, &str, &str),
) -> String {
    let revision = revision.to_string();
    let time = format!("{day} 12:00:00.0");
    let title = format!("Page {page}");
    let mut row = vec![""; schema::COLUMNS.len()];
    for (name, value) in [
        ("wiki_db", wiki),
        ("event_entity", "revision"),
        ("event_type", "create"),
        ("event_timestamp", &time),
        ("event_user_id", "7"),
        ("event_user_text", "TestUser"),
        ("event_user_is_bot_by", bot),
        ("event_user_is_anonymous", "false"),
        ("event_user_is_temporary", "false"),
        ("event_user_registration_timestamp", "2023-01-01 00:00:00.0"),
        ("event_user_first_edit_timestamp", &time),
        ("page_id", page),
        ("page_title", &title),
        ("page_namespace", namespace),
        ("page_namespace_is_content", "true"),
        ("page_is_redirect", "false"),
        ("revision_id", &revision),
        ("revision_parent_id", "0"),
        ("revision_minor_edit", "false"),
        ("revision_text_bytes", "1200"),
        ("revision_text_bytes_diff", "100"),
        ("revision_is_identity_reverted", "false"),
        ("revision_is_identity_revert", "false"),
    ] {
        let column = schema::COLUMNS.iter().position(|column| *column == name);
        row[column.expect("fixture column exists")] = value;
    }
    row.join("\t") + "\n"
}

/// A computed edition, its search dump, and the subject table.
struct Fixture {
    wiki: &'static str,
    root: TestDir,
    data: PathBuf,
    output: PathBuf,
    candidate: PathBuf,
}

impl Fixture {
    fn new() -> Result<Self> {
        Self::of(WIKI)
    }

    fn of(wiki: &'static str) -> Result<Self> {
        init_test_tracing();
        let root = TestDir::new()?;
        let folder = |name: &str| root.path().join(name);
        let (data, output, candidate) = (folder("data"), folder("output"), folder("candidate"));
        let edits = [
            ("2024-01-02", "1", "0", ""),
            ("2024-01-09", "1", "0", ""),
            ("2024-01-10", "1", "0", ""),
            ("2024-01-10", "2", "0", ""),
            ("2024-01-10", "2", "1", ""),
            ("2024-02-03", "2", "0", "name"),
            ("2024-02-03", "3", "0", "name"),
            ("2024-02-04", "4", "0", ""),
            ("2024-02-05", "900", "0", ""),
            ("2024-02-06", "901", "0", ""),
            ("2024-02-07", "902", "0", ""),
            ("2024-02-08", "903", "0", ""),
            ("2024-03-01", "1", "0", ""),
        ];
        let rows: String = edits
            .into_iter()
            .enumerate()
            .map(|(i, row)| edit(wiki, i + 1, row))
            .collect();
        write_bz2(
            &data.join(format!("raw/{wiki}/2024-02.{wiki}.all-time.tsv.bz2")),
            &rows,
        )?;
        ingest::ingest_wiki_snapshot(wiki, SNAPSHOT, &data)?;
        compute::compute_all_for_snapshot(wiki, SNAPSHOT, &data, &candidate)?;
        let fixture = Self {
            wiki,
            root,
            data,
            output,
            candidate,
        };
        fixture.write_subjects(&[8, 9, 12])?;
        let tags = |topic: &str| {
            format!(
                r#""weighted_tags": ["other/a]|1", "classification.prediction.articletopic/{topic}|900"]"#
            )
        };
        let page =
            |id: u32, body: String| format!("{{\"index\": {{\"_id\": \"{id}\"}}}}\n{{{body}}}\n");
        let search = [
            page(
                1,
                format!(r#""wikibase_item": "Q12", {}"#, tags("STEM.Physics")),
            ),
            page(
                2,
                format!(
                    r#""text": "\"weighted_tags\": [", "title": "Page 2", "redirect": [{{"namespace": 0, "title": "Page 901"}}], {}"#,
                    tags("Culture.Sports")
                ),
            ),
            page(
                3,
                format!(r#""wikibase_item": "Q9", {}"#, tags("Culture.Sports")),
            ),
            page(4, r#""weighted_tags": []"#.to_string()),
            page(
                902,
                r#""page_type": "redirect", "redirect_target": {"title": "Page 2", "fragment": "\"a}"}, "title": "Page 902""#.to_string(),
            ),
            page(903, r#""redirect_target": {"title": "Nowhere"}, "title": "Page 903""#.to_string()),
        ];
        fixture.write_search("20240301", &search.concat())?;
        fs::create_dir_all(fixture.root.path().join("dumps/20240308"))?;
        Ok(fixture)
    }

    fn write_subjects(&self, items: &[u32]) -> Result<()> {
        let folder = self.root.path().join("subjects");
        fs::create_dir_all(&folder)?;
        let bits =
            json!({"bits": ["Culture.Sports", "Culture.Literature", "Culture.Biography.Women"]});
        fs::write(folder.join("topics.json"), bits.to_string())?;
        let topics = [1_u64, 1, 0b101].to_vec();
        let subjects = vec![
            Column::new("q".into(), items.to_vec()),
            Column::new("topics".into(), topics),
            Column::new("nonarticle".into(), [0_u8, 1, 0]),
        ];
        write_table(&folder.join("subjects.parquet"), subjects)?;
        let unlinked = vec![
            Column::new("wiki".into(), [WIKI, "otherwiki"]),
            Column::new("page_id".into(), [4_u32, 1]),
            Column::new("topics".into(), [0b10_u64, 1]),
        ];
        write_table(&folder.join("unlinked-articles.parquet"), unlinked)
    }

    fn write_search(&self, week: &str, text: &str) -> Result<()> {
        let folder = self
            .root
            .path()
            .join("dumps")
            .join(week)
            .join(format!("index_name={}_content", self.wiki));
        write_bz2(&folder.join("part-0.json.bz2"), text)?;
        Ok(fs::write(folder.join("_SUCCESS"), "")?)
    }

    fn request(&self) -> ThemeRequest<'_> {
        ThemeRequest {
            wiki: self.wiki,
            snapshot: SNAPSHOT,
            data_dir: &self.data,
            output_dir: &self.output,
            candidate_dir: &self.candidate,
        }
    }

    fn sources(&self) -> ThemeSources {
        ThemeSources {
            dumps: self.root.path().join("dumps"),
            subjects: self.root.path().join("subjects"),
        }
    }

    fn report(&self) -> Result<Value> {
        let path = self.candidate.join(self.wiki).join(REPORT_FILE);
        Ok(serde_json::from_slice(&fs::read(path)?)?)
    }
}

#[test]
fn topics_become_themes_with_catch_alls_used_only_when_nothing_is_more_precise() {
    assert_eq!(
        names(&["Culture.Media.Media*", "Culture.Media.Books"]),
        ["arts"]
    );
    assert_eq!(names(&["Culture.Media.Media*"]), ["media"]);
    assert_eq!(
        names(&["Culture.Media.Software", "STEM.STEM*"]),
        ["science"]
    );
    let athlete = [
        "Culture.Biography.Biography*",
        "Culture.Sports",
        "Geography.Regions.Asia.Asia*",
    ];
    assert_eq!(names(&athlete), ["people", "sport"]);
    assert_eq!(names(&["Geography.Regions.Europe.Europe*"]), ["places"]);
    assert!(names(&[]).is_empty());
    assert_eq!(month_index("2001-02-05"), Some(1));
    assert_eq!(month_index("1999-12"), None);
}

#[test]
fn shared_edits_stay_whole_and_add_up_to_the_real_total() {
    let mut counts = vec![0; MASKS];
    (counts[0], counts[0b11], counts[0b10101]) = (2, 5, 1);
    let shared = share_edits(&counts);
    assert_eq!(shared.iter().sum::<u64>(), 8);
    assert_eq!(shared.last(), Some(&2));
}

#[test]
fn a_candidate_gets_themes_that_match_its_published_edits() -> Result<()> {
    let fixture = Fixture::new()?;
    prepare_from(fixture.request(), Some(fixture.sources()));
    let report = fixture.report()?;
    assert_eq!(report["search_dump"], "20240301");
    // people, arts, media, sport, places, society, science, other
    let january = month_index("2024-01").context("January")?;
    assert_eq!(report["people"][january], json!([2, 0, 0, 2, 0, 0, 0, 0]));
    assert_eq!(
        report["people"][january + 1],
        json!([0, 1, 0, 2, 0, 0, 0, 0]),
        "edits to redirects count for their target, found by its title or by the number of the redirect"
    );
    assert_eq!(report["bots"][january + 1], json!([0, 0, 0, 1, 0, 0, 0, 1]));
    assert_eq!(report["people"].as_array().map(Vec::len), Some(january + 2));
    let gone = report["gone"].as_array().context("gone")?;
    assert_eq!(
        gone[january + 1],
        json!([2, 0]),
        "900 was deleted, 903 leads nowhere"
    );
    assert_eq!(gone.len(), january + 2);
    assert_eq!(report["surges"], json!({"Page 1": ["people", "sport"]}));

    // Without its summary the surges come from the weekly table itself.
    fs::remove_dir_all(fixture.candidate.join(WIKI).join(".variation"))?;
    prepare_from(fixture.request(), Some(fixture.sources()));
    assert_eq!(fixture.report()?, report);
    Ok(())
}

#[test]
fn a_failed_count_keeps_the_previous_report_and_never_fails_the_candidate() -> Result<()> {
    let fixture = Fixture::new()?;
    crate::RealOps.compute_candidate_themes(fixture.request());
    assert!(
        fixture.report().is_err(),
        "a machine without the dumps skips the stage"
    );
    let run = || prepare_from(fixture.request(), Some(fixture.sources()));
    let published = fixture.output.join(WIKI);
    fs::create_dir_all(&published)?;

    fixture.write_search("20240315", "{\"index\": {\"_id\": 1}}\n{\"title\": \"cut")?;
    run();
    assert!(fixture.report().is_err());
    fs::remove_dir_all(fixture.root.path().join("dumps/20240315"))?;
    run();
    fs::rename(
        fixture.candidate.join(WIKI).join(REPORT_FILE),
        published.join(REPORT_FILE),
    )?;

    fixture.write_subjects(&[9, 8, 12])?;
    run();
    let kept: Value = serde_json::from_slice(&fs::read(published.join(REPORT_FILE))?)?;
    assert_eq!(fixture.report()?, kept);

    // The chapters of a textbook have no themes, so Wikibooks gets no report at all.
    let wiki = "frwikibooks";
    for folder in [&fixture.output, &fixture.candidate] {
        fs::create_dir_all(folder.join(wiki))?;
    }
    let old = fixture.output.join(wiki).join(REPORT_FILE);
    fs::copy(published.join(REPORT_FILE), old)?;
    let mut request = fixture.request();
    request.wiki = wiki;
    prepare_from(request, Some(fixture.sources()));
    assert!(!fixture.candidate.join(wiki).join(REPORT_FILE).exists());

    let totals = vec![[0; 2]; month_index(SNAPSHOT).context("month")? + 1];
    let partitions = edits::published_partitions(fixture.request(), totals.len())?;
    let counts = edits::count(
        &partitions,
        &Placement::Pages(search::Pages::default()),
        &[0],
        &[],
        totals.len(),
    )?;
    let mismatch = Report::new(fixture.request(), String::new(), &[], &counts, &totals);
    assert!(mismatch.is_err_and(|error| error.to_string().contains("[4, 0] is not [0, 0]")));
    Ok(())
}

#[test]
fn a_wiktionary_page_belongs_to_the_languages_it_describes() -> Result<()> {
    let read = languages::page_themes("frwiktionary")?;
    let page = |fields: &str| read(format!("{{{fields}, \"title\": \"mot\"}}").as_bytes());
    // own, germanic, romance, slavic, europe, asia, world, other
    assert_eq!(page(r#""heading": ["Français", "Étymologie"]"#), Some(1));
    let two = r#""category": ["russe"], "heading": ["Allemand", "Italien"]"#;
    assert_eq!(page(two), Some(0b110), "headings say more than categories");
    assert_eq!(
        page(r#""heading": ["Nom"], "category": ["russe"]"#),
        Some(0b1000)
    );
    assert_eq!(page(r#""heading": ["kot (Allemand)"]"#), Some(0b10));
    assert_eq!(page(r#""heading": ["Allemand (ancien)"]"#), Some(0b10));
    assert_eq!(page(r#""text": "\"heading\": [\"Allemand\"]""#), None);
    assert_eq!(page(r#""heading": [1]"#), None);
    assert!(languages::page_themes("tinywiktionary").is_err());
    let khmer = languages::page_themes("kmwiktionary")?;
    assert_eq!(
        khmer(br#"{"heading": []}"#),
        Some(1),
        "its own words go unnamed"
    );
    Ok(())
}

#[test]
fn a_wiktionary_candidate_counts_its_entries_by_language() -> Result<()> {
    let fixture = Fixture::of("cowiktionary")?;
    let row = |id: u32, language: &str| {
        format!("{{\"index\": {{\"_id\": \"{id}\"}}}}\n{{\"heading\": [\"{language}\"]}}\n")
    };
    fixture.write_search("20240301", &(row(1, "Corsu") + &row(2, "Latino")))?;
    prepare_from(fixture.request(), Some(fixture.sources()));
    let report = fixture.report()?;
    let january = month_index("2024-01").context("January")?;
    assert_eq!(report["people"][january], json!([3, 0, 1, 0, 0, 0, 0, 0]));
    assert_eq!(report["surges"], json!({"Page 1": ["own"]}));
    Ok(())
}

#[test]
fn a_wikisource_candidate_counts_every_namespace_by_its_section() -> Result<()> {
    let fixture = Fixture::of("brwikisource")?;
    prepare_from(fixture.request(), Some(fixture.sources()));
    let report = fixture.report()?;
    let january = month_index("2024-01").context("January")?;
    // texts, scans, books, authors, discussion, community, tools, other
    assert_eq!(report["people"][january], json!([4, 0, 0, 0, 1, 0, 0, 0]));
    assert_eq!(report["surges"], json!({"Page 1": ["texts"]}));

    let sections = sections::Sections::load("enwikisource")?;
    let masks = [104, 106, 102, 114, 4, 10, 100].map(|space| sections.mask(Some(space)));
    assert_eq!(masks, [2, 4, 8, 1, 32, 64, 0]);
    assert_eq!((sections.mask(Some(105)), sections.mask(None)), (16, 0));
    assert!(sections::Sections::load("tinywikisource").is_err());
    Ok(())
}

#[test]
fn a_quote_page_without_a_link_gets_the_subject_of_the_article_with_its_title() -> Result<()> {
    let fixture = Fixture::of("tlwikiquote")?;
    let row =
        |id: u32| format!("{{\"index\": {{\"_id\": \"{id}\"}}}}\n{{\"title\": \"Page {id}\"}}\n");
    fixture.write_search("20240301", &(row(1) + &row(2)))?;
    let matched = fixture.root.path().join("subjects/matched-quote-pages.tsv");
    // Subject 77 is not in the table, and the last line is another edition's page.
    fs::write(
        &matched,
        "tlwikiquote\t1\t8\ntlwikiquote\t2\t77\nfrwikiquote\t2\t8\n",
    )?;
    prepare_from(fixture.request(), Some(fixture.sources()));
    let report = fixture.report()?;
    let january = month_index("2024-01").context("January")?;
    assert_eq!(report["people"][january], json!([0, 0, 0, 3, 0, 0, 0, 1]));
    Ok(())
}
