"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {Worker} = require("node:worker_threads");
const {themes} = require("../../config/article-themes.json");
const {publishedEdits, surgeTitles} = require("./article-theme-inputs.cjs");
const {monthIndex, shareEdits} = require("./article-theme-map.cjs");

const MAX_PAGES = 2 ** 27;

/** Run every file through a small pool of worker threads. */
async function scanAll(kind, files, data, threads) {
  const queue = [...files];
  const results = [];
  await Promise.all(Array.from({length: Math.min(threads, files.length)}, () => new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "article-theme-scan.cjs"), {workerData: {...data, themeScan: kind}});
    const next = () => queue.length ? worker.postMessage(queue.shift()) : worker.terminate().then(resolve);
    worker.on("message", result => { results.push(result); next(); });
    worker.on("error", reject);
    next();
  })));
  if (results.length !== files.length) throw new Error("Some dump files were not read");
  return results;
}

function dumpFiles(directory, ending) {
  const files = fs.readdirSync(directory).filter(name => name.endsWith(ending)).sort();
  if (!files.length) throw new Error("No dump files in " + directory);
  return files.map(name => path.join(directory, name));
}

async function countThemes({wiki, snapshot, output, dumps, subjects, threads = 4}) {
  const history = dumpFiles(path.join(dumps, "mediawiki_history", snapshot, wiki), ".tsv.bz2");
  const search = path.join(dumps, "cirrus_search_index");
  const week = fs.readdirSync(search).filter(name => /^\d{8}$/.test(name) &&
    fs.existsSync(path.join(search, name, `index_name=${wiki}_content/_SUCCESS`))).sort().at(-1);
  if (!week) throw new Error("No complete search dump for " + wiki);
  const months = monthIndex(snapshot) + 1;
  const published = publishedEdits(output, wiki, months);
  const pages = new Uint8Array(new SharedArrayBuffer(MAX_PAGES));
  for (const [page, mask] of subjects.byWiki[wiki] ?? []) pages[page] = mask;
  await scanAll("topics", dumpFiles(path.join(search, week, `index_name=${wiki}_content`), ".json.bz2"),
    {pages, items: subjects.items, masks: subjects.masks}, threads);
  const results = await scanAll("edits", history, {pages, months, surges: surgeTitles(output, wiki)}, threads);
  const counts = results[0].counts;
  for (const other of results.slice(1)) other.counts.forEach((edits, i) => { counts[i] += edits; });
  const series = [[], []];
  for (let month = 0; month < months; month++) {
    for (const bot of [0, 1]) {
      const row = Array.from(counts.subarray((month * 2 + bot) * 128, (month * 2 + bot + 1) * 128));
      const total = row.reduce((a, b) => a + b, 0);
      if (total !== published[month][bot]) {
        throw new Error(`${wiki} month ${month} ${bot ? "bots" : "people"}: counted ${total}, published ${published[month][bot]}`);
      }
      series[bot].push(shareEdits(row));
    }
  }
  const surges = Object.fromEntries(Object.entries(Object.assign({}, ...results.map(result => result.surgeMasks)))
    .map(([title, mask]) => [title, themes.flatMap(({id}, i) => mask >> i & 1 ? [id] : [])]));
  return {schema_version: 1, wiki, snapshot, search_dump: week, start: "2001-01",
    themes: themes.map(({id}) => id), people: series[0], bots: series[1], surges};
}

module.exports = {countThemes};
