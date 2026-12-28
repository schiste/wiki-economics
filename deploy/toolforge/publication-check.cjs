"use strict";
// Lets a scheduled publication stop within seconds when nothing changed since a
// full run last found nothing to do. See docs/fleet-scheduler.md.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DAY_MS = 24 * 60 * 60 * 1000;
const FILES = ["publication-gate.json", "_scrubs/status.json"];
const FOLDERS = ["_ready-index", "_staging/account-creations"];

/** Identifies everything that can make a publication do something. */
function signature({outputDir, lifecycleFile, siteDist, env = process.env}) {
  const version = (file) => {
    const stat = fs.statSync(file, {throwIfNoEntry: false});
    return stat ? [file, stat.size, stat.mtimeMs, stat.ino] : [file, null];
  };
  const inFolder = (folder) => {
    const directory = path.join(outputDir, folder);
    return fs.existsSync(directory) ? fs.readdirSync(directory).sort().map((name) => version(path.join(directory, name))) : [];
  };
  const releases = Object.entries(env).filter(([name]) => /^WIKI_ECON_.*(COMMIT|SHA256|DIGEST)$/.test(name)).sort();
  const parts = [releases, version(lifecycleFile), version(siteDist), FILES.map((file) => version(path.join(outputDir, file))), FOLDERS.map(inFolder)];
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Whether the last full run saw the same state and found nothing to do, less than a day ago. */
function unchanged(file, current, now = Date.now()) {
  try {
    const last = JSON.parse(fs.readFileSync(file, "utf8"));
    const age = now - last.checkedAt;
    return last.signature === current && age >= 0 && age < DAY_MS;
  } catch {
    return false;
  }
}

/** Remember the state from before a run, but only if that run had nothing to do. */
function record(file, before, selectionFile, now = Date.now()) {
  if (JSON.parse(fs.readFileSync(selectionFile, "utf8")).state !== "no_op") return false;
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({signature: before, checkedAt: now})}\n`);
  fs.renameSync(temporary, file);
  return true;
}

if (require.main === module) {
  const [action, before, runId] = process.argv.slice(2);
  const outputDir = process.env.WIKI_ECON_OUTPUT_DIR;
  const file = path.join(outputDir, ".publication-check.json");
  if (action === "record") {
    record(file, before, path.join(outputDir, "_publication_transactions", runId, "selection.json"));
  } else {
    const current = signature({outputDir, lifecycleFile: process.env.WIKI_ECON_WIKI_LIFECYCLE_FILE, siteDist: process.env.WIKI_ECON_SITE_DIST_DIR});
    console.log(`${unchanged(file, current) ? "unchanged" : "changed"} ${current}`);
  }
}

module.exports = {DAY_MS, record, signature, unchanged};
