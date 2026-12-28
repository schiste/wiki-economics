"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {REST_SECONDS, dueAgain} = require("./second-chance.cjs");

test("a parked language returns after a day, three times at most, while it is still needed", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "second-chance-"));
  context.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const write = (name, value) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true});
    fs.writeFileSync(path.join(root, name), typeof value === "string" ? value : JSON.stringify(value));
  };
  const parked = (wiki, failedAt = 0, reason = "retry_limit_exhausted") =>
    ({reason, failed_at_unix: failedAt, claim: {task: {wiki, snapshot: "2026-12", task_id: `id-${wiki}`}}});
  for (const wiki of ["nlwiki", "donewiki", "tiredwiki"]) write(`quarantine/${wiki}.json`, parked(wiki));
  write("quarantine/freshwiki.json", parked("freshwiki", 10));
  write("quarantine/oddwiki.json", parked("oddwiki", 0, "lease identity is invalid"));
  write("quarantine/broken.json", "{");
  write("ready/nlwiki.json", {wiki: "nlwiki", newest_valid_ready: {snapshot: "2026-11"}});
  write("ready/donewiki.json", {wiki: "donewiki", newest_valid_ready: {snapshot: "2026-12"}});
  for (const round of [1, 2, 3]) write(`retried/tiredwiki-${round}.json`, parked("tiredwiki"));

  const due = dueAgain({queueDir: root, readyDir: path.join(root, "ready"), now: REST_SECONDS});
  assert.deepEqual(due.map(({wiki}) => wiki), ["nlwiki"]);
});
