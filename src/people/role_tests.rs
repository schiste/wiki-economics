use super::tests::{line, pack_dump, write_log, write_table};
use super::*;
use crate::test_support::TestDir;
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::PermissionsExt;

const VERSION: &str = "2006-12";
const NEXT: &str = "20070101";

fn step(root: &Path, make: impl Fn(Run) -> PeopleStep) -> Result<()> {
    let run = Run {
        version: VERSION.to_string(),
        workers: 2,
        dumps_dir: root.join("dumps"),
        logs_dir: root.join("logs"),
    };
    super::run(&make(run), &root.join("data"), &root.join("output"))
}

fn read(root: &Path, name: &str) -> Result<Value> {
    let path = root.join("output/_roles").join(name);
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

/// Edits of an account whose shared number is ten times its own.
fn edits(account: u32, month: &str, times: usize) -> String {
    let own = account.to_string();
    line(&format!("{own}0"), month, true, &[("event_user_id", &own)]).repeat(times)
}

/// A change of roles: the event, the month, the account, all its roles from then on.
fn change(event: &str, month: &str, account: u32, roles: &str) -> String {
    let (own, shared) = (account.to_string(), format!("{account}0"));
    let bot = if roles.starts_with("bot") {
        "group"
    } else {
        ""
    };
    let changes = [
        ("event_log_id", event),
        ("event_entity", "user"),
        ("event_type", "altergroups"),
        ("user_id", &own),
        ("user_central_id", &shared),
        ("user_groups_historical", roles),
        ("user_is_bot_by", bot),
    ];
    line("", month, false, &changes)
}

/// Something that only an admin can do.
fn work(account: u32, month: &str, entity: &str, event: &str, roles: &str) -> String {
    let changes = [
        ("event_entity", entity),
        ("event_type", event),
        ("event_user_groups_historical", roles),
    ];
    line(&format!("{account}0"), month, false, &changes)
}

/// The number of a month in the tables.
fn at(year: usize, month: usize) -> usize {
    (year - 2001) * 12 + month - 1
}

fn latvian(root: &Path) -> Result<()> {
    let history = [
        // A lasting admin, who is a bureaucrat for some months.
        edits(7, "2005-01", 6),
        change("11", "2005-03", 7, "sysop"),
        edits(7, "2005-04", 2),
        change("12", "2005-06", 7, "bureaucrat,sysop"),
        change("13", "2005-09", 7, "sysop"),
        // Two limited terms. Nothing in the history says that they ended.
        edits(8, "2005-02", 1),
        change("14", "2005-02", 8, "sysop"),
        change("15", "2005-08", 8, "sysop"),
        change("16", "2005-12", 8, "oversight,confirmed"),
        // In charge since before there was a log.
        edits(9, "2004-01", 1),
        change("17", "2005-05", 11, "bot,sysop"),
        // A bot from before the log.
        line(
            "130",
            "2003-05",
            true,
            &[("event_user_id", "13"), ("event_user_is_bot_by", "group")],
        ),
        // A global volunteer, who gave this back on another wiki.
        change("20", "2005-04", 14, "checkuser"),
        // Never edited, so there is no career to follow.
        change("19", "2006-10", 12, "sysop"),
        change("18", "2007-01", 7, ""),
        work(7, "2005-04", "page", "delete", "sysop").repeat(3),
        work(7, "2005-04", "user", "alterblocks", "sysop"),
        work(9, "2005-04", "page", "restore", "editor,sysop"),
        work(9, "2005-04", "page", "delete", "editor"),
        work(9, "2005-04", "page", "move", "sysop"),
        "short\n".to_string(),
    ];
    pack_dump(root, VERSION, "lvwiki", "all-time", &history.concat())?;
    let listed = "(7,'sysop',NULL),(8,'suppress',NULL),(9,'sysop',NULL),(9,'extendedconfirmed',NULL),(10,'sysop',NULL),(13,'bot',NULL);";
    write_table(root, "lvwiki", NEXT, listed)?;
    let event = |number: &str, kind: &str, params: &str| {
        format!(
            "<logitem>\n<id>{number}</id>\n<contributor>\n<id>999</id>\n</contributor>\n\
             <type>{kind}</type>\n<params xml:space=\"preserve\">{params}</params>\n</logitem>\n"
        )
    };
    let limited = |until: &str| {
        format!(
            "a:4:{{s:12:\"4::oldgroups\";a:0:{{}}s:12:\"5::newgroups\";a:1:{{i:0;s:5:\"sysop\";}}\
             s:11:\"oldmetadata\";a:0:{{}}s:11:\"newmetadata\";a:1:{{i:0;a:1:{{s:6:\"expiry\";{until}}}}}}}"
        )
    };
    let log = event("11", "rights", &limited("N;"))
        + &event("14", "rights", &limited("s:14:\"20050515000000\";"))
        + &event("15", "rights", &limited("s:14:\"20051015000000\";"))
        + &event("16", "rights", "oversight")
        + &event("17", "delete", &limited("s:14:\"20050601000000\";"));
    // The whole log is not read when its parts are there.
    write_log(root, "lvwiki", NEXT, "pages-logging.xml", "")?;
    write_log(root, "lvwiki", NEXT, "pages-logging1.xml", &log)
}

/// Sixty admins who started in January 2004, half of whom stop within a year. Later
/// one from the other edition joins them.
fn estonian(root: &Path) -> Result<()> {
    let people = 100..160;
    let mut history: String = people.clone().map(|id| edits(id, "2004-01", 1)).collect();
    history.extend(people.map(|id| change("1", "2005-01", id, "sysop")));
    history.extend((100..130).map(|id| change("2", "2005-07", id, "")));
    history.push_str(&edits(9, "2004-01", 1));
    history.push_str(&change("3", "2006-06", 9, "sysop"));
    pack_dump(root, VERSION, "etwiki", "all-time", &history)?;
    write_table(root, "etwiki", NEXT, "")?;
    write_log(root, "etwiki", NEXT, "pages-logging.xml", "")
}

#[test]
fn roles_are_followed_until_they_end() -> Result<()> {
    let root = TestDir::new()?;
    latvian(root.path())?;
    estonian(root.path())?;
    let wikis = ["lvwiki", "etwiki"].map(str::to_string).to_vec();
    step(root.path(), |run| PeopleStep::Count {
        wikis: wikis.clone(),
        run,
    })?;
    step(root.path(), |run| PeopleStep::Roles { run })?;

    let private = root.path().join("data/people").join(VERSION);
    let mode = |path: &Path| fs::metadata(path).map(|file| file.permissions().mode() & 0o777);
    assert_eq!(mode(&private)?, 0o700);
    for name in ["lvwiki.bin", "lvwiki.roles.json"] {
        assert_eq!(mode(&private.join(name))?, 0o600, "{name}");
    }

    let lv = read(root.path(), "lvwiki.json")?;
    let roles = lv["roles"].as_object().expect("a table for each role");
    let names: Vec<_> = roles.keys().collect();
    assert_eq!(names, ["bot", "bureaucrat", "suppress", "sysop"]);
    let held = |role: &str, year, month| roles[role]["held"][at(year, month)].clone();
    let admins = [
        (2004, 12),
        (2005, 1),
        (2005, 2),
        (2005, 3),
        (2005, 5),
        (2005, 8),
        (2005, 10),
    ];
    let counts = admins.map(|(year, month)| held("sysop", year, month));
    assert_eq!(json!(counts), json!([0, 1, 2, 3, 2, 3, 2]));
    assert_eq!(
        (held("bureaucrat", 2005, 8), held("bureaucrat", 2005, 9)),
        (json!(1), json!(0))
    );
    assert_eq!(held("suppress", 2006, 12), 1);
    // One of the three in the log is not on the list of today.
    let newest = [(2006, 11), (2006, 12)].map(|(year, month)| held("sysop", year, month));
    assert_eq!(json!(newest), json!([3, 2]));
    let bots = [(2004, 12), (2005, 1), (2005, 5)];
    let bots = bots.map(|(year, month)| held("bot", year, month));
    assert_eq!(json!(bots), json!([0, 1, 2]));
    let moves =
        |change: &str| [2, 3, 5, 10].map(|month| roles["sysop"][change][at(2005, month)].clone());
    assert_eq!(
        json!([moves("gained"), moves("lost")]),
        json!([[1, 1, 0, 0], [0, 0, 1, 1]])
    );
    assert_eq!(roles["sysop"]["edited"][at(2005, 4)], 1);
    let april = at(2005, 4);
    let of_admins = &lv["admins"];
    assert_eq!(of_admins["used_tools"][april], 2);
    assert_eq!(of_admins["silent"][april], 1);
    assert_eq!(of_admins["edits"][april], 2);
    // One of the two who did something did half of it.
    assert_eq!(of_admins["hands"][4], json!([1, 2, 5]));
    assert_eq!(of_admins["months_before"][4], Value::Null);
    assert_eq!(lv["everyone"]["active"][at(2005, 1)], 1);

    let et = read(root.path(), "etwiki.json")?;
    assert_eq!(et["admins"]["months_before"][4], 12);
    assert_eq!(et["admins"]["months_since_first_edit"][5], 35);

    let all = read(root.path(), "all.json")?;
    let group = &all["admins"]["wiki"];
    assert_eq!(group["people"][at(2006, 5)], json!([32, 0]));
    // One person is in both editions now, which the total would give away.
    assert_eq!(group["people"][at(2006, 6)], Value::Null);
    assert_eq!(group["months_before"][4], json!([62, 12, 12, 12]));
    assert_eq!(group["kept"][4], json!([100, 50]));
    // One admin started in 2005. The total is known, so 28 would give that away.
    let years = [2003, 2004, 2005].map(|year| &group["first_edit_years"][year - 2001]);
    assert_eq!(json!(years), json!([0, null, null]));
    assert_eq!(all["admins"]["wiktionary"]["kept"][4], Value::Null);
    Ok(())
}

#[test]
fn roles_need_a_count_and_a_log() -> Result<()> {
    let root = TestDir::new()?;
    fs::create_dir_all(root.path().join("data/people").join(VERSION))?;
    let failure = |step: Result<()>| step.map_err(|error| format!("{error:#}"));
    let roles = || failure(step(root.path(), |run| PeopleStep::Roles { run }));
    assert_eq!(roles(), Err("no edition has been counted".to_string()));
    estonian(root.path())?;
    let wikis = vec!["etwiki".to_string()];
    step(root.path(), |run| PeopleStep::Count {
        wikis: wikis.clone(),
        run,
    })?;
    fs::remove_file(
        root.path()
            .join("logs/etwiki/20070101/etwiki-20070101-pages-logging.xml.gz"),
    )?;
    let error = roles().expect_err("the log is missing");
    assert!(
        error.starts_with("the roles of etwiki: no pages-logging in"),
        "{error}"
    );
    fs::remove_dir_all(root.path().join("logs"))?;
    let error = roles().expect_err("the folder is missing");
    assert!(
        error.contains("no ") && error.contains("etwiki/20070101"),
        "{error}"
    );
    Ok(())
}
