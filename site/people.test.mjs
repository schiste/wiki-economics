import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {after, test} from "node:test";
import {publishPeopleData} from "../scripts/publish-people-data.mjs";
import {packPeople} from "./data-build/people-data.js";
import {peopleTogether} from "./data-build/people-files.js";
import {coreSeries, countedOnce} from "./src/components/people-levels.js";
import {startGroups, startShares} from "./src/components/people-starts.js";
import {followedYears, kept, yearLater} from "./src/components/people-later.js";
import {alsoEnglish, exchanges, moves} from "./src/components/people-moves.js";
import {HIDDEN} from "./src/components/people-words.js";

const MONTHS = 24;
const output = mkdtempSync(path.join(tmpdir(), "people-"));
after(() => rmSync(output, {recursive: true, force: true}));
const both = value => ({articles: value, all_pages: value});
const every = (value, length = MONTHS) => Array(length).fill(value);

const nobody = every(every(0, 4), 2);
const changes = [[0, 0, 9, 9, 9, 9], [0, 0, 9, 9, 9, 9], [36, 12, 48, 24, 0, 0], [15, 0, 0, 30, 15, 0], [null, null, 0, 0, 12, 0], [null, 0, 0, 0, 0, null]];
const report = wiki => ({
  schema_version: 1, wiki, snapshot: "2002-12", start: "2001-01",
  levels: {articles: every([10, 5, 2, 1]), all_pages: [every(0, 4), ...every([20, 10, 4, 2], MONTHS - 1)]},
  start_years: {here: both({2001: [[120, 60, null, null], every(0, 4)], 2002: [[60, 30, null, null], [60, 30, null, null]], 2003: nobody})},
  changes: {after_12_months: both({2001: changes, 2002: changes})},
});

test("an edition is packed without loss", () => {
  const packed = packPeople(report("lvwiki"));
  assert.deepEqual(Object.keys(packed.starts.articles), ["2001", "2002"], "years without anyone are left out");
  const core = coreSeries(packed, 1);
  assert.equal(core.length, 23, "the series starts with the first active month");
  assert.deepEqual([core[0].articles, core[0].all, core[0].date.toISOString().slice(0, 7)], [8, 16, "2001-02"]);
  assert.deepEqual(coreSeries({...packed, levels: both([[], [], [], []])}, 1), []);
});

test("hidden people stay a group of their own", () => {
  const rows = startShares(packPeople(report("lvwiki")), "articles", 1);
  assert.deepEqual(startGroups(rows), ["2001–02", HIDDEN]);
  assert.deepEqual(rows.filter(d => d.year === 2002).map(({started, share}) => [started, share]), [["2001–02", 60 / 96], [HIDDEN, 36 / 96]]);
});

test("what is hidden stays visible as a gap one year later", () => {
  const packed = packPeople(report("lvwiki"));
  assert.deepEqual(followedYears(packed, "articles"), [2001], "2002 has no full year after it");
  const later = yearLater(packed, "articles", 2001);
  assert.deepEqual(later.filter(d => d.from === "1 to 4").map(({place, people}) => [place, people]), [["Stopped", 36], ["Paused", 12], ["1 to 4 edits", 48], ["5 to 24 edits", 24]]);
  assert.deepEqual(later.filter(d => d.from === "25 to 99").map(({place, share}) => [place, share]), [["25 to 99 edits", .5], [HIDDEN, .5]]);
  assert.deepEqual(later.filter(d => d.from === "100 or more").map(d => d.place), [HIDDEN]);
  assert.deepEqual(kept(packed, "articles", 1), [{year: 2001, still: .75}]);
  assert.deepEqual(kept(packed, "articles", 3), [], "nobody can tell");
});

test("every edition gets its file, and a project its shared numbers", () => {
  const dist = path.join(output, "dist");
  assert.equal(publishPeopleData(output, dist), 0, "nothing is counted yet");
  assert.equal(peopleTogether(output, "wikipedia"), "null");
  mkdirSync(path.join(output, "_people"));
  const save = (name, content) => writeFileSync(path.join(output, "_people", name + ".json"), JSON.stringify(content));
  const once = {wiki: both({5: every([100, 60, 30])}), wiktionary: both({5: every([9, null, null])})};
  save("all", {
    schema_version: 1, snapshot: "2002-12", start: "2001-01", people_once: once,
    movement: {wiki: {5: {2001: {lvwiki: [200, [100, null, null, 30, 40]]}, 2002: {lvwiki: [90, [90, 0, 0, 0, 0]]}}}, wiktionary: {5: {}}},
    pairs: {5: [[2001, "lvwiki", "ruwiki", 40], [2001, "ruwiki", "lvwiki", 25], [2001, "enwiki", "ruwiki", 90], [2002, "lvwiki", "ruwiki", 99], [2001, "lvwiktionary", "ruwiktionary", 26]]},
    beside_english: {2001: {lvwiki: [200, 50, 900, 80], lvwiktionary: [30, 0, 40, 0]}, 2002: {}},
  });
  save("lvwiki", report("lvwiki"));
  save("lvwiktionary", report("lvwiktionary"));
  assert.equal(publishPeopleData(output, dist), 2);
  assert.equal(JSON.parse(readFileSync(path.join(dist, "people-data/lvwiki.json"), "utf8")).wiki, "lvwiki");

  const together = JSON.parse(peopleTogether(output, "wikipedia"));
  assert.deepEqual(countedOnce(together, "articles", 5).at(-1), {date: new Date("2002-12-01"), sum: 100, people: 60, several: 30});
  assert.deepEqual(moves(together, "lvwiki").map(({move, people}) => [move, people]), [["Stayed", 100], ["Hardly active", 30], ["Stopped", 40], [HIDDEN, 30]]);
  assert.deepEqual(exchanges(together, "lvwiki", 2001), [{wiki: "ruwiki", years: 1, arrived: 25, left: 40}]);
  assert.deepEqual(exchanges({...together, pairs: together.pairs.filter(([, from]) => from === "lvwiki")}, "lvwiki", 2001), [], "one direction is not known");
  assert.deepEqual(alsoEnglish(together, "lvwiki"), [{year: 2001, people: 200, also: 50, share: .25}]);
  const other = JSON.parse(peopleTogether(output, "wiktionary"));
  assert.deepEqual([other.pairs.length, Object.keys(other.beside[2001]), countedOnce(other, "articles", 5)[0].people], [1, ["lvwiktionary"], null]);

  save("lvwiki", {...report("lvwiki"), wiki: "etwiki"});
  assert.throws(() => publishPeopleData(output, dist), /Invalid people report/);
});
