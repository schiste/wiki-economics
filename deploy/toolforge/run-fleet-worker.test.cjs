"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {afterEach, test} = require("node:test");

const script = path.join(__dirname, "run-fleet-worker.sh");
const roots = [];
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop(), {recursive: true, force: true});
});

function fixture({idle = false, prepareExit = 0, failPrepare = false, readySnapshot = null, forcePrepare} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-fleet-worker-"));
  roots.push(root);
  const log = path.join(root, "calls.log");
  const claim = path.join(root, "claim.json");
  const outputDir = path.join(root, "output");
  const task = {wiki: "testwiki", snapshot: "2026-08", task_id: "a".repeat(64)};
  if (forcePrepare !== undefined) task.force_prepare = forcePrepare;
  fs.writeFileSync(claim, JSON.stringify({task}));
  if (readySnapshot) {
    const indexDir = path.join(outputDir, "_ready-index");
    fs.mkdirSync(indexDir, {recursive: true});
    fs.writeFileSync(path.join(indexDir, "testwiki.json"), JSON.stringify({
      schema_version: 2,
      wiki: "testwiki",
      newest_valid_ready: {snapshot: readySnapshot},
    }));
  }
  const binary = path.join(root, "wiki-econ");
  fs.writeFileSync(binary, `#!/bin/sh
set -eu
command=""
receipt=""
resource_class=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    fleet-claim|fleet-heartbeat|fleet-complete|fleet-fail|fleet-defer|fleet-recover) command="$1" ;;
    --receipt) shift; receipt="$1" ;;
    --resource-class) shift; resource_class="$1" ;;
  esac
  shift
done
if [ "$command" = fleet-claim ]; then
  printf '%s %s %s\n' "$command" "$resource_class" "$(basename "$receipt")" >> "${log}"
  ${idle ? "exit 0" : ""}
  cp "${claim}" "$receipt"
else
  printf '%s\n' "$command" >> "${log}"
fi
`, {mode: 0o755});
  const prepare = path.join(root, "prepare");
  fs.writeFileSync(prepare, `#!/bin/sh
set -eu
printf 'prepare %s %s %s stale=%s rebuild=%s\n' "$1" "$WIKI_ECON_PREPARE_SNAPSHOT" "$WIKI_ECON_RUN_ID" "$WIKI_ECON_PREPARE_LOCK_STALE_SECS" "$WIKI_ECON_PREPARE_REBUILD" >> "${log}"
exit ${failPrepare ? 1 : prepareExit}
`, {mode: 0o755});
  const adminDispatcher = path.join(root, "admin-dispatcher");
  fs.writeFileSync(adminDispatcher, `
const fs = require("node:fs");
if (process.env.WIKI_ECON_TEST_ADMIN_RECORD === "1") {
  fs.appendFileSync(process.env.WIKI_ECON_TEST_ADMIN_LOG, "admin " + process.argv[3] + "\\n");
}
process.exitCode = Number(process.env.WIKI_ECON_TEST_ADMIN_EXIT || 75);
`);
  return {root, log, binary, prepare, adminDispatcher, outputDir};
}

function runWorker({
  resourceClass = "small",
  workerInstanceId = "test-pod",
  leaseTimeoutSecs = "137",
  prepareLockStaleSecs = "",
  adminExit = 75,
  recordAdmin = false,
  requests = [],
  waitedMinutes = 0,
  publishExit = 0,
  ...options
} = {}) {
  const state = fixture(options);
  const directory = path.join(state.root, "queue/notifications/publish");
  fs.mkdirSync(directory, {recursive: true});
  for (const name of requests) {
    fs.writeFileSync(path.join(directory, name), "{}");
    const time = new Date(Date.now() - waitedMinutes * 60_000);
    fs.utimesSync(path.join(directory, name), time, time);
  }
  const publisher = path.join(state.root, "publish");
  fs.writeFileSync(publisher, `#!/bin/bash
set -eu
test -z "\${WIKI_ECON_RUN_ID:-}"
echo publish >> "${state.log}"
touch "${directory}/concurrent.json"
exit ${publishExit}
`, {mode: 0o755});
  const result = spawnSync("bash", [script, resourceClass, `${resourceClass}-test`, "--once"], {
    encoding: "utf8",
    env: {
      ...process.env,
      WIKI_ECON_ROOT: state.root,
      WIKI_ECON_DATA_DIR: path.join(state.root, "data"),
      WIKI_ECON_OUTPUT_DIR: state.outputDir,
      WIKI_ECON_BIN: state.binary,
      WIKI_ECON_FLEET_PUBLISH_WRAPPER: publisher,
      WIKI_ECON_FLEET_PREPARE_WRAPPER: state.prepare,
      WIKI_ECON_FLEET_QUEUE_DIR: path.join(state.root, "queue"),
      WIKI_ECON_ADMIN_DISPATCHER: state.adminDispatcher,
      WIKI_ECON_TEST_ADMIN_EXIT: String(adminExit),
      WIKI_ECON_TEST_ADMIN_RECORD: recordAdmin ? "1" : "0",
      WIKI_ECON_TEST_ADMIN_LOG: state.log,
      WIKI_ECON_FLEET_HEARTBEAT_SECS: "1",
      WIKI_ECON_FLEET_LEASE_TIMEOUT_SECS: leaseTimeoutSecs,
      WIKI_ECON_PREPARE_LOCK_STALE_SECS: prepareLockStaleSecs,
      WIKI_ECON_WORKER_INSTANCE_ID: workerInstanceId,
    },
  });
  return {...state, result, remaining: fs.readdirSync(directory).sort(), calls: fs.readFileSync(state.log, "utf8").trim().split("\n")};
}

