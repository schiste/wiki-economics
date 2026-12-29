"use strict";

const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const COMMAND = path.join(__dirname, "admin-request.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "admin-request-"));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const output = path.join(root, "output");
  const lifecycle = path.join(root, "wiki-lifecycle.json");
  const qualifications = path.join(root, "qualifications");
  const run = path.join(qualifications, "etwiki/run-1/output/_qualifications/etwiki/2026-11/run-1");
  for (const folder of [output, path.join(root, "data"), path.join(root, "dist"), run]) fs.mkdirSync(folder, {recursive: true});
  fs.writeFileSync(lifecycle, JSON.stringify({
    schema_version: 1,
    publication_contract: {datasets: {
      page_weekly_edits: {wikis: ["frwiki"], minimum_rows_per_wiki: 30_000_000},
    }},
    wikis: {
      etwiki: {refresh: "qualification", publication: "hidden", provenance: "test", fleet_resource_class: "medium_large"},
      frwiki: {
        refresh: "scheduled", publication: "published", provenance: "test",
        fleet_resource_class: "medium_large", freshness_sla_days: 14,
      },
    },
  }));
  fs.writeFileSync(path.join(run, "qualification.json"), JSON.stringify({
    schema_version: 2, publication_eligible: false, wiki: "etwiki", snapshot: "2026-11", run_id: "run-1",
    qualified_at_unix: 1_798_096_384, artifacts: [{path: "etwiki/gdp.parquet"}],
  }));
  const env = {
    ...process.env,
    WIKI_ECON_DATA_DIR: path.join(root, "data"),
    WIKI_ECON_OUTPUT_DIR: output,
    WIKI_ECON_SITE_DIST_DIR: path.join(root, "dist"),
    WIKI_ECON_WIKI_LIFECYCLE_FILE: lifecycle,
    WIKI_ECON_QUALIFICATION_ROOT: qualifications,
    WIKI_ECON_ADMIN_OPERATION_DIR: path.join(output, "operations"),
    WIKI_ECON_ADMIN_LOCAL_OPERATOR: "ssh-alice",
    WIKI_ECON_ADMIN_REQUEST_POLL_MS: "20",
    // As in the web server's container, where the login is on.
    WIKI_ECON_ENV: "production",
    WIKI_ECON_ADMIN_AUTH_MODE: "mediawiki",
  };
  return {env, operations: env.WIKI_ECON_ADMIN_OPERATION_DIR};
}

function run(env, ...words) {
  const child = spawn(process.execPath, [COMMAND, ...words], {env});
  let text = "";
  child.stdout.on("data", (chunk) => { text += chunk; });
  child.stderr.on("data", (chunk) => { text += chunk; });
  return new Promise((resolve) => child.on("close", (code) => resolve({code, text})));
}

function queued(operations) {
  const folder = path.join(operations, "queued");
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).filter((name) => /^[^.].*\.json$/.test(name))
    .map((name) => JSON.parse(fs.readFileSync(path.join(folder, name), "utf8")));
}

test("promote queues the exact tested run in the name of the SSH user", async (t) => {
  const {env, operations} = fixture(t);
  const {code, text} = await run(env, "promote", "etwiki", "run=run-1", "page_weekly_edits=4000000");
  assert.equal(code, 0, text);
  const [request] = queued(operations);
  assert.equal(request.action, "promote-qualification");
  assert.equal(request.qualificationRunId, "run-1");
  assert.equal(request.requestedBy, "ssh-alice");
  assert.equal(request.lifecycleMutation.refresh, "scheduled");
  assert.deepEqual(request.lifecycleMutation.minimumRowsByDataset, {page_weekly_edits: 4_000_000});
  assert.match((await run(env, "status")).text, new RegExp(`queued ${request.requestId}`));
});

