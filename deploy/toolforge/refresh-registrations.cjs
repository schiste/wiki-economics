"use strict";
// Run inside the standard Toolforge image under capacity-admission and run-with-lock.
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");

function read(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function pendingReports(output, state, now) {
  const {wiki_proofs: proofs} = read(path.join(output, "publication-gate.json"));
  const pending = [];
  for (const [wiki, {snapshot}] of Object.entries(proofs)) {
    if (!/^[a-z0-9_]+wiki$/.test(wiki) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(snapshot)) {
      throw new Error("Invalid published wiki or snapshot");
    }
    const file = path.join(output, "_staging/account-creations", wiki + ".json");
    if (fs.existsSync(file)) {
      const existing = read(file);
      if (existing.wiki !== wiki) throw new Error("Registration identity mismatch: " + wiki);
      if (existing.snapshot >= snapshot) continue;
    }
    const attempt = path.join(state, wiki + "-" + snapshot);
    const last = fs.existsSync(attempt) ? fs.statSync(attempt).mtimeMs : 0;
    if (!last || now - last >= 86400000) pending.push({wiki, snapshot, file, attempt, last});
  }
  return pending.sort((a, b) => a.last - b.last || a.wiki.localeCompare(b.wiki));
}

function refresh({output, data, binary, run = execFileSync, now = Date.now()}) {
  const state = path.join(output, "_admin/registration-refresh");
  fs.mkdirSync(state, {recursive: true});
  const dirty = path.join(state, "refresh-needed");
  const lock = path.join(output, ".publication.lock");
  if (fs.existsSync(lock)) return;
  if (!fs.existsSync(dirty)) {
    const next = pendingReports(output, state, now)[0];
    if (!next) return;
    const {wiki, snapshot, file, attempt} = next;
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const temporary = attempt + ".pending";
    // Use a private download window. The extractor removes each scanned file.
    console.log("Extracting registrations", wiki, snapshot);
    fs.writeFileSync(attempt, new Date(now).toISOString());
    run(binary, ["--data-dir", path.join(data, "registration-scan"), "--output-dir", output,
      "account-creations", wiki, "--version", snapshot, "--destination", temporary], {stdio: "inherit"});
    const report = read(temporary);
    if (report.wiki !== wiki || report.snapshot !== snapshot || !Array.isArray(report.rows) || !report.rows.length) {
      throw new Error("Registration report did not match request");
    }
    if (read(path.join(output, "publication-gate.json")).wiki_proofs[wiki]?.snapshot !== snapshot) return;
    if (fs.existsSync(file) && read(file).snapshot >= snapshot) return;
    fs.writeFileSync(dirty, wiki);
    fs.renameSync(temporary, file);
  }
  run("deploy/toolforge/run-with-lock.sh", [lock, "registration-site", "21600",
    "deploy/toolforge/run-refresh-site.sh"], {stdio: "inherit"});
  fs.unlinkSync(dirty);
}

if (require.main === module) {
  const {WIKI_ECON_OUTPUT_DIR: output, WIKI_ECON_DATA_DIR: data, WIKI_ECON_BIN: binary} = process.env;
  refresh({output, data, binary});
}
module.exports = {refresh, pendingReports};
