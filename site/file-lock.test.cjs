"use strict";

const assert = require("node:assert/strict");
const {execFile} = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {promisify} = require("node:util");

const {withFileLock} = require("./file-lock.cjs");

test("changes from several processes are all kept", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const file = path.join(directory, "list.json");
  fs.writeFileSync(file, "[]");
  const program = `
    const fs = require("node:fs"), {withFileLock} = require(${JSON.stringify(path.join(__dirname, "file-lock.cjs"))});
    for (let i = 0; i < 20; i += 1) withFileLock(process.argv[1], () => {
      const list = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      fs.writeFileSync(process.argv[1], JSON.stringify([...list, i]));
    }, {pauseMs: 1});`;
  await Promise.all([1, 2, 3].map(() => promisify(execFile)(process.execPath, ["-e", program, file])));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, 60);
  assert.deepEqual(fs.readdirSync(directory), ["list.json"]);
});

test("a lock in use is respected and an abandoned one is removed", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const file = path.join(directory, "list.json");
  fs.writeFileSync(`${file}.lock`, "someone");
  assert.throws(() => withFileLock(file, () => 1, {waitMs: 20, pauseMs: 5}), /still changing/);
  fs.utimesSync(`${file}.lock`, new Date(0), new Date(0));
  assert.equal(withFileLock(file, () => 1), 1);
  assert.deepEqual(fs.readdirSync(directory), []);
});
