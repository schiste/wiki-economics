"use strict";
// Puts languages that failed three times back in the queue on a later day, so
// that a passing problem does not wait for a person. See docs/fleet-scheduler.md.
const fs = require("node:fs");
const path = require("node:path");
const {spawnSync} = require("node:child_process");

const REST_SECONDS = 20 * 60 * 60;
const EXTRA_ROUNDS = 3;

function readFolder(directory) {
  const names = fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => name.endsWith(".json")) : [];
  return names.flatMap((name) => {
    try { return [JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"))]; } catch { return []; }
  });
}

/** Parked tasks that rested long enough, had fewer than three extra rounds and are still needed. */
function dueAgain({queueDir, readyDir, now = Date.now() / 1000}) {
  const ready = new Map(readFolder(readyDir).map((entry) => [entry.wiki, entry.newest_valid_ready?.snapshot ?? ""]));
  const retried = readFolder(path.join(queueDir, "retried")).map((entry) => entry.claim?.task?.task_id);
  return readFolder(path.join(queueDir, "quarantine"))
    .filter((entry) => entry.reason === "retry_limit_exhausted" && now - entry.failed_at_unix >= REST_SECONDS)
    .map((entry) => entry.claim.task)
    .filter((task) => task.snapshot > (ready.get(task.wiki) ?? ""))
    .filter((task) => retried.filter((id) => id === task.task_id).length < EXTRA_ROUNDS);
}

if (require.main === module) {
  const [queueDir, readyDir] = process.argv.slice(2);
  for (const {wiki, snapshot, task_id: taskId} of dueAgain({queueDir, readyDir})) {
    const {status} = spawnSync(process.env.WIKI_ECON_BIN,
      ["fleet-retry-quarantine", "--queue-dir", queueDir, "--wiki", wiki, "--task-id", taskId], {stdio: "inherit"});
    console.log(`Second chance for ${wiki}/${snapshot}: ${status === 0 ? "queued" : "not possible"}`);
  }
}

module.exports = {REST_SECONDS, dueAgain};
