"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {test} = require("node:test");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-admin-prepare-"));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const wrappers = path.join(root, "deploy/toolforge");
  fs.mkdirSync(wrappers, {recursive: true});

  const script = path.join(wrappers, "run-admin-prepare.sh");
  fs.copyFileSync(path.join(__dirname, path.basename(script)), script);
  fs.chmodSync(script, 0o755);
  const calls = path.join(root, "calls.txt");
  const binary = path.join(root, "wiki-econ");

  fs.writeFileSync(path.join(wrappers, "run-with-lock.sh"), `#!/usr/bin/env bash
set -eu
lock_dir=$1
scope=$2
stale=$3
shift 3
printf 'lock:%s:%s:%s\\n' "$lock_dir" "$scope" "$stale" >> "$CALLS"
"$@"
`, {mode: 0o755});
  fs.writeFileSync(path.join(wrappers, "run-prepare-wiki.sh"), `#!/usr/bin/env bash
set -eu
printf 'prepare:%s:%s:%s\\n' "$WIKI_ECON_DATA_DIR" "\${WIKI_ECON_PREPARE_REBUILD:-0}" "\${WIKI_ECON_PREPARE_LOCK_HELD:-0}" >> "$CALLS"
receipt="$WIKI_ECON_DATA_DIR/retention/afwiki/2026-11.json"
if [ -f "$receipt" ]; then
  printf 'retention:%s\\n' "$(cat "$receipt")" >> "$CALLS"
else
  printf 'retention:missing\\n' >> "$CALLS"
fi
profile="$WIKI_ECON_DATA_DIR/snapshots/afwiki/2026-11/workload-profile.json"
[ ! -f "$profile" ] || printf 'profile:%s\\n' "$(cat "$profile")" >> "$CALLS"
exit "\${PREPARE_EXIT:-0}"
`, {mode: 0o755});
  fs.writeFileSync(binary, `#!/usr/bin/env bash
set -eu
action=
for arg in "$@"; do
  case "$arg" in
    snapshot-generation-status|stage-retained-snapshot-sources|materialize-snapshot-generation) action=$arg ;;
  esac
done
case "$action" in
  snapshot-generation-status) printf '%s\\n' "$GENERATION_STATUS" ;;
  stage-retained-snapshot-sources) printf 'stage\\n' >> "$CALLS" ;;
  materialize-snapshot-generation) printf 'materialize\\n' >> "$CALLS" ;;
  *) echo "unexpected binary action: $action" >&2; exit 99 ;;
esac
`, {mode: 0o755});

  const data = path.join(root, "data");
  const output = path.join(root, "output");
  fs.mkdirSync(data);
  fs.mkdirSync(output);
  const run = (status, args = [], overrides = {}) => spawnSync("bash", [script, "afwiki", "--snapshot", "2026-11", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      WIKI_ECON_BIN: binary,
      WIKI_ECON_DATA_DIR: data,
      WIKI_ECON_OUTPUT_DIR: output,
      WIKI_ECON_RUN_ID: "admin-run-1",
      GENERATION_STATUS: status,
      CALLS: calls,
      ...overrides,
    },
  });
  return {run, root, data, calls};
}

test("selected valid generations use the locked production preparation path", t => {
  const {run, root, calls} = fixture(t);
  const result = run("selected-valid", ["--rebuild"]);
  assert.equal(result.status, 0, result.stderr);
  const lines = fs.readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^lock:/);
  assert.match(lines[1], new RegExp(`^prepare:${root}/data:1:1$`));
  assert.equal(lines[2], "retention:missing");
});

test("successful preparation removes an obsolete staged generation", t => {
  const {run, data} = fixture(t);
  const stage = path.join(data, ".admin-candidate-data/afwiki/2026-11");
  fs.mkdirSync(stage, {recursive: true});
  const result = run("selected-valid");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(stage), false);
});

