"use strict";
// Finds the newest history and the editions whose dumps are complete.
const fs = require("node:fs");
const path = require("node:path");

const VERSION = /^\d{4}-\d{2}$/;
const SETTLED_MS = 6 * 60 * 60 * 1000;

/** The date of the dumps made right after a month, such as 20270101 for 2026-12. */
function dumpDate(version) {
  const [year, month] = version.split("-").map(Number);
  return new Date(Date.UTC(year, month)).toISOString().slice(0, 10).replaceAll("-", "");
}

/** The newest history that has been in place for some hours, so that it is not still being copied. */
function newestVersion(historyDir, now = Date.now()) {
  const settled = (name) => now - fs.statSync(path.join(historyDir, name)).mtimeMs >= SETTLED_MS;
  return fs.readdirSync(historyDir).filter((name) => VERSION.test(name) && settled(name)).sort().at(-1);
}

/** The editions still to count: large ones one by one, the others together, and those without all their dumps. */
function plan({wikis, version, historyDir, logsDir, counted}) {
  const result = {large: [], small: [], waiting: []};
  const done = (wiki) => [".bin", ".roles.json"].every((end) => fs.existsSync(path.join(counted, wiki + end)));
  for (const wiki of wikis.filter((name) => !done(name))) {
    const history = path.join(historyDir, version, wiki);
    const files = fs.existsSync(history) ? fs.readdirSync(history).filter((name) => name.endsWith(".tsv.bz2")) : [];
    const status = path.join(logsDir, wiki, dumpDate(version), "dumpstatus.json");
    const jobs = fs.existsSync(status) ? JSON.parse(fs.readFileSync(status, "utf8")).jobs : {};
    const ready = files.length > 0 && ["usergroupstable", "xmlpagelogsdump"].every((job) => jobs[job]?.status === "done");
    result[ready ? files.length > 1 ? "large" : "small" : "waiting"].push(wiki);
  }
  return result;
}

module.exports = {VERSION, dumpDate, newestVersion, plan};
