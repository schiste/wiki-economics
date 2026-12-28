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

test("a search for one edition does not read the records of others", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "finished-operations-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const names = ["dewiki", "dewikibooks", "simplewiki"];
  for (const wiki of names) {
    const requestId = `admin-20261228T000000Z-${wiki}-qualify-00000000`;
    fs.writeFileSync(path.join(directory, `1-${requestId}.json`), JSON.stringify({schemaVersion: 1, requestId, wiki}));
  }
  const summarized = [];
  const read = (wiki) => {
    const steps = finishedOperations(directory, (entry) => { summarized.push(entry.wiki); return {}; }, wiki);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value.map((entry) => entry.wiki).sort();
  };
  assert.deepEqual(read("dewiki"), ["dewiki"]);
  assert.deepEqual(read(), names);
  assert.deepEqual(summarized.sort(), names);
});
