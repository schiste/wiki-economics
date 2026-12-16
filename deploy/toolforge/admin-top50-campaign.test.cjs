"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const dispatcherPath = require.resolve("./admin-dispatcher.cjs");
const ranking = require("../../site/src/top-wikipedias.json");

function campaignFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-top50-worker-"));
  const outputDir = path.join(root, "output");
  const qualificationRoot = path.join(root, "capacity", "qualifications");
  const lifecyclePath = path.join(root, "wiki-lifecycle.json");
  const dirs = {
    queued: path.join(outputDir, "_admin", "operations", "queued"),
    running: path.join(outputDir, "_admin", "operations", "running"),
    history: path.join(outputDir, "_admin", "operations", "history"),
    logs: path.join(outputDir, "_admin", "operations", "logs"),
    dispatched: path.join(outputDir, "_admin", "operations", "dispatched"),
  };
  for (const directory of [
    dirs.queued, dirs.running, dirs.history, dirs.logs,
    path.join(dirs.dispatched, "small"), path.join(dirs.dispatched, "medium_large"),
    path.join(qualificationRoot, "cebwiki", "qualify-ceb", "output", "_qualifications", "cebwiki", "2026-11", "qualify-ceb"),
  ]) fs.mkdirSync(directory, {recursive: true});

  const wikis = Object.fromEntries(ranking.editions.map((edition) => {
    const wiki = `${edition.code.replaceAll("-", "_")}wiki`;
    return [wiki, {
      publication: wiki === "enwiki" ? "published" : "hidden",
      refresh: wiki === "enwiki" ? "scheduled" : "qualification",
      provenance: "test-fixture",
      ...(wiki === "enwiki" ? {freshness_sla_days: 10} : {}),
    }];
  }));
  fs.writeFileSync(lifecyclePath, JSON.stringify({
    schema_version: 1,
    publication_contract: {datasets: {}},
    wikis,
  }));
  fs.writeFileSync(path.join(qualificationRoot, "cebwiki", "qualify-ceb", "output", "_qualifications", "cebwiki", "2026-11", "qualify-ceb", "qualification.json"), JSON.stringify({
    schema_version: 2,
    publication_eligible: false,
    wiki: "cebwiki",
    snapshot: "2026-11",
    run_id: "qualify-ceb",
    artifacts: [{path: "cebwiki/gdp.parquet", bytes: 42, rows: 1}],
  }));

  const runningPath = path.join(dirs.running, "current.json");
  fs.writeFileSync(runningPath, JSON.stringify({state: "running"}));
  return {root, outputDir, qualificationRoot, lifecyclePath, dirs, runningPath};
}

function loadDispatcher(fixture) {
  const env = {
    WIKI_ECON_DATA_DIR: path.join(fixture.root, "data"),
    WIKI_ECON_OUTPUT_DIR: fixture.outputDir,
    WIKI_ECON_QUALIFICATION_ROOT: fixture.qualificationRoot,
    WIKI_ECON_WIKI_LIFECYCLE_FILE: fixture.lifecyclePath,
    WIKI_ECON_ADMIN_OPERATION_DIR: path.join(fixture.outputDir, "_admin", "operations"),
  };
  const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  delete require.cache[dispatcherPath];
  const dispatcher = require("./admin-dispatcher.cjs");
  for (const [key, value] of previous) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  return dispatcher;
}

test("successful top-50 qualification queues only the next ranked candidate", (t) => {
  const fixture = campaignFixture();
  t.after(() => fs.rmSync(fixture.root, {recursive: true, force: true}));
  const dispatcher = loadDispatcher(fixture);
  const next = dispatcher.queueNextTop50Qualification({
    action: "qualify",
    requestedBy: "Alice",
    top50Campaign: true,
  }, fixture.dirs, fixture.runningPath);

  assert.equal(next.wiki, "dewiki");
  assert.equal(next.action, "qualify");
  assert.equal(next.top50Campaign, true);
  assert.equal(next.version, null);
  assert.deepEqual(fs.readdirSync(fixture.dirs.queued), [`${next.requestId}.json`]);
  const command = dispatcher.commandFor(next);
  assert.equal(command.program, "bash");
  assert.deepEqual(command.args, [path.resolve(__dirname, "run-qualify-wiki.sh"), "dewiki"]);
});

test("top-50 qualification does not advance while another admin request is queued", (t) => {
  const fixture = campaignFixture();
  t.after(() => fs.rmSync(fixture.root, {recursive: true, force: true}));
  fs.writeFileSync(path.join(fixture.dirs.queued, "operator-request.json"), JSON.stringify({state: "queued"}));
  const dispatcher = loadDispatcher(fixture);
  assert.equal(dispatcher.queueNextTop50Qualification({
    action: "qualify",
    top50Campaign: true,
  }, fixture.dirs, fixture.runningPath), null);
  assert.deepEqual(fs.readdirSync(fixture.dirs.queued), ["operator-request.json"]);
});
