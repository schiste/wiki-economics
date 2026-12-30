import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";
import {experimentsData} from "./data-build/experiments-data.js";
import {accents} from "./src/components/accents.js";
import {articleUrl} from "./src/components/article-url.js";
import {growthRings, ringOutline, ringPoint, yearlyTotals} from "./src/components/ring-geometry.js";
import {seating, seedPositions} from "./src/components/seed-head.js";
import {experimentLink, sharedEdition, sharedState} from "./src/components/share-link.js";
import {posterGrid} from "./src/components/share-picture.js";
import {dealRounds, newcomerClasses, remaining, scoreGuess} from "./src/components/stay-rounds.js";
import {directionsOf, treeWords} from "./src/components/tree-directions.js";
import {treePaths} from "./src/components/tree-paths.js";
import {THEME_TOPICS, topicName} from "./src/components/theme-topics.js";
import {balancePoint, separate, themePulls} from "./src/components/theme-pull.js";

const require = createRequire(import.meta.url);
const THEMES = directionsOf({themes: "topics"});

test("the projection adds people and bots separately and pads missing months", () => {
  const {Table, writeParquet} = require("parquet-wasm");
  const {tableFromArrays, tableToIPC} = require("apache-arrow");
  const directory = mkdtempSync(path.join(tmpdir(), "experiments-"));
  try {
    const entries = [];
    const partition = (metric, columns) => {
      const table = tableFromArrays(columns);
      const bytes = writeParquet(Table.fromIPCStream(tableToIPC(table, "stream")));
      mkdirSync(path.join(directory, "frwiki"), {recursive: true});
      writeFileSync(path.join(directory, "frwiki", metric + ".parquet"), bytes);
      entries.push({metric, wiki: "frwiki", scope: "wiki", file: `browser-data/${metric}/frwiki.parquet`,
        rows: table.numRows, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex")});
    };
    partition("gdp", {
      wiki: ["frwiki", "frwiki", "frwiki", "frwiki"],
      year_month: ["2001-02", "2001-02", "2001-02", "2001-04"],
      user_type: ["registered", "temporary", "bot", "registered"],
      total_edits: Int32Array.of(5, 2, 9, 4),
    });
    partition("labor_cohorts", {
      wiki: ["frwiki", "frwiki"], cohort_year: ["2001", "2001"], year: ["2001", "2003"],
      initial_editors: Int32Array.of(10, 10), survived_editors: Int32Array.of(10, 3),
    });
    partition("inequality", {
      wiki: Array(4).fill("frwiki"), year_month: ["2001-04", "2001-04", "2001-04", "2001-03"],
      period_type: ["month", "quarter", "month", "month"], user_type: ["registered", "registered", "bot", "registered"],
      total_editors: Int32Array.of(8, 20, 3, 7), min_editors_50pct: Int32Array.of(2, 5, 1, 1),
    });
    writeFileSync(path.join(directory, "browser-data-index.json"), JSON.stringify({entries}));
    const surge = {wiki: "frwiki", week_start: "2001-03-05", page_title: "Lune", edits: 40};
    writeFileSync(path.join(directory, "defaults_edit_variation.json"), JSON.stringify({byWiki: [
      {topVariation: [surge, {...surge, wiki: "xxwiki"}]}, {topVariation: [surge]},
    ]}));
    assert.deepEqual(JSON.parse(experimentsData(directory)), {start: "2001-01", months: 4, editions: {frwiki: {
      people: [0, 7, 0, 4], bots: [0, 9, 0, 0], classes: {2001: [10, 0, 3]}, crowd: [[8, 2]], surges: [[2, "Lune", 40]],
    }}});

    // Columns are matched by name, because the page and the counts order themes differently.
    const themes = THEMES.map(({id}) => id).reverse();
    const month = (id, edits) => themes.map(theme => theme === id ? edits : 0);
    mkdirSync(path.join(directory, "frwiki"), {recursive: true});
    const report = {schema_version: 1, wiki: "frwiki", start: "2001-01", themes,
      people: [...Array(12).fill(month("sport", 2)), month("other", 3)], bots: Array(13).fill(month("science", 1)),
      surges: {Lune: ["people", "science"]}};
    const save = () => writeFileSync(path.join(directory, "frwiki/article_themes.json"), JSON.stringify(report));
    save();
    const {themes: drawn, surges} = JSON.parse(experimentsData(directory)).editions.frwiki;
    assert.deepEqual(drawn, {months: 13, people: [[0, 0, 24, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 3]],
      bots: [[0, 0, 0, 0, 0, 0, 12, 0], [0, 0, 0, 0, 0, 0, 1, 0]]});
    assert.deepEqual(surges, [[2, "Lune", 40, 6]]);
    report.gone = [...Array(12).fill([1, 2]), [0, 5]];
    save();
    assert.deepEqual(JSON.parse(experimentsData(directory)).editions.frwiki.themes.gone, [[12, 24], [0, 5]],
      "edits to deleted pages stay outside the eight directions");
    report.themes = themes.slice(1);
    save();
    assert.throws(() => experimentsData(directory), /Invalid article themes/);

    entries[0].sha256 = "0".repeat(64);
    writeFileSync(path.join(directory, "browser-data-index.json"), JSON.stringify({entries}));
    assert.throws(() => experimentsData(directory), /Browser index mismatch/);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test("each growth ring starts where the previous year ended", () => {
  const people = [Array(8).fill(1), [1, 1, 1, 1, 1, 0, 1, 1]];
  const bots = [[2, 0, 0, 0, 0, 0, 0, 0], Array(8).fill(0)];
  const rings = growthRings({people, bots});
  assert.deepEqual(rings.map(ring => ring.year), [2001, 2002]);
  assert.deepEqual(rings[1].inner, rings[0].outer);
  assert.equal(rings[1].outer[0], 1, "the furthest theme fills the drawing");
  assert.equal(rings[0].middle[0], 0.5, "a quarter of the edits fills a quarter of the area");
  assert.equal(rings[1].outer[5], rings[1].inner[5], "themes without edits add nothing");
  assert.deepEqual(yearlyTotals({people, bots}), [
    {year: 2001, people: 8, bots: 2}, {year: 2002, people: 7, bots: 0},
  ]);
  assert.deepEqual(ringPoint(10, 0).map(Math.round), [0, -10]);
  assert.deepEqual(ringPoint(10, 2).map(Math.round), [10, 0]);
  assert.match(ringOutline(Array(8).fill(1), 100), /^M0\.0,-100\.0(C[^C]+){8}Z$/);
  const none = [Array(8).fill(0)];
  assert.equal(growthRings({people: none, bots: none})[0].outer[0], 0, "an empty edition has no NaN radius");
});

test("a shared link opens one experiment as it was shown", () => {
  const link = experimentLink("tug", {wiki: "frwiki", year: 2012, by: null}, "https://example.org/experiments?wiki=dewiki&year=2003#rings");
  assert.equal(link, "https://example.org/experiments?wiki=frwiki&year=2012#tug");
  assert.deepEqual(sharedState("tug", link), {wiki: "frwiki", year: 2012, by: null});
  assert.deepEqual(sharedState("rings", link), {wiki: "frwiki", year: null, by: null}, "the year belongs to the experiment in the link");
  assert.equal(sharedState("tug", "https://example.org/experiments?year=soon#tug").year, null);
});

test("the other experiments follow the edition chosen in one", () => {
  const seen = [];
  const {join, pick} = sharedEdition(wiki => seen.push(["address", wiki]));
  const [tree, flower] = ["tree", "flower"].map(name => join({choose: wiki => seen.push([name, wiki])}));
  assert.ok(tree && flower);
  pick("frwiki", tree);
  assert.deepEqual(seen, [["flower", "frwiki"], ["address", "frwiki"]]);
});

test("a poster has room for every tree", () => {
  const {cell, height, places} = posterGrid(363, 2840);
  assert.equal(places.length, 363);
  assert.equal(new Set(places.map(String)).size, 363);
  assert.ok(places.every(([x, y]) => x >= cell / 2 && x <= 2840 - cell / 2 + 1e-6 && y + cell / 2 <= height));
  const {people, bots} = treePaths({people: [Array(8).fill(1)], bots: [Array(8).fill(1)]}, 10);
  assert.equal(people.split("Z").length, 3, "the inner and outer edge of one ring");
  assert.notEqual(people, bots);
  const lone = treePaths({people: [[5, 0, 0, 0, 0, 0, 0, 0]], bots: [[9, 0, 0, 0, 0, 0, 0, 0]]}, 10);
  assert.equal(lone.mostly, "bots");
  assert.match(lone.outline, /^M0\.0,-10\.0/, "a tree of one theme still shows as a line");
});

test("the page draws exactly the themes that are counted", () => {
  const {themes} = require("../config/article-themes.json");
  const {projects, databases} = require("../config/wikimedia-projects.json");
  const lists = {topics: themes.map(({id}) => id)};
  for (const [kind, file, project] of [["languages", "wiktionary-languages", "wiktionary"], ["sections", "wikisource-sections", "wikisource"]]) {
    const {directions, editions} = require(`../config/${file}.json`);
    lists[kind] = directions;
    assert.deepEqual(Object.keys(editions).sort(), [...databases[project]].sort(), "every edition is listed");
    for (const [wiki, parts] of Object.entries(editions)) {
      assert.ok(Object.keys(parts).every(part => directions.includes(part)), wiki);
      const names = Object.values(parts).flat();
      assert.equal(new Set(names).size, names.length, `${wiki} places a name twice`);
    }
  }
  for (const [kind, ids] of Object.entries(lists)) {
    const drawn = directionsOf({themes: kind});
    assert.deepEqual(drawn.map(({id}) => id).sort(), [...ids].sort());
    assert.equal(drawn.at(-1).id, "other");
    assert.equal(ids.at(-1), "other", "edits without a direction are counted in the last one");
    assert.ok(treeWords({themes: kind}).ringsText);
  }
  assert.deepEqual(projects.filter(({themes}) => !themes).map(({id}) => id), ["wikibooks"]);
});

test("the guide lists the topics that are really counted", () => {
  const {themes} = require("../config/article-themes.json");
  const fits = (name, topic) => name.endsWith(".") ? topic.startsWith(name) : topic === name;
  assert.deepEqual(Object.keys(THEME_TOPICS).sort(), themes.map(({id}) => id).sort());
  for (const {id, topics} of themes) {
    for (const topic of THEME_TOPICS[id].topics) {
      const owners = themes.filter(theme => theme.topics.some(name => fits(name, topic))).map(theme => theme.id);
      assert.deepEqual(owners, [id], topic);
    }
    for (const name of topics) assert.ok(THEME_TOPICS[id].topics.some(topic => fits(name, topic)), `${name} is not explained`);
  }
  // Wikimedia has 64 topics; the 22 world regions are described together.
  assert.equal(Object.values(THEME_TOPICS).flatMap(({topics}) => topics).length, 64 - 22);
  assert.deepEqual(["Culture.Media.Video_games", "STEM.STEM*"].map(topicName), ["Video games", "STEM in general"]);
});

test("an edition is pulled towards the themes it edits more than others do", () => {
  const edition = row => ({themes: {people: [row], bots: [Array(8).fill(0)]}});
  const editions = {aawiki: edition([600, 0, 0, 0, 200, 0, 0, 0]), bbwiki: edition([200, 0, 0, 0, 600, 0, 0, 0]),
    ccwiki: edition([5, 0, 0, 0, 0, 0, 0, 0]), ddwiki: {}};
  const [first, second, ...rest] = themePulls(editions, "people", 2001);
  assert.deepEqual([first.wiki, second.wiki, rest], ["aawiki", "bbwiki", []]);
  assert.deepEqual([first.pull[0], first.pull[4], first.pull[1]], [1.5, 0.5, 1]);
  assert.ok(balancePoint(first.pull)[1] < 0 && balancePoint(second.pull)[1] > 0);
  assert.ok(Math.hypot(...balancePoint(Array(8).fill(1))) < 1e-9, "an average edition stays in the middle");
  assert.ok(Math.hypot(...balancePoint([9, 0, 0, 0, 0, 0, 0, 0])) < 1);
  assert.deepEqual(themePulls(editions, "bots", 2001), []);
  const [a, b] = separate([[0, 0], [0, 0]], 10);
  assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) > 9.9);
});

test("seeds fill the flower from its heart", () => {
  const positions = seedPositions(100);
  const distances = Array.from({length: 100}, (_, i) => Math.hypot(positions[i * 2], positions[i * 2 + 1]));
  assert.ok(distances.every((distance, i) => !i || distance > distances[i - 1]));
  assert.ok(distances[99] < 10);
  assert.deepEqual([3, 5, 60, 874, 9999].map(seating), ["one car", "one car", "a small airliner", "a concert hall", "a football stadium"]);
});

test("only months above their recent average are heard", () => {
  assert.deepEqual(accents([100, 100, 105, 200, 10]).map(v => v > 0), [true, false, false, true, false]);
  assert.ok(accents([100, 100000]).every(v => v <= 1));
});

test("a game asks five different questions, starting at home, and never about the unfinished year", () => {
  const group = size => Object.fromEntries(Array.from({length: 26}, (_, i) => [2001 + i, Array.from({length: 26 - i}, (_, n) => Math.round(size / (n + 1)))]));
  const classes = newcomerClasses({months: 311, editions: {frwiki: {classes: group(1000)}, hawiki: {classes: group(200)}, yowiki: {classes: group(99)}}});
  assert.ok(!classes.some(({wiki}) => wiki === "yowiki"), "fewer than 100 people cannot stand for 100");
  assert.ok(classes.every(({joined, stayed}) => joined + stayed.length - 1 === 2025), "2026 is unfinished");
  for (const random of [() => 0, () => 0.5, () => 0.999]) {
    const rounds = dealRounds(classes, "hawiki", random);
    assert.equal(rounds[0].wiki, "hawiki");
    assert.equal(new Set(rounds.map(({wiki, joined}) => wiki + joined)).size, 5);
    for (const {joined, years, stayed, answer} of rounds) {
      assert.ok(years >= 1 && joined + years <= 2025);
      assert.equal(answer, Math.round(100 * stayed[years] / stayed[0]));
    }
  }
  const recent = classes.filter(({wiki, joined}) => wiki === "hawiki" && joined > 2019);
  assert.equal(new Set(dealRounds(recent, "hawiki", () => 0.999).map(({joined}) => joined)).size, 5, "a young edition can still be played");
});

test("a guess loses five points for each person it is off", () => {
  assert.equal(remaining([200, 50, 20], 1), 25);
  assert.equal(remaining([200, 50, 20], 0.5), 62.5);
  assert.equal(remaining([200, 50, 20], 2), 10);
  assert.deepEqual(scoreGuess(19, 19), {points: 100, verdict: "Spot on!"});
  assert.deepEqual(scoreGuess(29, 19), {points: 50, verdict: "Too hopeful."});
  assert.deepEqual(scoreGuess(0, 60), {points: 0, verdict: "Too gloomy."});
});

test("article links point at the edition's own domain", () => {
  assert.equal(articleUrl("zh_min_nanwiki", "A/B_C?"), "https://zh-min-nan.wikipedia.org/wiki/A%2FB_C%3F");
});
