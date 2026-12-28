"use strict";

const fs = require("node:fs");
const path = require("node:path");

function operationLogTail(logPath, maxBytes = 64 * 1024) {
  if (!logPath) return [];
  try {
    const fd = fs.openSync(logPath, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - maxBytes);
      const buffer = Buffer.alloc(size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      return [buffer.toString("utf8")];
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

const known = new Map();

/**
 * Finished records never change: read each one, and its log, only once. Pauses after each.
 * Their copy of the log is left out, because a thousand of them fill the memory of the server.
 * `wiki` reads only the records of one edition, whose name is part of every request ID. The
 * result can still hold records of others that were read before.
 */
function* finishedOperations(directory, summarize, wiki = null) {
  const files = new Set(fs.readdirSync(directory).filter((name) => name.endsWith(".json"))
    .map((name) => path.join(directory, name)));
  for (const file of known.keys()) if (!files.has(file)) known.delete(file);
  for (const file of files) {
    if (known.has(file) || (wiki && !path.basename(file).includes(`-${wiki}-`))) continue;
    let entry;
    try {
      entry = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue; // An unreadable record is skipped now and tried again next time.
    }
    if (entry?.schemaVersion !== 1) continue;
    const {logTail: _logTail, ...record} = entry;
    known.set(file, {...record, ...summarize(entry, operationLogTail(entry.logPath).join(""))});
    yield;
  }
  return [...known.values()];
}

/** Runs without the proof of every published file, 400 KB for each run. */
function withoutPublications({history, ...runs}) {
  const short = (run) => run && (({publication: _publication, ...rest}) => rest)(run);
  return {...Object.fromEntries(Object.entries(runs).map(([name, run]) => [name, typeof run === "object" ? short(run) : run])), history: history.map(short)};
}

module.exports = {finishedOperations, operationLogTail, withoutPublications};
