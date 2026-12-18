"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {commandFor, terminalOperationSummary} = require("./admin-dispatcher.cjs");

test("isolated candidate rebuilds use the capacity-profiled wrapper", () => {
  const command = commandFor({
    action: "rebuild-candidate",
    wiki: "enwiki",
    version: "2026-11",
    runId: "admin-test",
    workerResourceClass: "isolated",
  });

  assert.equal(command.program, "bash");
  assert.deepEqual(command.args, [
    path.join(__dirname, "run-fleet-isolated-prepare.sh"),
    "enwiki",
    "--snapshot",
    "2026-11",
    "--rebuild",
  ]);
});

test("isolated pinned runs use the capacity-profiled wrapper without forcing a rebuild", () => {
  const command = commandFor({
    action: "run",
    wiki: "enwiki",
    version: "2026-11",
    runId: "admin-test",
  });

  assert.equal(command.program, "bash");
  assert.deepEqual(command.args, [
    path.join(__dirname, "run-fleet-isolated-prepare.sh"),
    "enwiki",
    "--snapshot",
    "2026-11",
  ]);
});

test("isolated runs reject an unpinned snapshot", () => {
  assert.throws(() => commandFor({
    action: "run",
    wiki: "enwiki",
    version: null,
    runId: "admin-test",
  }), /requires an exact snapshot/);
});

test("pinned medium runs use the safe preparation wrapper", () => {
  const command = commandFor({
    action: "run",
    wiki: "frwiki",
    version: "2026-11",
    runId: "admin-test",
  });

  assert.equal(command.program, "bash");
  assert.deepEqual(command.args, [
    path.join(__dirname, "run-admin-prepare.sh"),
    "frwiki",
    "--snapshot",
    "2026-11",
  ]);
});

test("pinned medium candidate rebuilds use the safe wrapper", () => {
  const command = commandFor({
    action: "rebuild-candidate",
    wiki: "frwiki",
    version: "2026-11",
    runId: "admin-test",
    workerResourceClass: "medium",
  });

  assert.equal(command.program, "bash");
  assert.deepEqual(command.args, [
    path.join(__dirname, "run-admin-prepare.sh"),
    "frwiki",
    "--snapshot",
    "2026-11",
    "--rebuild",
  ]);
});

test("isolated admin worker initializes and claims its own queue", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-admin-isolated-"));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const output = path.join(root, "output");
  const operationDir = path.join(output, "_admin", "operations");
  const result = spawnSync(process.execPath, [path.join(__dirname, "admin-dispatcher.cjs"), "--worker", "isolated"], {
    encoding: "utf8",
    env: {
      ...process.env,
      WIKI_ECON_OUTPUT_DIR: output,
      WIKI_ECON_ADMIN_OPERATION_DIR: operationDir,
      WIKI_ECON_WIKI_LIFECYCLE_FILE: path.join(__dirname, "../../config/wiki-lifecycle.json"),
    },
  });

  assert.equal(result.status, 75, result.stderr || result.stdout);
  assert.match(result.stdout, /No dispatched isolated admin operation/);
  assert.ok(fs.statSync(path.join(operationDir, "dispatched", "isolated")).isDirectory());
});

test("successful terminal operations clear stale failure classifications", () => {
  const summary = terminalOperationSummary(
    {
      stage: "patrol_preflight",
      progress: {completedSources: 26, reusedSources: 26},
    },
    [
      "UPSTREAM_WAITING: Wikimedia logging dump 20260901 is incomplete",
      "starting stage stage=qualification_validate wiki=dewiki",
      "wiki qualification is ready wiki=dewiki snapshot=2026-08",
    ].join("\n"),
    0,
  );

  assert.equal(summary.stage, "qualification_validate");
  assert.equal(summary.progress.completedSources, 26);
  assert.equal(summary.rawError, null);
  assert.equal(summary.errorSummary, null);
  assert.equal(summary.retryable, null);
  assert.equal(summary.remediationCode, null);
  assert.equal(summary.remediation, null);
});

test("failed terminal operations retain their current failure classification", () => {
  const summary = terminalOperationSummary(
    {},
    "Error: artifact-backed candidate authentication is allowed only after input retention",
    1,
  );

  assert.equal(
    summary.errorSummary,
    "artifact-backed candidate authentication is allowed only after input retention",
  );
  assert.equal(summary.retryable, true);
});
