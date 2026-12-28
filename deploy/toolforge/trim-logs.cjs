"use strict";
// Keeps the job logs in the tool's home small. Toolforge only ever appends to
// them. Run daily by wiki-econ-log-trim; see README.md.
const fs = require("node:fs");
const path = require("node:path");
const {tidy} = require("./tidy.cjs");

const LIMIT = 10 * 1024 * 1024;
const KEEP = 2 * 1024 * 1024;
// A job that is still writing could lose its place in the file, so it waits for the next day.
const QUIET_MS = 3 * 60 * 1000;

/** Shorten one log in place to its newest complete lines. Returns the bytes freed. */
function trimLog(file, {limit = LIMIT, keep = KEEP, now = Date.now()} = {}) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.size <= limit || now - before.mtimeMs < QUIET_MS) return 0;
  const handle = fs.openSync(file, "r+");
  try {
    const tail = Buffer.alloc(keep);
    const length = fs.readSync(handle, tail, 0, keep, before.size - keep);
    const kept = tail.subarray(tail.subarray(0, length).indexOf(10) + 1, length);
    if (fs.fstatSync(handle).size !== before.size) return 0;
    // The same file is kept, because its job appends to it again on the next run.
    fs.writeSync(handle, kept, 0, kept.length, 0);
    fs.ftruncateSync(handle, kept.length);
    return before.size - kept.length;
  } finally {
    fs.closeSync(handle);
  }
}

/** Trim every job log directly inside `directory`. */
function trimLogs(directory, options) {
  const freed = fs.readdirSync(directory)
    .filter(name => /^wiki-econ-.*\.(out|err)$/.test(name))
    .map(name => trimLog(path.join(directory, name), options));
  return {logs: freed.length, trimmed: freed.filter(Boolean).length, freedBytes: freed.reduce((a, b) => a + b, 0)};
}

if (require.main === module) {
  const directory = process.argv[2];
  if (!directory) throw new Error("Usage: trim-logs.cjs <directory>");
  console.log(JSON.stringify({type: "log_trim", ...trimLogs(directory), ...tidy(directory)}));
}

module.exports = {trimLogs};
