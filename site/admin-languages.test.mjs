import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";

import {currentWork, languageStatus, listLanguages} from "./src/components/admin-languages.js";
import {explainFailure} from "./src/components/admin-failures.js";
import {adminSummary} from "./src/components/admin-summary.js";
import {adminTasks} from "./src/components/admin-tasks.js";
import {ago, languageList, monthName} from "./src/components/admin-words.js";

const {adminStatusFixture} = createRequire(import.meta.url)("../scripts/admin-status-fixture.cjs");
const passed = {eligible: true, current: true, blockers: []};

function read(status) {
  const work = currentWork(status);
  const languages = listLanguages(status, work);
  const tasks = adminTasks(status, languages, work);
  return {work, languages, tasks, find: wiki => languages.find(language => language.wiki === wiki), task: id => tasks.find(entry => entry.id === id), summary: adminSummary(status, languages, tasks, work)};
}

test("each language gets one plain state and one next step", () => {
  const {find} = read(adminStatusFixture());
  assert.equal(find("dewiki").label, "Ready for your approval");
  assert.deepEqual(find("dewiki").next, [{action: "promote-qualification", label: "Review and approve", options: {wiki: "dewiki"}}]);
  assert.equal(find("jawiki").label, "New data ready");
  assert.equal(find("frwiki").label, "Update failed");
  assert.match(find("frwiki").detail, /Readers still see August 2026/);
  assert.equal(find("eswiki").label, "Up to date");
  assert.deepEqual(find("eswiki").next, []);
});

test("a language whose themes fell behind says so", () => {
  const status = adminStatusFixture();
  const truth = status.operationalTruth.wikis.eswiki;
  truth.themes = truth.snapshots.published;
  assert.equal(read(status).find("eswiki").label, "Up to date");
  truth.themes = "2026-01";
  assert.equal(read(status).find("eswiki").label, "Themes behind");
  assert.match(read(status).find("eswiki").detail, /still show January 2026/);
  truth.themes = null;
  assert.match(read(status).find("eswiki").detail, /are missing/);
  truth.themes = truth.snapshots.published;
  truth.registrations = truth.snapshots.published;
  assert.equal(read(status).find("eswiki").label, "Up to date");
  truth.registrations = "2026-01";
  assert.equal(read(status).find("eswiki").label, "New accounts behind");
  assert.match(read(status).find("eswiki").detail, /new-account figures still show January 2026/);
});

test("languages that failed for one reason make one task", () => {
  const {tasks, summary} = read(adminStatusFixture());
  const blocked = tasks.filter(({id}) => id.startsWith("blocked:"));
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].wikis.length, 5);
  assert.deepEqual(blocked[0].next, [], "a shared cause is not fixed by retrying each language");
  assert.equal(tasks.length, 3);
  assert.equal(summary.headline, "The public site is fine. 3 things need you.");
});

test("files that fail their check are not presented as unusual numbers", () => {
  const status = adminStatusFixture();
  const flag = (wiki, code) => status.operationalTruth.wikis[wiki].quality.anomalies.push({code, metric: "gdp", message: "Edits fell 40%."});
  flag("eswiki", "published_metric_receipt_invalid");
  flag("itwiki", "unexpected_rows_change");
  flag("itwiki", "artifact_scrub_stale");
  const {task} = read(status);
  assert.deepEqual(task("files").wikis, ["eswiki"]);
  assert.equal(task("files").tone, "bad");
  assert.deepEqual(task("unusual").wikis, ["itwiki"]);
});

test("publishing is offered only after a current check that passed", () => {
  const next = preflight => read(adminStatusFixture({preflight})).task("publish").next[0];
  assert.equal(next(null).action, "publication-preflight");
  assert.equal(next({...passed, current: false}).action, "publication-preflight");
  assert.equal(next({eligible: false, current: true, blockers: ["A file is missing"]}).action, "publication-preflight");
  assert.equal(next(passed).action, "publish");
  assert.equal(next(passed).confirm.word, "publish");
});

test("an older version is repaired only when no other cause blocks the languages", () => {
  const blockers = ["gdp candidates have incompatible merge schemas or algorithm versions between afwiki and frwiki"];
  const status = adminStatusFixture({preflight: {eligible: false, current: true, blockers}});
  assert.equal(read(status).task("publish").next[0].action, "publication-preflight");
  status.operationalTruth.pipeline.blockerGroups = [];
  assert.equal(read(status).task("publish").next[0].action, "rebuild-compatibility-cohort");
});

