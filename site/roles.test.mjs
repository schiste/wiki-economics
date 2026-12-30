import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {after, test} from "node:test";
import {roleData} from "./data-build/role-data.js";
import {packMonths, unpackMonths} from "./src/components/month-series.js";
import {editionChanges, editionsByYear} from "./src/components/role-editions.js";
import {monthWords, openRoles, roleSeries} from "./src/components/role-history.js";
import {keyStates, roleStates} from "./src/components/role-states.js";
import {roleStory, rolesInPeriod, yearsBetween} from "./src/components/role-periods.js";
import {duration, keptCurves, roleList} from "./src/components/role-summaries.js";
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

  const all = yearsBetween("2002", "2001", data.months);
  assert.deepEqual([all.from, all.to, all.start, all.end, all.has(2002), all.has(2003)], [2001, 2002, 0, 14, true, false], "years in either order");
  const later = yearsBetween(2002, 2002, data.months);
  assert.deepEqual([later.start, later.end], [12, 14]);
  assert.deepEqual(rolesInPeriod(data, "lvwiki", later)[0], {role: "sysop", people: [4, 4], most: 4, change: 0, gained: 1, lost: 1});
  assert.deepEqual(rolesInPeriod(data, "lvwiki", all).map(({role, change}) => [role, change]), [["sysop", 4], ["zebra", 2]]);
  assert.deepEqual(roleStates(data, "lvwiki", "sysop", series).slice(-3).map(({state, people, share}) => [state, people, share]), [["Used the tools", 1, .25], ["Edited", 2, .5], ["Did not edit", 1, .25]]);
  assert.deepEqual(roleStates(data, "lvwiki", "zebra", roleSeries(data, "lvwiki", "zebra")).slice(-2).map(({state, people}) => [state, people]), [["Edited", 1], ["Did not edit", 1]]);
  assert.deepEqual(roleMoves(data, "lvwiki", "checkuser", "year"), [], "a role this edition never had");

  const editions = editionsByYear(data, "sysop", all);
  assert.deepEqual(editions, [{wiki: "lvwiki", year: 2001, people: 3, active_editors: 20, active_per_person: 20 / 3}, {wiki: "lvwiki", year: 2002, people: 4, active_editors: 20, active_per_person: 5}]);
  assert.deepEqual(editionChanges(editions), [{wiki: "lvwiki", since: 2001, people_then: 3, people_now: 4, active_editors: 20, editors_each_then: 20 / 3, editors_each_now: 5}]);
  assert.deepEqual(editionChanges(editionsByYear(data, "sysop", all, 50)), [], "too small to compare");
  assert.deepEqual(editionChanges(editionsByYear(data, "checkuser", all)), []);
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

test("the story of a role names its peak and who still edits", () => {
  const month = (period, people, edited) => ({period, people, edited});
  assert.equal(monthWords("2005-03"), "March 2005");
  assert.equal(roleStory([month("2005-03", 10, 9), month("2011-05", 1500, 900), month("2026-11", 750, 600)]),
    "750 in November 2026, 50% fewer than the 1,500 of May 2011. 80% of them edited that month; in May 2011 it was 60%.");
  assert.equal(roleStory([month("2005-03", 1, 1), month("2005-04", 2, 1)]), "2 in April 2005, as many as ever in this period. 50% of them edited that month; in March 2005 it was 100%.");
  assert.match(roleStory([month("2005-03", 2, 1), month("2005-04", 4, 2)]), / 50% of them edited that month, as in March 2005\.$/);
  assert.equal(roleStory([month("2005-03", 2, 1)]), "2 in March 2005, as many as ever in this period. 50% of them edited that month.");
  assert.equal(roleStory([month("2005-03", 4, 4), month("2005-04", 0, 0)]), "0 in April 2005, 100% fewer than the 4 of March 2005.");
});
