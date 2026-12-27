"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {test} = require("node:test");

const script = path.join(__dirname, "run-fleet-chain.sh");

/** Run the chain with a worker that has `languages` to handle. */
function chain(context, {languages = 0, memory = "100", exitCode = 0, seconds = "3000"} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-fleet-chain-"));
  context.after(() => fs.rmSync(root, {recursive: true, force: true}));
  if (memory !== null) fs.writeFileSync(path.join(root, "memory.current"), `${memory}\n`);
  fs.writeFileSync(path.join(root, "memory.max"), "1000\n");
  const calls = path.join(root, "calls");
  const worker = path.join(root, "worker");
  fs.writeFileSync(calls, "");
  fs.writeFileSync(worker, `#!/bin/sh
echo "$@" >> "${calls}"
[ "$(wc -l < "${calls}")" -le ${languages} ] || exit 0
echo handled >> "$WIKI_ECON_WORKER_HANDLED_FILE"
exit ${exitCode}
`, {mode: 0o755});
  const result = spawnSync("bash", [script, "small", "small-a"], {encoding: "utf8", env: {
    ...process.env, WIKI_ECON_FLEET_WORKER: worker, WIKI_ECON_CGROUP_DIR: root, WIKI_ECON_FLEET_CHAIN_SECS: seconds,
  }});
  return {status: result.status, calls: fs.readFileSync(calls, "utf8").trim().split("\n")};
}

test("takes the next language at once and stops when none is left", (context) => {
  const {status, calls} = chain(context, {languages: 3});
  assert.equal(status, 0);
  assert.deepEqual(calls, Array(4).fill("small small-a --once"));
});

test("an idle start looks once", (context) => {
  assert.equal(chain(context).calls.length, 1);
});

test("stops after one language when memory is in use or unknown", (context) => {
  assert.equal(chain(context, {languages: 3, memory: "200"}).calls.length, 1);
  assert.equal(chain(context, {languages: 3, memory: null}).calls.length, 1);
});

test("stops when its time is over", (context) => {
  assert.equal(chain(context, {languages: 3, seconds: "0"}).calls.length, 1);
});

test("a failed language ends the chain with its exit code", (context) => {
  const {status, calls} = chain(context, {languages: 3, exitCode: 7});
  assert.equal(status, 7);
  assert.equal(calls.length, 1);
});
