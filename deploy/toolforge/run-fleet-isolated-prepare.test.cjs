"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {test} = require("node:test");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-isolated-"));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const wrappers = path.join(root, "deploy/toolforge");
  fs.mkdirSync(wrappers, {recursive: true});
  const script = path.join(wrappers, "run-fleet-isolated-prepare.sh");
  fs.copyFileSync(path.join(__dirname, path.basename(script)), script);
  fs.writeFileSync(path.join(wrappers, "run-prepare-wiki.sh"), `#!/bin/bash
set -eu
echo "$1 $WIKI_ECON_PREPARE_SNAPSHOT $WIKI_ECON_RUN_ID $WIKI_ECON_PERSISTENT_STORAGE_RESERVE_BYTES $WIKI_ECON_MAX_ACTIVE_PARQUET_WRITERS $WIKI_ECON_FETCH_MAX_PARALLELISM $MALLOC_MMAP_THRESHOLD_ \${WIKI_ECON_PREPARE_REBUILD:-0}"
exit "$RESULT"
`, {mode: 0o755});
  fs.writeFileSync(path.join(wrappers, "run-admin-prepare.sh"), `#!/bin/bash
set -eu
printf '%s\n' "$*" > "$ADMIN_ARGS_FILE"
exec "$(dirname "$0")/run-prepare-wiki.sh" "$1"
`, {mode: 0o755});
  const run = (wiki, overrides = {}) => {
    const args = overrides.args || [];
    const envOverrides = {...overrides};
    delete envOverrides.args;
    return spawnSync("bash", [script, wiki, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        WIKI_ECON_CAPACITY_ADMITTED: "1",
        WIKI_ECON_PREPARE_SNAPSHOT: "2026-11",
        WIKI_ECON_RUN_ID: "isolated-run",
        ADMIN_ARGS_FILE: path.join(root, "admin-args.txt"),
        RESULT: "0",
        ...envOverrides,
      },
    });
  };
  run.adminArgsFile = path.join(root, "admin-args.txt");
  return run;
}

test("isolated worker prepares one pinned candidate and forwards deferrals", t => {
  const run = fixture(t);
  const result = run("enwiki");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "enwiki 2026-11 isolated-run 268435456000 8 2 1048576 0");
  assert.equal(fs.readFileSync(run.adminArgsFile, "utf8").trim(), "enwiki --snapshot 2026-11");
  const forced = run("enwiki", {WIKI_ECON_PREPARE_REBUILD: "1"});
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(fs.readFileSync(run.adminArgsFile, "utf8").trim(), "enwiki --snapshot 2026-11 --rebuild");
  assert.equal(run("enwiki", {WIKI_ECON_PREPARE_REBUILD: "true"}).status, 2);
  const rebuilt = run("enwiki", {args: ["--rebuild"]});
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.equal(rebuilt.stdout.trim(), "enwiki 2026-11 isolated-run 268435456000 8 2 1048576 1");
  assert.equal(fs.readFileSync(run.adminArgsFile, "utf8").trim(), "enwiki --snapshot 2026-11 --rebuild");
  assert.equal(run("enwiki", {RESULT: "75"}).status, 75);
  assert.equal(run("enwiki", {RESULT: "1"}).status, 1);
});

test("isolated admin rebuild passes its exact snapshot to the profile wrapper", t => {
  const run = fixture(t);
  const result = run("enwiki", {
    WIKI_ECON_PREPARE_SNAPSHOT: "",
    args: ["--snapshot", "2026-11", "--rebuild"],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "enwiki 2026-11 isolated-run 268435456000 8 2 1048576 1");
});

test("isolated worker rejects wrong wikis, missing snapshots and missing admission", t => {
  const run = fixture(t);
  assert.equal(run("dewiki").status, 2);
  assert.equal(run("enwiki", {args: ["--invalid"]}).status, 2);
  assert.equal(run("enwiki", {WIKI_ECON_PREPARE_SNAPSHOT: ""}).status, 2);
  assert.equal(run("enwiki", {WIKI_ECON_PREPARE_SNAPSHOT: "", args: ["--snapshot", "bad"]}).status, 2);
  const blocked = run("enwiki", {WIKI_ECON_CAPACITY_ADMITTED: "0"});
  assert.equal(blocked.status, 75);
  assert.equal(blocked.stdout, "");
});
