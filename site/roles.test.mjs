import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {after, test} from "node:test";
import {roleData} from "./data-build/role-data.js";
import {keyStates, roleSeries, roleYears} from "./src/components/role-history.js";
import {compareEditions, duration, keptCurves, roleList} from "./src/components/role-summaries.js";

const MONTHS = 14;
const output = mkdtempSync(path.join(tmpdir(), "roles-"));
after(() => rmSync(output, {recursive: true, force: true}));
const save = (name, report) => writeFileSync(path.join(output, "_roles", name + ".json"), JSON.stringify(report));
const every = value => Array(MONTHS).fill(value);

function report(wiki, roles) {
  return {schema_version: 1, wiki, snapshot: "2002-02", start: "2001-01", roles,
    admins: {used_tools: every(1), silent: every(1), edits: every(10), hands: [[1, 2, 30], [1, 1, 4]], months_before: [null, 7], months_since_first_edit: [5, 9]},
    everyone: {active: every(20), edits: every(100)}};
}

test("the page gets quarters of people and years of everything else", () => {
  assert.equal(roleData(output, "wikipedia"), "null", "nothing is counted yet");
  mkdirSync(path.join(output, "_roles"));
  const held = [0, 0, 0, ...Array(11).fill(4)];
  save("lvwiki", report("lvwiki", {sysop: {held, edited: every(3), gained: [4, 1], lost: [0, 1]}, zebra: {held: every(2), edited: every(1), gained: [2, 0], lost: [0, 0]}}));
  save("etwiki", report("etwiki", {bot: {held, edited: held, gained: [4, 0], lost: [0, 0]}}));
  save("lvwiktionary", report("lvwiktionary", {sysop: {held, edited: held, gained: [4, 0], lost: [0, 0]}}));
  const careers = {people: every([4, 0]), months_before: [[40, 1, 2, 3], null], kept: [[100, null], null]};
  const admins = Object.fromEntries(["wiki", "wiktionary", "wikisource", "wikiquote", "wikibooks", "all"].map(group => [group, careers]));
  save("all", {schema_version: 1, start: "2001-01", snapshot: "2002-02", admins});

  const data = JSON.parse(roleData(output, "wikipedia"));
  assert.deepEqual(data.ends, [2, 5, 8, 11, 13], "the newest month counts even inside a quarter");
  assert.deepEqual(Object.keys(data.editions), ["lvwiki"], "one project, and only editions that had an admin");
  assert.deepEqual(Object.keys(JSON.parse(roleData(output, "wiktionary")).editions), ["lvwiktionary"]);

  const series = roleSeries(data, "lvwiki");
  assert.deepEqual(series.map(({period, people}) => [period, people]), [["2001-06", 4], ["2001-09", 4], ["2001-12", 4], ["2002-02", 4]]);
  assert.deepEqual([series[0].per_100_active, series[0].active_per_person], [20, 5]);
  assert.deepEqual(roleSeries(data, "lvwiki", "checkuser"), []);
  assert.deepEqual(keyStates(data, "lvwiki").at(-1), {period: "2002-02", people: 4, used: 1, edited: 2, silent: 1});
  assert.deepEqual(roleList(data, "lvwiki").map(({role}) => role), ["sysop", "zebra"], "unknown roles come last");

  const [first, second] = roleYears(data, "lvwiki");
  assert.deepEqual([first.year, first.complete, first.gained, first.share_of_edits, first.half_done_by], [2001, true, 4, .1, 1]);
  assert.deepEqual([second.complete, second.lost, second.months_before], [false, 1, 7]);
  assert.deepEqual(compareEditions(data), [{wiki: "lvwiki", admins: 4, active_editors: 20, active_per_admin: 5, using_tools: .25, half_done_by: 1}]);
  assert.deepEqual(compareEditions(data, 50), []);
  assert.deepEqual(keptCurves(data.project), [{started: 2001, after: 0, percent: 100, began: 40}, {started: 2001, after: 1, percent: null, began: 40}]);

  save("lvwiki", {...report("lvwiki", {}), wiki: "ltwiki"});
  assert.throws(() => roleData(output, "wikipedia"), /Invalid role report for lvwiki/);
  save("all", {schema_version: 2});
  assert.throws(() => roleData(output, "wikipedia"), /Invalid role report for all/);
});

test("a time is told in words", () => {
  assert.deepEqual([null, 1, 17, 24, 31].map(duration), ["—", "1 month", "17 months", "2 years", "2.6 years"]);
});
