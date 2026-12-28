import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import path from "node:path";
import {after, test} from "node:test";
import {siteFiles} from "./data-build/site-files.js";

const require = createRequire(process.env.WIKI_ECON_ROOT
  ? path.resolve(process.env.WIKI_ECON_ROOT, "site/package.json") : import.meta.url);
const directory = mkdtempSync(path.join(tmpdir(), "project-overview-"));
after(() => rmSync(directory, {recursive: true, force: true}));

/** Write partitions as the pipeline does, one row per object, and the index that vouches for them. */
function publish(partitions) {
  const {Table, writeParquet} = require("parquet-wasm");
  const {tableFromArrays, tableToIPC} = require("apache-arrow");
  const entries = partitions.map(([metric, wiki, rows]) => {
    const columns = Object.keys(rows[0]).map(name => [name, rows.map(row => row[name])]);
    const table = tableFromArrays({wiki: rows.map(() => wiki), ...Object.fromEntries(columns)});
    const bytes = writeParquet(Table.fromIPCStream(tableToIPC(table, "stream")));
    mkdirSync(path.join(directory, wiki), {recursive: true});
    writeFileSync(path.join(directory, wiki, metric + ".parquet"), bytes);
    return {metric, wiki, scope: "wiki", file: `browser-data/${metric}/${wiki}.parquet`,
      rows: rows.length, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex")};
  });
  writeFileSync(path.join(directory, "browser-data-index.json"), JSON.stringify({entries}));
}

const gdp = (year_month, total_edits, user_type = "registered", page_namespace = 0) =>
  ({year_month, user_type, page_namespace, total_edits, net_bytes: 10 * total_edits, productive_edits: total_edits - 1});

test("each project gets its own files, and an overview of only its own content edits", () => {
  publish([
    ["gdp", "frwiki", [gdp("2026-01", 1000)]],
    ["gdp", "frwiktionary", [gdp("2024-12", 50), gdp("2025-02", 7), gdp("2026-01", 5), gdp("2026-01", 90, "bot"), gdp("2026-01", 80, "registered", 1)]],
    ["gdp", "enwiktionary", [gdp("2025-01", 30), gdp("2025-12", 9)]],
    ["labor_churn", "frwiktionary", [
      {period: "2026-01", period_type: "month", active_editors: 4, arrivals: 2, departures: 1},
      {period: "2026", period_type: "year", active_editors: 99, arrivals: 99, departures: 99}]],
    ["inequality", "frwiktionary", [{period: "2026", period_type: "year", year_month: "2026-01", user_type: "registered", theil: 0.5, min_editors_50pct: 1, total_editors: 4, total_edits: 12}]],
    ["patrol", "frwiktionary", [{year_month: "2026-01", user_type: "registered", page_namespace: 0, total_patrols: 3,
      patrolled_revisions: 1, autopatrolled_revisions: 1, total_revisions: 4}]],
  ]);
  const surge = {wiki: "frwiktionary", page_title: "lune", wow_change: 12, edits: 14, week_start: "2025-02-03"};
  writeFileSync(path.join(directory, "defaults_gdp.json"), JSON.stringify({wikis: ["frwiki", "enwiktionary", "frwiktionary"].map(wiki => ({wiki}))}));
  writeFileSync(path.join(directory, "defaults_edit_variation.json"), JSON.stringify({byWiki: [
    {wiki: "frwiki", topVariation: [{...surge, wiki: "frwiki"}]}, {wiki: "frwiktionary", topVariation: [surge]}]}));

  const files = new Map([...siteFiles(directory, directory)].map(([name, text]) => [name, JSON.parse(text)]));
  const {published, missing} = files.get("editions.json");
  assert.deepEqual(published, ["frwiki", "enwiktionary", "frwiktionary"]);
  assert.ok(missing.includes("dewiktionary") && !missing.includes("frwiktionary"));
  assert.deepEqual(files.get("registrations.json"), {});
  assert.deepEqual(files.get("projects/wiktionary/surges.json").byWiki.map(({wiki}) => wiki), ["frwiktionary"]);
  assert.deepEqual(Object.keys(files.get("experiments-data.json").editions), ["frwiki"]);
  assert.deepEqual(Object.keys(files.get("projects/wiktionary/experiments.json").editions).sort(), ["enwiktionary", "frwiktionary"]);
  assert.deepEqual(files.get("projects/wikibooks/overview.json"), {wikis: []});
  assert.deepEqual(files.get("projects/wikibooks/cohorts.json"), {});

  const overview = files.get("projects/wiktionary/overview.json");
  assert.equal(overview.maxMonth, "2026-01");
  assert.equal(overview.coverageStart, "2024-12");
  assert.deepEqual(overview.ranking, [{wiki: "frwiktionary", edits: 12}, {wiki: "enwiktionary", edits: 9}], "twelve months, starting after 2025-01");
  assert.deepEqual(overview.earlierEditions, [{wiki: "enwiktionary", through: "2025-12"}]);
  assert.deepEqual(overview.output, [{period: "2024", total_edits: 50}, {period: "2025", total_edits: 46}, {period: "2026", total_edits: 5}]);
  assert.equal(overview.latestOutput.net_bytes, 50);
  assert.equal(overview.latestChurn.active_editors, 4);
  assert.ok(Math.abs(overview.latestInequality.theil - 0.5) < 1e-9);
  assert.equal(overview.latestPatrol.adjusted_coverage_pct, 50);
  assert.equal(overview.topVariation[0].page_title, "lune");
});
