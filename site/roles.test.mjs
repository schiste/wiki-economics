import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {after, test} from "node:test";
import {roleData} from "./data-build/role-data.js";
import {packMonths, unpackMonths} from "./src/components/month-series.js";
import {keyStates, openRoles, roleSeries} from "./src/components/role-history.js";
import {compareEditions, duration, keptCurves, roleList} from "./src/components/role-summaries.js";
import {arrivals, roleMoves, roleYears} from "./src/components/role-years.js";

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

test("the page gets every month of people, and years of the work", () => {
  assert.equal(roleData(output, "wikipedia"), "null", "nothing is counted yet");
  mkdirSync(path.join(output, "_roles"));
  const on = (...months) => every(0).map((_, month) => Number(months.includes(month)));
  const held = [0, 0, 0, ...Array(11).fill(4)];
  save("lvwiki", report("lvwiki", {sysop: {held, edited: every(3), gained: on(3, 4, 12), lost: on(12)}, zebra: {held: every(2), edited: every(1), gained: on(0), lost: on()}}));
  save("etwiki", report("etwiki", {bot: {held, edited: held, gained: on(3), lost: on()}}));
  save("lvwiktionary", report("lvwiktionary", {sysop: {held, edited: held, gained: on(3), lost: on()}}));
  const careers = {people: every([4, 0]), months_before: [[40, 1, 2, 3], null], kept: [[100, null], null]};
  const admins = Object.fromEntries(["wiki", "wiktionary", "wikisource", "wikiquote", "wikibooks", "all"].map(group => [group, careers]));
  save("all", {schema_version: 1, start: "2001-01", snapshot: "2002-02", admins});

  const data = openRoles(JSON.parse(roleData(output, "wikipedia")));
  assert.equal(openRoles(null), null);
  assert.deepEqual(data.editions.lvwiki.roles.sysop[0], held);
  assert.deepEqual(Object.keys(data.editions), ["lvwiki"], "one project, and only editions that had an admin");
  assert.deepEqual(Object.keys(JSON.parse(roleData(output, "wiktionary")).editions), ["lvwiktionary"]);

  const series = roleSeries(data, "lvwiki");
  assert.equal(series.length, 11);
  assert.deepEqual([series[0], series.at(-1)].map(({period, people}) => [period, people]), [["2001-04", 4], ["2002-02", 4]]);
  assert.deepEqual([series[0].per_100_active, series[0].active_per_person], [20, 5]);
  assert.deepEqual(roleSeries(data, "lvwiki", "checkuser"), []);
  assert.deepEqual(keyStates(data, "lvwiki").at(-1), {period: "2002-02", people: 4, used: 1, edited: 2, silent: 1});
  assert.deepEqual(roleList(data, "lvwiki").map(({role}) => role), ["sysop", "zebra"], "unknown roles come last");

  const moves = step => roleMoves(data, "lvwiki", "sysop", step).map(({start, gained, lost}) => [start.toISOString().slice(0, 7), gained, lost]);
  assert.deepEqual(moves("year"), [["2001-01", 2, 0], ["2002-01", 1, 1]]);
  assert.deepEqual(moves("month").filter(([, ...people]) => people.some(Boolean)), [["2001-04", 1, 0], ["2001-05", 1, 0], ["2002-01", 1, 1]]);

  const [first, second] = roleYears(data, "lvwiki");
  assert.deepEqual([first.year, first.complete, first.gained, first.share_of_edits, first.half_done_by], [2001, true, 2, .1, 1]);
  assert.deepEqual([second.complete, second.lost, second.months_before], [false, 1, 7]);
  assert.deepEqual(compareEditions(data), [{wiki: "lvwiki", admins: 4, active_editors: 20, active_per_admin: 20 / (44 / 12), using_tools: 1 / (44 / 12), half_done_by: 1}]);
  assert.deepEqual(compareEditions(data, 50), []);
  assert.deepEqual(keptCurves(data.project), [{started: 2001, after: 0, percent: 100, began: 40}, {started: 2001, after: 1, percent: null, began: 40}]);

  save("lvwiki", report("lvwiki", {sysop: {held, edited: held, gained: [4, 0], lost: [0, 0]}}));
  assert.throws(() => roleData(output, "wikipedia"), /without every month for lvwiki/);
  save("lvwiki", {...report("lvwiki", {}), wiki: "ltwiki"});
  assert.throws(() => roleData(output, "wikipedia"), /Invalid role report for lvwiki/);
  save("all", {schema_version: 2});
  assert.throws(() => roleData(output, "wikipedia"), /Invalid role report for all/);
});

test("a time is told in words", () => {
  assert.deepEqual([null, 1, 17, 24, 31].map(duration), ["—", "1 month", "17 months", "2 years", "2.6 years"]);
});

test("months are packed without loss", () => {
  for (const values of [[0, 0, 0], [0, ...Array(30).fill(5), 0], [0, 3, 1, 4, 1, 5], [7, 7, 0, 0, 7]]) {
    assert.deepEqual(unpackMonths(packMonths(values), values.length), values);
  }
  assert.deepEqual(packMonths([0, ...Array(30).fill(5), 0]), {at: [1, 31], to: [5, 0]});
  assert.deepEqual(packMonths([0, 3, 1, 4]), [1, 3, 1, 4]);
});

test("the sentence about arrivals fits one, none and many", () => {
  assert.equal(arrivals([{gained: 1, lost: 0}, {gained: 0, lost: 0}]), "In the last 2 full years, one person became an administrator and nobody stopped.");
  assert.equal(arrivals([{gained: 1200, lost: 2}]), "In the last full year, 1,200 people became administrators and 2 people stopped.");
});
