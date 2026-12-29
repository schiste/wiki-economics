use super::*;
use crate::{dashboard, test_support::TestDir};
use polars::prelude::*;

#[test]
fn a_database_name_gives_its_project() {
    let domain = |wiki| project(wiki).map(|project| project.domain.as_str());
    assert_eq!(domain("frwiki"), Some("wikipedia.org"));
    assert_eq!(domain("zh_min_nanwiktionary"), Some("wiktionary.org"));
    assert_eq!(domain("enwikisource"), Some("wikisource.org"));
    assert_eq!(domain("wiktionary"), None);
    assert!(project("frwiki").is_some_and(|project| project.themes.is_some()));
    assert!(project("frwikibooks").is_some_and(|project| project.themes.is_none()));
}

#[test]
fn only_wikipedias_count_as_all_wikipedias() {
    assert!(counts_in_all_wikipedias("frwiki"));
    assert!(!counts_in_all_wikipedias("frwikibooks"));
    assert!(is_listed_edition("frwikibooks"));
    assert!(!is_listed_edition("frwiki") && !is_listed_edition("xxwikibooks"));
}

#[test]
fn content_is_the_main_namespace_unless_the_edition_says_more() {
    assert_eq!(content_namespaces("frwiki"), [0]);
    assert!(content_namespaces("enwikisource").contains(&104));
    let listed = CONFIG.content_namespaces.iter();
    for (wiki, spaces) in listed {
        assert!(is_listed_edition(wiki), "{wiki}");
        assert!(spaces.contains(&0) && spaces.len() > 1, "{wiki}");
    }
}

#[test]
fn surging_pages_come_from_every_content_namespace() -> anyhow::Result<()> {
    let mut weeks = df!(
        "wiki" => &["enwikisource"; 3],
        "page_namespace" => &[0_i32, 1, 104],
        "week_start" => &["2026-01-05"; 3],
        "page_title" => &["Work", "Talk", "Page"],
        "previous_week_edits" => &[1_i64; 3],
        "edits" => &[2_i64; 3],
        "wow_change" => &[1_i64; 3],
        "wow_rate" => &[1.0_f64; 3],
    )?;
    let output = TestDir::new()?;
    let mut scope = dashboard::VariationScope::default();
    scope.observe(&weeks, "enwikisource", output.path())?;
    let folder = output.path().join("enwikisource");
    std::fs::create_dir_all(&folder)?;
    let file = std::fs::File::create(folder.join("page_weekly_edits.parquet"))?;
    ParquetWriter::new(file).finish(&mut weeks)?;
    dashboard::record_weekly_summary(output.path(), "enwikisource", scope)?;
    let surges = dashboard::surge_titles(output.path(), "enwikisource")?;
    let mut titles = surges.iter().map(|(_, title)| title).collect::<Vec<_>>();
    titles.sort();
    assert_eq!(titles, ["Page", "Work"]);
    Ok(())
}
