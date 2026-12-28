"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {finishedOperations} = require("./finished-operations.cjs");

test("finished records are read once and kept without their copy of the log", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "finished-operations-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const record = {schemaVersion: 1, requestId: "a", state: "failed", logTail: "x".repeat(1000)};
  fs.writeFileSync(path.join(directory, "1-a.json"), JSON.stringify(record));
  let summaries = 0;
  const read = () => {
    const steps = finishedOperations(directory, () => ({errorSummary: `summary ${summaries += 1}`}));
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  };
  assert.deepEqual(read(), [{schemaVersion: 1, requestId: "a", state: "failed", errorSummary: "summary 1"}]);
  assert.equal(read()[0].errorSummary, "summary 1");
});
