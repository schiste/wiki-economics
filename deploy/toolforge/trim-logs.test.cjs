"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {trimLogs} = require("./trim-logs.cjs");

test("only large, quiet job logs are shortened, in place and to whole lines", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "trim-logs-"));
  try {
    const lines = Array.from({length: 100}, (_, i) => `line ${String(i).padStart(3, "0")}\n`).join("");
    const old = new Date(Date.now() - 3600_000);
    const write = (name, text, time = old) => { fs.writeFileSync(path.join(directory, name), text); fs.utimesSync(path.join(directory, name), time, time); };
    const read = name => fs.readFileSync(path.join(directory, name), "utf8");
    write("wiki-econ-a.out", lines);
    write("wiki-econ-small.err", "short\n");
    write("wiki-econ-running.out", lines, new Date());
    write("notes.out", lines);
    fs.symlinkSync(path.join(directory, "notes.out"), path.join(directory, "wiki-econ-link.out"));
    const inode = fs.statSync(path.join(directory, "wiki-econ-a.out")).ino;

    assert.deepEqual(trimLogs(directory, {limit: 500, keep: 25}), {logs: 4, trimmed: 1, freedBytes: 882});
    assert.equal(read("wiki-econ-a.out"), "line 098\nline 099\n");
    assert.equal(fs.statSync(path.join(directory, "wiki-econ-a.out")).ino, inode, "the job keeps appending to the same file");
    assert.equal(read("wiki-econ-small.err"), "short\n");
    assert.equal(read("wiki-econ-running.out"), lines, "a log in use waits");
    assert.equal(read("notes.out"), lines, "other files are left alone");
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
