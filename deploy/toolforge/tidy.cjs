"use strict";
// Removes what finished jobs leave behind. Run daily by wiki-econ-log-trim.
const fs = require("node:fs");
const path = require("node:path");

const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_DAYS = 60;
const TEMPORARY_DAYS = 7;
const BACKUPS = 30;

/** Delete the entries of one folder that match and have not changed for `days`. */
function removeOld(directory, matches, days, now = Date.now()) {
  if (!fs.existsSync(directory)) return 0;
  const old = fs.readdirSync(directory).filter((name) => matches.test(name)
    && now - fs.lstatSync(path.join(directory, name)).mtimeMs > days * DAY_MS);
  for (const name of old) fs.rmSync(path.join(directory, name), {recursive: true, force: true});
  return old.length;
}

/** Keep one dated copy of the language list for each day it changed. */
function backUp(file, directory, now = Date.now()) {
  if (!fs.existsSync(file)) return false;
  fs.mkdirSync(directory, {recursive: true});
  const copies = fs.readdirSync(directory).filter((name) => /^\d{4}-\d\d-\d\d\.json$/.test(name)).sort();
  const content = fs.readFileSync(file);
  JSON.parse(content);
  if (copies.length > 0 && fs.readFileSync(path.join(directory, copies.at(-1))).equals(content)) return false;
  const copy = path.join(directory, `${new Date(now).toISOString().slice(0, 10)}.json`);
  fs.writeFileSync(`${copy}.tmp`, content);
  fs.renameSync(`${copy}.tmp`, copy);
  for (const name of copies.slice(0, Math.max(0, copies.length + 1 - BACKUPS))) fs.rmSync(path.join(directory, name));
  return true;
}

function tidy(home, now = Date.now()) {
  const folders = (directory) => fs.existsSync(directory)
    ? fs.readdirSync(directory, {withFileTypes: true}).filter((entry) => entry.isDirectory()).map((entry) => path.join(directory, entry.name)) : [];
  const logs = folders(path.join(home, "output/logs"));
  const sum = (directories, matches, days) => directories.reduce((total, directory) => total + removeOld(directory, matches, days, now), 0);
  return {
    jobLogs: sum([home], /\.(out|err)$/, LOG_DAYS),
    runLogs: sum([...logs, ...logs.flatMap(folders)], /\.(log|jsonl|json|state|snapshot)$/, LOG_DAYS),
    temporary: sum(folders(path.join(home, "data/staging/account-creations")), /^\..+\.tmp$/, TEMPORARY_DAYS)
      + sum([path.join(home, "output")], /^\.publication\.restore\..+\.tmp$/, TEMPORARY_DAYS),
    backedUp: backUp(path.join(home, "config/wiki-lifecycle.json"), path.join(home, "backups/wiki-lifecycle"), now),
  };
}

module.exports = {tidy};
