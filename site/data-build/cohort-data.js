import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import path from "node:path";
import {COHORT_ACTIVITY_TIERS} from "../src/components/cohorts.js";
import {parseWiki} from "../src/components/wiki-projects.js";

// Toolforge mounts the attested site separately from its installed dependencies.
const require = createRequire(process.env.WIKI_ECON_ROOT
  ? path.resolve(process.env.WIKI_ECON_ROOT, "site/package.json") : import.meta.url);

/** Read the published partitions of some metrics for one project's editions, checked against the browser index. */
export function* editionPartitions(directory, metrics, projectId) {
  const {readParquet} = require("parquet-wasm");
  const {tableFromIPC} = require("apache-arrow");
  const {entries} = JSON.parse(readFileSync(path.join(directory, "browser-data-index.json"), "utf8"));
  for (const entry of entries) {
    const {metric, wiki, scope} = entry;
    if (scope !== "wiki" || !metrics.includes(metric)) continue;
    const project = /^[a-z0-9_]+$/.test(wiki) && parseWiki(wiki)?.project;
    if (!project || entry.file !== `browser-data/${metric}/${wiki}.parquet`) throw new Error("Invalid edition partition");
    if (project.id !== projectId) continue;
    const bytes = readFileSync(path.join(directory, wiki, metric + ".parquet"));
    if (bytes.length !== entry.bytes || createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
      throw new Error("Browser index mismatch for " + entry.file);
    }
    const table = tableFromIPC(readParquet(bytes).intoIPCStream());
    if (table.numRows !== entry.rows) throw new Error("Unexpected row count for " + entry.file);
    yield {metric, wiki, table};
  }
}

export function cohortData(directory, projectId = "wikipedia") {
  const editions = Object.create(null);
  for (const {metric, wiki, table} of editionPartitions(directory, ["labor_cohorts", "labor_cohort_activity"], projectId)) {
    const edition = editions[wiki] ??= {history: [], activity: []};
    for (const row of table) {
      if (row.wiki !== wiki) throw new Error("Mixed wiki cohort partition");
      if (metric === "labor_cohorts") {
        edition.history.push([row.cohort_year, row.year, Number(row.initial_editors), Number(row.survived_editors)]);
      } else {
        const tier = COHORT_ACTIVITY_TIERS.indexOf(row.activity_tier);
        if (tier < 0) throw new Error("Unknown cohort activity tier");
        edition.activity.push([row.cohort_year, row.activity_year, tier, Number(row.editors)]);
      }
    }
  }
  return JSON.stringify(editions);
}