test("onboard registers several languages in one call with the given size", async (t) => {
  const {env, operations} = fixture(t);
  const {code, text} = await run(env, "onboard", "kkwiki", "frwikiquote", "size=small");
  assert.equal(code, 0, text);
  assert.deepEqual(queued(operations).map(({action, wiki}) => `${action} ${wiki}`).sort(), ["qualify frwikiquote", "qualify kkwiki"]);
  const {wikis} = JSON.parse(fs.readFileSync(env.WIKI_ECON_WIKI_LIFECYCLE_FILE, "utf8"));
  for (const wiki of ["kkwiki", "frwikiquote"]) assert.equal(wikis[wiki].fleet_resource_class, "small");
  assert.equal((await run(env, "onboard", "hewiki")).code, 0);
  assert.equal(queued(operations).length, 3);
});

test("rebuild queues one full rebuild for each live language", async (t) => {
  const {env, operations} = fixture(t);
  const {code, text} = await run(env, "rebuild", "frwiki", "month=2026-11");
  assert.equal(code, 0, text);
  const [{action, wiki, version, requestedBy}] = queued(operations);
  assert.deepEqual({action, wiki, version, requestedBy}, {action: "rebuild-candidate", wiki: "frwiki", version: "2026-11", requestedBy: "ssh-alice"});
});

test("a failure that blocks a repeat is tested again only when its cause is said to be fixed", async (t) => {
  const {env, operations} = fixture(t);
  const failed = {
    schemaVersion: 1, requestId: "admin-20261228T000000Z-etwiki-qualify-00000000", action: "qualify", wiki: "etwiki",
    version: null, state: "failed", exitCode: 1, error: "Out of memory",
    requestedAt: "2026-12-28T00:00:00.000Z", finishedAt: "2026-12-28T00:01:00.000Z",
  };
  fs.mkdirSync(path.join(operations, "history"), {recursive: true});
  fs.writeFileSync(path.join(operations, "history", `1-${failed.requestId}.json`), JSON.stringify(failed));
  assert.match((await run(env, "test", "etwiki")).text, /will not repeat unchanged work/);
  assert.match((await run(env, "test", "etwiki", "cause=unknown")).text, /Usage/);
  assert.deepEqual(queued(operations), []);
  const {code, text} = await run(env, "test", "etwiki", "cause=fixed");
  assert.equal(code, 0, text);
  const [request] = queued(operations);
  assert.equal(request.blockedRetryAcknowledged, true);
  assert.equal(request.supersedesFailedRequestId, failed.requestId);
});

test("requests that the admin page would refuse are refused", async (t) => {
  const {env, operations} = fixture(t);
  for (const [words, reason] of [
    [["promote", "etwiki", "run=other"], /no finished test run/],
    [["promote", "etwiki", "run=run-1", "missing=5"], /Unknown publication dataset/],
    [["test", "frwiki"], /must be registered as hidden/],
    [["prepare", "etwiki", "2026-11"], /must be registered as a manual or scheduled/],
    [["prepare", "frwiki"], /Usage/],
    [["rebuild", "frwiki"], /Usage/],
    [["rebuild", "etwiki", "month=2026-11"], /managed published wiki/],
    [["retry", "frwiki"], /Usage/],
    [["unknown", "etwiki"], /Usage/],
    [["onboard", "kkwiki", "size=huge"], /Resource class must be/],
    [["onboard", "xxwiktionary"], /./],
    [["onboard", "size=small"], /Usage/],
    [[], /Usage/],
  ]) {
    const {code, text} = await run(env, ...words);
    assert.equal(code, 1, words.join(" "));
    assert.match(text, reason);
  }
  assert.deepEqual(queued(operations), []);
  assert.match((await run(env, "status")).text, /Nothing is waiting/);
});

test("wait reports how the request ended", async (t) => {
  for (const [state, expected] of [["succeeded", 0], ["failed", 1]]) {
    const {env, operations} = fixture(t);
    const finished = run(env, "test", "etwiki", "wait");
    let request;
    while (!(request = queued(operations)[0])) await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(
      path.join(operations, "history", `1-${request.requestId}.json`),
      JSON.stringify({...request, state, error: state === "failed" ? "no space" : null}),
    );
    const {code, text} = await finished;
    assert.equal(code, expected, text);
    assert.match(text, state === "failed" ? /failed .* no space/ : /succeeded/);
  }
});
