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

    entries[0].sha256 = "0".repeat(64);
    writeFileSync(path.join(directory, "browser-data-index.json"), JSON.stringify({entries}));
    assert.throws(() => experimentsData(directory), /Browser index mismatch/);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test("each growth ring starts where the previous year ended", () => {
  const people = Array(14).fill(1);
  const bots = Array(14).fill(0);
  bots[0] = 2;
  const rings = growthRings({people, bots});
  assert.deepEqual(rings.map(ring => ring.year), [2001, 2002]);
  assert.deepEqual(rings[1].inner, rings[0].outer);
  assert.equal(rings[1].outer[0], 1, "the furthest month fills the drawing");
  assert.equal(rings[0].middle[0], 0.25);
  assert.equal(rings[1].outer[5], rings[1].inner[5], "months without data add nothing");
  assert.deepEqual(yearlyTotals({people, bots}), [
    {year: 2001, people: 12, bots: 2}, {year: 2002, people: 2, bots: 0},
  ]);
  assert.deepEqual(ringPoint(10, 0).map(Math.round), [0, -10]);
  assert.deepEqual(ringPoint(10, 3).map(Math.round), [10, 0]);
  assert.match(ringOutline(Array(12).fill(1), 100), /^M0\.0,-100\.0(C[^C]+){12}Z$/);
  assert.equal(growthRings({people: [0], bots: [0]})[0].outer[0], 0, "an empty edition has no NaN radius");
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
