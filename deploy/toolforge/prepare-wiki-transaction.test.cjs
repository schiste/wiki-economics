"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const test = require("node:test");

function runTransaction(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-prepare-transaction-"));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const toolforge = path.join(root, "deploy/toolforge");
  const runtime = path.join(root, "scripts/lib");
  fs.mkdirSync(toolforge, {recursive: true});
  fs.mkdirSync(runtime, {recursive: true});
  const script = path.join(toolforge, "prepare-wiki-transaction.sh");
  fs.copyFileSync(path.join(__dirname, path.basename(script)), script);
  fs.writeFileSync(path.join(runtime, "wiki_econ.sh"), `
wiki_econ_init_runtime() { :; }
wiki_econ_run_cli() { printf '%s\\n' "$*" >> "$WIKI_ECON_TEST_CALLS"; }
`);
  const helper = path.join(root, "run-record.cjs");
  fs.writeFileSync(helper, "process.exit(0);\n");
  const calls = path.join(root, "calls.log");
  const lifecycle = path.join(root, "lifecycle.json");
  fs.writeFileSync(lifecycle, "{}\n");

  const result = spawnSync("bash", [script, "enwiki"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      WIKI_ECON_RUN_EVENTS_FILE: path.join(root, "events.jsonl"),
      WIKI_ECON_RUN_ID: "transaction-test",
      WIKI_ECON_RUN_SNAPSHOT_FILE: path.join(root, "snapshot"),
      WIKI_ECON_RUN_STATE_FILE: path.join(root, "state"),
      WIKI_ECON_RUN_RECORD_HELPER: helper,
      WIKI_ECON_PREPARE_SNAPSHOT: "2026-11",
      WIKI_ECON_PREPARE_COMMAND: "prepare-wiki",
      WIKI_ECON_SOURCE_WINDOW_SIZE: "1",
      WIKI_ECON_WIKI_LIFECYCLE_FILE: lifecycle,
      WIKI_ECON_TEST_CALLS: calls,
      ...overrides,
    },
  });
  return {result, calls};
}

test("candidate transaction does not rebuild by default", (t) => {
  const {result, calls} = runTransaction(t);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(fs.readFileSync(calls, "utf8"), /^prepare-wiki enwiki --version 2026-11 --source-window-size 1 --lifecycle .+\/lifecycle\.json\n$/);
});

test("isolated candidate rebuild marker reaches prepare-wiki", (t) => {
  const {result, calls} = runTransaction(t, {WIKI_ECON_PREPARE_REBUILD: "1"});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(fs.readFileSync(calls, "utf8"), /^prepare-wiki enwiki --version 2026-11 --rebuild --source-window-size 1 --lifecycle .+\/lifecycle\.json\n$/);
});

test("candidate rebuild rejects invalid markers and qualification commands", (t) => {
  const invalid = runTransaction(t, {WIKI_ECON_PREPARE_REBUILD: "true"});
  assert.equal(invalid.result.status, 2, invalid.result.stderr || invalid.result.stdout);
  assert.match(invalid.result.stderr, /Invalid candidate rebuild marker/);
  assert.equal(fs.existsSync(invalid.calls), false);

  const qualification = runTransaction(t, {
    WIKI_ECON_PREPARE_REBUILD: "1",
    WIKI_ECON_PREPARE_COMMAND: "qualify-wiki",
  });
  assert.equal(qualification.result.status, 2);
  assert.match(qualification.result.stderr, /supported only for prepare-wiki/);
  assert.equal(fs.existsSync(qualification.calls), false);
});
