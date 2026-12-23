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
import {THEMES, growthRings, ringOutline, ringPoint, yearlyTotals} from "./src/components/ring-geometry.js";
import {guessCurve, guessError, guessYears, stayCurve} from "./src/components/stay-guess.js";

const require = createRequire(import.meta.url);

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
    writeFileSync(path.join(directory, "browser-data-index.json"), JSON.stringify({entries}));
    const surge = {wiki: "frwiki", week_start: "2001-03-05", page_title: "Lune", edits: 40};
    writeFileSync(path.join(directory, "defaults_edit_variation.json"), JSON.stringify({byWiki: [
      {topVariation: [surge, {...surge, wiki: "xxwiki"}]}, {topVariation: [surge]},
    ]}));
    assert.deepEqual(JSON.parse(experimentsData(directory)), {start: "2001-01", months: 4, editions: {frwiki: {
      people: [0, 7, 0, 4], bots: [0, 9, 0, 0], classes: {2001: [10, 0, 3]}, surges: [[2, "Lune", 40]],
    }}});

    // Columns are matched by name, because the page and the counts order themes differently.
    const themes = THEMES.map(({id}) => id).reverse();
    const month = (id, edits) => themes.map(theme => theme === id ? edits : 0);
    mkdirSync(path.join(directory, "_staging/article-themes"), {recursive: true});
    const report = {schema_version: 1, wiki: "frwiki", start: "2001-01", themes,
      people: [...Array(12).fill(month("sport", 2)), month("other", 3)], bots: Array(13).fill(month("science", 1)),
      surges: {Lune: ["people", "science"]}};
    const save = () => writeFileSync(path.join(directory, "_staging/article-themes/frwiki.json"), JSON.stringify(report));
    save();
    const {themes: drawn, surges} = JSON.parse(experimentsData(directory)).editions.frwiki;
    assert.deepEqual(drawn, {months: 13, people: [[0, 0, 24, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 3]],
      bots: [[0, 0, 0, 0, 0, 0, 12, 0], [0, 0, 0, 0, 0, 0, 1, 0]]});
    assert.deepEqual(surges, [[2, "Lune", 40, 6]]);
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

test("the page draws exactly the themes that are counted", () => {
  const {themes} = require("../config/article-themes.json");
  assert.deepEqual(THEMES.map(({id}) => id).sort(), themes.map(({id}) => id).sort());
});

test("only months above their recent average are heard", () => {
  assert.deepEqual(accents([100, 100, 105, 200, 10]).map(v => v > 0), [true, false, false, true, false]);
  assert.ok(accents([100, 100000]).every(v => v <= 1));
});

test("a guess is compared with the class year by year", () => {
  assert.deepEqual(stayCurve([200, 50, 20]), [100, 25, 10]);
  assert.deepEqual(guessYears(15), [1, 5, 15]);
  assert.deepEqual(guessYears(2), [1, 2]);
  assert.deepEqual(guessYears(1), [1]);
  const guess = guessCurve([[1, 40], [3, 20]]);
  assert.deepEqual(guess, [100, 40, 30, 20]);
  assert.equal(guessError(guess, [100, 30, 30, 0]), 10);
});

test("article links point at the edition's own domain", () => {
  assert.equal(articleUrl("zh_min_nanwiki", "A/B_C?"), "https://zh-min-nan.wikipedia.org/wiki/A%2FB_C%3F");
});
