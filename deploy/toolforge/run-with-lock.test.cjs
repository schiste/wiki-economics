"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {test} = require("node:test");

test("a finished command ends at once for a caller that reads its output", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-lock-"));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const lock = path.join(root, "work.lock");
  const started = Date.now();
  // spawnSync returns when every process that holds the output has gone, the heartbeat's sleep included.
  const result = spawnSync(
    path.join(__dirname, "run-with-lock.sh"),
    [lock, "test", "120", "bash", "-c", "sleep 0.5; echo done; exit 3"],
    {encoding: "utf8", env: {...process.env, WIKI_ECON_LOCK_HEARTBEAT_SECS: "20"}, timeout: 60_000},
  );
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /done/);
  assert.ok(Date.now() - started < 15_000, "the caller waited for the heartbeat");
  assert.equal(fs.existsSync(lock), false);
});