test("incomplete selected generations stage their retention receipt before preparation", t => {
  const {run, data, calls} = fixture(t);
  const receipt = '{"schema_version":1,"authorized":"test"}';
  const sourceReceipt = path.join(data, "retention/afwiki/2026-11.json");
  fs.mkdirSync(path.dirname(sourceReceipt), {recursive: true});
  fs.writeFileSync(sourceReceipt, receipt);
  const stage = path.join(data, ".admin-candidate-data/afwiki/2026-11");
  const result = run("selected-incomplete");
  assert.equal(result.status, 0, result.stderr);
  const lines = fs.readFileSync(calls, "utf8").trim().split("\n");
  assert.deepEqual(lines.map(line => line.split(":")[0]), ["lock", "stage", "prepare", "retention", "materialize"]);
  assert.ok(lines.some(line => line === `prepare:${stage}:0:1`));
  assert.ok(lines.includes(`retention:${receipt}`));
  assert.equal(fs.readFileSync(sourceReceipt, "utf8"), receipt);
  assert.equal(fs.existsSync(stage), false);
});


test("a rebuild sizes its work with the production profile", t => {
  const {run, data, calls} = fixture(t);
  const profile = "snapshots/afwiki/2026-11/workload-profile.json";
  const source = path.join(data, profile);
  const staged = path.join(data, ".admin-candidate-data/afwiki/2026-11", profile);
  for (const [file, text] of [[source, "large"], [staged, "small"]]) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
  }
  const result = run("selected-incomplete");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.readFileSync(calls, "utf8").includes("profile:large\n"));
  assert.equal(fs.readFileSync(source, "utf8"), "large");

  fs.rmSync(source);
  fs.symlinkSync(path.join(data, "elsewhere.json"), source);
  const refused = run("selected-incomplete");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Refusing to stage a symlinked workload profile/);
});

test("incomplete preparation refuses a conflicting staged retention receipt", t => {
  const {run, data, calls} = fixture(t);
  const sourceReceipt = path.join(data, "retention/afwiki/2026-11.json");
  const stagedReceipt = path.join(data, ".admin-candidate-data/afwiki/2026-11/retention/afwiki/2026-11.json");
  fs.mkdirSync(path.dirname(sourceReceipt), {recursive: true});
  fs.mkdirSync(path.dirname(stagedReceipt), {recursive: true});
  fs.writeFileSync(sourceReceipt, "production-receipt");
  fs.writeFileSync(stagedReceipt, "different-receipt");

  const result = run("selected-incomplete");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to overwrite an inconsistent staged retention receipt/);
  const lines = fs.readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(lines.some(line => line.startsWith("prepare:")), false);
  assert.equal(fs.readFileSync(stagedReceipt, "utf8"), "different-receipt");
});

test("failed staged preparation retains its resumable data root", t => {
  const {run, data, calls} = fixture(t);
  const stage = path.join(data, ".admin-candidate-data/afwiki/2026-11");
  const result = run("selected-incomplete", [], {PREPARE_EXIT: "1"});
  assert.equal(result.status, 1);
  assert.equal(fs.existsSync(stage), true);
  assert.deepEqual(fs.readFileSync(calls, "utf8").trim().split("\n").map(line => line.split(":")[0]), [
    "lock",
    "stage",
    "prepare",
    "retention",
  ]);
});

test("admin preparation requires a valid pinned snapshot", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-admin-prepare-invalid-"));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const script = path.join(__dirname, "run-admin-prepare.sh");
  const result = spawnSync("bash", [script, "afwiki", "--snapshot", "2026-13"], {
    encoding: "utf8",
    env: {
      ...process.env,
      WIKI_ECON_BIN: "/bin/false",
      WIKI_ECON_DATA_DIR: path.join(root, "data"),
      WIKI_ECON_OUTPUT_DIR: path.join(root, "output"),
      WIKI_ECON_RUN_ID: "admin-run-1",
    },
  });
  assert.equal(result.status, 2);
});
