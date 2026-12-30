"use strict";
// Counts what each account did in every edition of the newest history, then makes
// the tables about people and about roles. Editions that have been counted are
// skipped, so a stopped or early run goes on where it was.
const {spawnSync} = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {VERSION, newestVersion, plan} = require("./people-plan.cjs");

const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

function main(env = process.env) {
  const {WIKI_ECON_BIN: binary, WIKI_ECON_DATA_DIR: dataDir, WIKI_ECON_OUTPUT_DIR: outputDir} = env;
  const logsDir = env.WIKI_ECON_PUBLIC_DUMPS_DIR ?? "/public/dumps/public";
  const historyDir = path.join(logsDir, "other/mediawiki_history");
  const version = newestVersion(historyDir);
  if (!version) throw new Error("No history found in " + historyDir);
  const reports = ["_people", "_roles"].map((name) => path.join(outputDir, name, "all.json"));
  if (reports.every((file) => fs.existsSync(file) && read(file).snapshot === version)) {
    return console.log(`The tables about people already cover ${version}.`);
  }
  const people = (step, ...wikis) => {
    const options = ["--version", version, "--workers", env.WIKI_ECON_PEOPLE_WORKERS ?? "2", "--dumps-dir", path.join(logsDir, "other"), "--logs-dir", logsDir];
    const {status, signal, error} = spawnSync(binary, ["--data-dir", dataDir, "--output-dir", outputDir, "people", step, ...wikis, ...options], {stdio: "inherit"});
    if (status !== 0) throw new Error(`people ${step} ${wikis.slice(0, 3).join(" ")} failed: ${error ?? signal ?? status}`);
  };
  const root = path.join(dataDir, "people");
  const wikis = read(path.join(__dirname, "../../site/src/wikimedia-editions.json"));
  const {large, small, waiting} = plan({wikis, version, historyDir, logsDir, counted: path.join(root, version)});
  if (small.length) people("count", ...small);
  for (const wiki of large) people("count", wiki);
  if (waiting.length) {
    return console.log(`${waiting.length} editions have no complete dumps for ${version} yet, such as ${waiting.slice(0, 5).join(", ")}. The tables wait for them.`);
  }
  people("tables");
  people("roles");
  // The accounts of older months are not needed once newer tables exist.
  for (const name of fs.readdirSync(root).filter((name) => VERSION.test(name) && name < version)) {
    fs.rmSync(path.join(root, name), {recursive: true});
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {main};