test("one-shot worker pins the claimed snapshot and completes independently", () => {
  const {result, calls} = runWorker();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(calls[0], /^fleet-claim small claim-test-pod-[0-9]+\.json$/);
  assert.match(calls.filter(call => call !== "fleet-heartbeat")[1], /^prepare testwiki 2026-08 fleet-small-test-testwiki-.* stale=137 rebuild=0$/);
  assert.equal(calls.at(-1), "fleet-complete");
  assert.ok(!calls.includes("fleet-fail"));
});

test("an unflagged task lets a validated ready candidate skip reprocessing", () => {
  const {result, calls} = runWorker({readySnapshot: "2026-08"});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /^fleet-claim small claim-test-pod-[0-9]+\.json$/);
  assert.equal(calls[1], "fleet-complete");
  assert.ok(!calls.some(call => call.startsWith("prepare ")));
});

test("stale core receipt work reprocesses even when a ready candidate matches", () => {
  const {result, calls} = runWorker({readySnapshot: "2026-08", forcePrepare: true});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(calls.filter(call => call !== "fleet-heartbeat")[1], /^prepare testwiki 2026-08 fleet-small-test-testwiki-.* stale=137 rebuild=1$/);
  assert.equal(calls.at(-1), "fleet-complete");
});

test("medium worker translates the queue resource class to Clap's CLI spelling", () => {
  const {result, calls} = runWorker({resourceClass: "medium_large"});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(calls[0], /^fleet-claim medium-large claim-test-pod-[0-9]+\.json$/);
  assert.equal(calls.at(-1), "fleet-complete");
});

test("isolated worker claims monthly work from the isolated queue", () => {
  const {result, calls} = runWorker({resourceClass: "isolated"});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(calls[0], /^fleet-claim isolated claim-test-pod-[0-9]+\.json$/);
  assert.match(calls.filter(call => call !== "fleet-heartbeat")[1], /^prepare testwiki 2026-08 fleet-isolated-test-testwiki-/);
  assert.equal(calls.at(-1), "fleet-complete");
});

test("isolated worker runs an isolated admin request before monthly fleet work", () => {
  const {result, calls} = runWorker({resourceClass: "isolated", adminExit: 0, recordAdmin: true});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(calls, ["admin isolated"]);
});

test("failed preparation is returned to the bounded retry path", () => {
  const {result, calls} = runWorker({failPrepare: true});
  assert.notEqual(result.status, 0);
  assert.ok(calls.includes("fleet-fail"));
  assert.ok(!calls.includes("fleet-complete"));
});

test("upstream readiness waits release the task without consuming a retry", () => {
  const {result, calls} = runWorker({prepareExit: 75});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(calls.includes("fleet-defer"));
  assert.ok(!calls.includes("fleet-fail"));
  assert.ok(!calls.includes("fleet-complete"));
});

test("an explicit preparation-lock timeout overrides the fleet lease timeout", () => {
  const {result, calls} = runWorker({prepareLockStaleSecs: "211"});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(calls[1], / stale=211 rebuild=0$/);
});

test("worker rejects unsupported resource classes before touching the queue", () => {
  const result = spawnSync("bash", [script, "unknown", "unsafe", "--once"], {encoding: "utf8"});
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unsupported fleet resource class/);
});

test("overlapping pods use distinct NFS claim receipts even when the worker ID is shared", () => {
  const first = runWorker({workerInstanceId: "small-a-pod-one"});
  const second = runWorker({workerInstanceId: "small-a-pod-two"});
  assert.equal(first.result.status, 0, first.result.stderr || first.result.stdout);
  assert.equal(second.result.status, 0, second.result.stderr || second.result.stdout);
  assert.match(first.calls[0], /claim-small-a-pod-one-[0-9]+\.json$/);
  assert.match(second.calls[0], /claim-small-a-pod-two-[0-9]+\.json$/);
  assert.notEqual(first.calls[0], second.calls[0]);
});

test("only capable workers publish and acknowledge the captured requests", () => {
  const requests = ["a.json", "b.json"];
  const small = runWorker({requests});
  assert.equal(small.result.status, 0);
  assert.deepEqual(small.remaining, requests);
  const recent = runWorker({resourceClass: "isolated", requests});
  assert.equal(recent.calls.at(-1), "fleet-complete", "a busy worker leaves recent requests");
  const completed = runWorker({resourceClass: "isolated", requests, waitedMinutes: 125});
  assert.equal(completed.result.status, 0, completed.result.stderr);
  assert.deepEqual(completed.calls.slice(-2), ["fleet-complete", "publish"]);
  assert.deepEqual(completed.remaining, ["concurrent.json"]);
});

test("idle medium worker retries failed publication without another ingestion", () => {
  const options = {resourceClass: "medium_large", idle: true, requests: ["ready.json"]};
  const broken = runWorker({...options, publishExit: 1});
  assert.equal(broken.result.status, 1);
  assert.deepEqual(broken.remaining, ["concurrent.json", "ready.json"]);
  const failed = runWorker({...options, publishExit: 75});
  assert.equal(failed.result.status, 0, "a publication already running is not a failure");
  assert.deepEqual(failed.remaining, ["concurrent.json", "ready.json"]);
  const retry = runWorker({...options, requests: failed.remaining});
  assert.equal(retry.result.status, 0, retry.result.stderr);
  assert.equal(retry.calls.at(-1), "publish");
  assert.deepEqual(retry.remaining, []);
  const idle = runWorker({...options, requests: []});
  assert.equal(idle.result.status, 0);
  assert.ok(!idle.calls.includes("publish"));
});