test("running work replaces the state and the next step of its language", () => {
  const operation = {requestId: "r1", action: "promote-qualification", wiki: "dewiki", state: "running", progress: {percent: 40, detail: "Checking files"}};
  const {find, work, task} = read(adminStatusFixture({operation}));
  assert.equal(find("dewiki").label, "Being tested");
  assert.deepEqual(find("dewiki").next, []);
  assert.equal(task("language:dewiki"), undefined);
  assert.equal(work[0].percent, 40);
  const stuck = read(adminStatusFixture({operation: {...operation, state: "stalled"}}));
  assert.equal(stuck.work.length, 0, "the fixture lists a stalled job as finished");
  const status = adminStatusFixture({operation});
  status.adminOperations.running[0].state = "stalled";
  assert.equal(read(status).find("dewiki").next[0].action, "recover-admin");
});

test("failures offer only the retries the server allows", () => {
  const status = adminStatusFixture();
  Object.assign(status.operationalTruth.wikis.eswiki, {
    candidate: {state: "failed", errorSummary: "The download was cut off.", remediation: "Download it again.", retryable: true},
    allowedActions: [{id: "quarantine-retry", label: "Retry", taskId: "c".repeat(64)}],
  });
  const {task} = read(status);
  assert.match(task("language:eswiki").text, /The download was cut off\. Download it again\./);
  assert.deepEqual(task("language:eswiki").next, [{action: "quarantine-retry", label: "Try again", options: {wiki: "eswiki", taskId: "c".repeat(64)}}]);
});

test("a critical alert leads, and a quiet day says so", () => {
  const status = adminStatusFixture();
  status.operationalTruth.public = {status: "critical", alerts: [{message: "Data is 40 days old."}], publication: {}};
  const {tasks, summary} = read(status);
  assert.equal(tasks[0].text, "Data is 40 days old.");
  assert.match(summary.headline, /^The public site needs attention/);
  const quiet = adminStatusFixture();
  delete quiet.wikiLifecycle.wikis.dewiki;
  delete quiet.operationalTruth.wikis.dewiki;
  delete quiet.operationalTruth.wikis.jawiki;
  quiet.fleet.work = [];
  quiet.operationalTruth.pipeline.blockerGroups = [];
  assert.equal(read(quiet).summary.headline, "The public site is fine. Nothing needs you.");
});

test("dates and lists read as words", () => {
  assert.equal(monthName("2026-11"), "November 2026");
  assert.equal(monthName(null), null);
  assert.equal(ago("2026-01-01T00:00:00Z", Date.parse("2026-01-03T01:00:00Z")), "2 days ago");
  assert.equal(ago(null), "at an unknown time");
  assert.match(languageList(["frwiki", "dewiki", "eswiki", "itwiki", "ptwiki"]), /^French.*, German.*, Spanish.* and 2 more$/);
});

test("a language that is not registered reads as inactive", () => {
  assert.equal(languageStatus("hewiki", {}).tone, "off");
});

test("every failure the server can name has a plain explanation", () => {
  const source = readFileSync(new URL("./admin-operation-status.cjs", import.meta.url), "utf8");
  const codes = [...source.matchAll(/remediationCode: "([a-z_]+)"/g)].map(([, code]) => code);
  assert.ok(codes.length > 10);
  for (const code of codes) assert.notEqual(explainFailure(code, "from the server"), "from the server", code);
  assert.equal(explainFailure(null, "Disk error.", "Call someone."), "Disk error. Call someone.");
});

test("the same problem in many places stays one task", () => {
  const status = adminStatusFixture();
  status.operationalTruth.public.alerts = Array.from({length: 9}, (_, i) => ({message: `Alert ${i}.`}));
  for (const wiki of ["eswiki", "viwiki"]) status.operationalTruth.wikis[wiki].metrics.published.complete = false;
  const {task} = read(status);
  assert.equal(task("alerts").text, "Alert 0. Alert 1. Alert 2. There are 6 more warnings like these.");
  assert.equal(task("state:Data missing").title, "2 languages: data missing");
  assert.deepEqual(task("state:Data missing").wikis, ["eswiki", "viwiki"]);
});
