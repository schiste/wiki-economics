"use strict";
// Counts article edits by theme for the published month of each edition.
// Run inside the standard Toolforge image; see wiki-econ-article-themes in README.md.
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {countThemes} = require("./article-theme-count.cjs");
const {loadSubjects} = require("./article-theme-inputs.cjs");

const DAY = 24 * 3600 * 1000;

/** Published editions whose theme counts are missing or belong to an older month, least recently tried first. */
function pendingWikis(output, state) {
  const {wiki_proofs: proofs} = JSON.parse(fs.readFileSync(path.join(output, "publication-gate.json"), "utf8"));
  return Object.entries(proofs).flatMap(([wiki, {snapshot}]) => {
    if (!/^[a-z0-9_]+wiki$/.test(wiki) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(snapshot)) throw new Error("Invalid published wiki or snapshot");
    const file = path.join(output, "_staging/article-themes", wiki + ".json");
    if (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).snapshot >= snapshot) return [];
    const attempt = path.join(state, `${wiki}-${snapshot}`);
    return [{wiki, snapshot, file, attempt, last: fs.statSync(attempt, {throwIfNoEntry: false})?.mtimeMs ?? 0}];
  }).sort((a, b) => a.last - b.last || a.wiki.localeCompare(b.wiki));
}

/** Several jobs can run side by side: each edition is claimed by creating a directory. */
function claim(directory, now) {
  try {
    if (now - fs.statSync(directory).mtimeMs > DAY) fs.rmdirSync(directory);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  try { fs.mkdirSync(directory, {recursive: false}); return true; }
  catch (error) { if (error.code === "EEXIST") return false; throw error; }
}

/** Count one edition and replace its report in a single step. */
async function countOne({wiki, snapshot, file, attempt}, options, dirty) {
  fs.writeFileSync(attempt, "");
  const started = Date.now();
  const report = await options.count({...options, wiki, snapshot});
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file + ".pending", JSON.stringify(report));
  if (!fs.existsSync(dirty)) fs.writeFileSync(dirty, wiki);
  fs.renameSync(file + ".pending", file);
  console.log("Counted themes", wiki, snapshot, Math.round((Date.now() - started) / 1000) + "s");
}

/**
 * Scheduled runs count one edition at a time and leave room for the main pipeline. They rebuild the
 * site once every edition is counted, or after a day if one of them keeps failing.
 */
async function refresh({output, dumps, topics, wikis, scheduled = false, count = countThemes, load = loadSubjects,
  run = execFileSync, now = Date.now()}) {
  const state = path.join(output, "_admin/article-themes");
  fs.mkdirSync(state, {recursive: true});
  const dirty = path.join(state, "refresh-needed");
  const wanted = pendingWikis(output, state).filter(({wiki, last}) =>
    (!wikis || wikis.includes(wiki)) && !(scheduled && now - last < DAY));
  const failures = [];
  let subjects;
  for (const item of wanted) {
    const held = path.join(state, item.wiki + ".claim");
    if (!claim(held, now)) continue;
    try {
      // Another job may have finished this edition since the list was made.
      if (!pendingWikis(output, state).some(({wiki}) => wiki === item.wiki)) continue;
      subjects ??= load(topics);
      await countOne(item, {output, dumps, subjects, count}, dirty);
    } catch (error) {
      failures.push(error);
      console.error("Theme count failed", item.wiki, error);
    } finally {
      fs.rmdirSync(held);
    }
    if (scheduled) break;
  }
  const waiting = fs.statSync(dirty, {throwIfNoEntry: false});
  if (scheduled && waiting && (!pendingWikis(output, state).length || now - waiting.mtimeMs > DAY)) {
    run("deploy/toolforge/run-with-lock.sh", [path.join(output, ".publication.lock"), "article-themes-site", "21600",
      "deploy/toolforge/run-refresh-site.sh"], {stdio: "inherit"});
    fs.unlinkSync(dirty);
  }
  if (failures.length) throw new AggregateError(failures, failures.length + " editions failed");
}

if (require.main === module) {
  const {WIKI_ECON_OUTPUT_DIR: output, WIKI_ECON_DATA_DIR: data} = process.env;
  const args = process.argv.slice(2);
  refresh({output, dumps: "/public/dumps/public/other", topics: path.join(data, "article-topics/2024-07"),
    scheduled: args.includes("--scheduled"), wikis: args.find(arg => arg.endsWith("wiki"))?.split(",")});
}
module.exports = {refresh};
