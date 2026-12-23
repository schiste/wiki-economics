"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {createRequire} = require("node:module");
const {monthIndex, themeMask} = require("./article-theme-map.cjs");

function table(file, columns) {
  const load = createRequire(path.resolve(process.env.WIKI_ECON_ROOT ?? path.join(__dirname, "../.."), "site/package.json"));
  const {readParquet} = load("parquet-wasm");
  return load("apache-arrow").tableFromIPC(readParquet(fs.readFileSync(file), {columns}).intoIPCStream());
}

/** The July 2024 topics of every subject, voted across languages, as theme bits. */
function loadSubjects(directory) {
  const {bits} = JSON.parse(fs.readFileSync(path.join(directory, "topics.json"), "utf8"));
  const known = new Map();
  const toMask = topics => {
    if (!known.has(topics)) known.set(topics, themeMask(bits.filter((_, bit) => topics >> BigInt(bit) & 1n)));
    return known.get(topics);
  };
  const subjects = table(path.join(directory, "subjects.parquet"), ["q", "topics", "nonarticle"]);
  const items = new Uint32Array(new SharedArrayBuffer(subjects.numRows * 4));
  const masks = new Uint8Array(new SharedArrayBuffer(subjects.numRows));
  items.set(subjects.getChild("q").toArray());
  const nonarticle = subjects.getChild("nonarticle").toArray();
  subjects.getChild("topics").toArray().forEach((topics, i) => { masks[i] = nonarticle[i] ? 0 : toMask(topics); });
  if (items.some((item, i) => i && items[i - 1] >= item)) throw new Error("Subjects are not sorted");
  const unlinked = table(path.join(directory, "unlinked-articles.parquet"), ["wiki", "page_id", "topics"]);
  const [wikis, pages, topics] = ["wiki", "page_id", "topics"].map(name => unlinked.getChild(name).toArray());
  const byWiki = {};
  pages.forEach((page, i) => { (byWiki[wikis[i]] ??= []).push([page, toMask(topics[i])]); });
  return {items, masks, byWiki};
}

/** Published article edits per month as [people, bots], used to prove nothing was lost. */
function publishedEdits(output, wiki, months) {
  const gdp = table(path.join(output, wiki, "gdp.parquet"), ["year_month", "page_namespace", "user_type", "total_edits"]);
  const [month, namespace, type, edits] = ["year_month", "page_namespace", "user_type", "total_edits"].map(name => gdp.getChild(name));
  const totals = Array.from({length: months}, () => [0, 0]);
  for (let i = 0; i < gdp.numRows; i++) {
    if (namespace.get(i) === 0) totals[monthIndex(month.get(i))][type.get(i) === "bot" ? 1 : 0] += Number(edits.get(i));
  }
  return totals;
}

function surgeTitles(output, wiki) {
  const months = {};
  for (const {topVariation} of JSON.parse(fs.readFileSync(path.join(output, "defaults_edit_variation.json"), "utf8")).byWiki) {
    for (const surge of topVariation) {
      if (surge.wiki !== wiki) continue;
      // A week can start in one month and be edited mostly in the next.
      const month = monthIndex(surge.week_start);
      for (const index of [month, month + 1]) (months[index] ??= []).push(surge.page_title);
    }
  }
  return months;
}

module.exports = {loadSubjects, publishedEdits, surgeTitles};
