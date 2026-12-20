import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {allEditorCohortDistribution, COHORT_ACTIVITY_TIERS, summarizeCohortActivity, editionCohorts} from "./src/components/cohorts.js";

const cohortPage = await readFile(new URL("./src/cohorts.md", import.meta.url), "utf8");

const rows = [
  {cohort_year: "2010", activity_year: "2026", activity_tier: "0 edits", editors: 5},
  {cohort_year: "2010", activity_year: "2026", activity_tier: "1200+ edits", editors: 2},
  {cohort_year: "2015", activity_year: "2026", activity_tier: "300-1199 edits", editors: 3},
];

test("the all-editor fallback counts each first-edit cohort once", () => {
  const distribution = allEditorCohortDistribution([
    {cohort_year: "2010", year: "2010", initial_editors: 80},
    {cohort_year: "2010", year: "2011", initial_editors: 80},
    {cohort_year: "2015", year: "2015", initial_editors: 20},
    {cohort_year: "2020", year: "2020", initial_editors: 0},
  ]);

  assert.deepEqual(distribution, [
    {cohort_year: "2010", all_editors: 80, editors: 80, dropped_editors: 0, share: 0.8},
    {cohort_year: "2015", all_editors: 20, editors: 20, dropped_editors: 0, share: 0.2},
  ]);
});

test("switching editions cannot leak portfolio counts or reuse another wiki's activity", () => {
  const editions = {
    all: {history: [["2010", "2010", 999, 999]], activity: []},
    afwiki: {history: [["2010", "2010", 7, 7]], activity: []},
    enwiki: {history: [], activity: [["2010", "2026", 5, 2]]},
  };
  assert.equal(editionCohorts(editions, "enwiki").cohortActivityData[0].activity_tier, "1200+ edits");
  const {cohortData, cohortActivityData} = editionCohorts(editions, "afwiki");
  assert.equal(cohortData[0].initial_editors, 7);
  assert.deepEqual(cohortActivityData, []);
  assert.throws(() => editionCohorts(editions, "dewiki"), /Missing cohort/);
});

test("the unfiltered cohort distribution includes every editor", () => {
  const summary = summarizeCohortActivity(rows, COHORT_ACTIVITY_TIERS);

  assert.equal(summary.activity_year, "2026");
  assert.equal(summary.all_editors, 10);
  assert.equal(summary.editors, 10);
  assert.equal(summary.dropped_editors, 0);
  assert.deepEqual(summary.cohorts.map(row => row.editors), [7, 3]);
  assert.deepEqual(summary.cohorts.map(row => row.share), [0.7, 0.3]);
});

test("a selected current-year bucket drops every editor outside it", () => {
  const summary = summarizeCohortActivity(rows, ["1200+ edits"]);

  assert.equal(summary.all_editors, 10);
  assert.equal(summary.editors, 2);
  assert.equal(summary.dropped_editors, 8);
  assert.deepEqual(summary.cohorts.map(row => row.editors), [2, 0]);
  assert.deepEqual(summary.cohorts.map(row => row.dropped_editors), [5, 3]);
  assert.deepEqual(summary.cohorts.map(row => row.share), [1, 0]);
});

test("clearing every bucket drops the whole population", () => {
  const summary = summarizeCohortActivity(rows, []);

  assert.equal(summary.editors, 0);
  assert.equal(summary.dropped_editors, 10);
  assert.ok(summary.cohorts.every(row => row.editors === 0));
});

test("numeric-looking cohort years use categorical band scales", () => {
  assert.match(cohortPage, /x:\s*\{\s*label:\s*"Year of first edit"[^}]*type:\s*"band"/);
  assert.match(cohortPage, /x: axis,/);
  assert.match(cohortPage, /label: "Activity year"[^}]*type: "band"/);
  assert.match(cohortPage, /label: "Years since first edit"[^}]*type: "band"/);
  assert.match(cohortPage, /y:\s*\{\s*label:\s*"Cohort year"[^}]*type:\s*"band"/);
});


test("cohort summary markup is precomputed outside Markdown", () => {
  assert.match(cohortPage, /const cohortSummaryMarkup = visibleCohorts\.length > 0/);
  assert.match(cohortPage, /\$\{cohortSummaryMarkup\}/);
  assert.doesNotMatch(cohortPage, /\$\{visibleCohorts\.length > 0/);
});

test("rapid bucket changes leave the original cohort rows and totals intact", () => {
  const snapshot = structuredClone(rows);
  for (let i = 0; i < 100; ++i) {
    assert.equal(summarizeCohortActivity(rows, []).editors, 0);
    assert.equal(summarizeCohortActivity(rows, ["1200+ edits"]).editors, 2);
    assert.equal(summarizeCohortActivity(rows).editors, 10);
  }
  assert.deepEqual(rows, snapshot);
});

test("the loading reservation covers filters and totals but excludes the chart", async () => {
  const css = await readFile(new URL("./src/style.css", import.meta.url), "utf8");
  assert.match(cohortPage, /class="cohort-overview"[\s\S]*display\(controls.container\)[\s\S]*\$\{cohortSummaryMarkup\}\s*<\/div>\s*<div class="chart-section">/);
  assert.match(css, /\.cohort-overview:has\(observablehq-loading\)\s*\{\s*min-block-size:/);
});

test("selection remains interactive before publication and cannot substitute unfiltered totals", async () => {
  const controls = await readFile(new URL("./src/components/cohort-filters.js", import.meta.url), "utf8");
  assert.doesNotMatch(cohortPage, /: null\n```/);
  assert.doesNotMatch(controls, /\.disabled\s*=|\bdisabled\b/);
  assert.match(cohortPage, /allSelected \? allPopulationCohorts : \[\]/);
  assert.match(cohortPage, /visibleCohorts.length > 0 \? pageExportBar/);
});

test("cohort links restore and synchronize both controls without reloading", async () => {
  const controls = await readFile(new URL("./src/components/cohort-filters.js", import.meta.url), "utf8");
  assert.match(controls, /readUrlFilters\(extraKeys\)/);
  assert.match(controls, /wikis\.includes\(shared\?\.wiki\)/);
  assert.match(controls, /checked=\$\{tiers\.includes\(tier\)\}/);
  assert.match(controls, /wikiInput\.addEventListener\("input", syncSelection\)/);
  assert.match(controls, /tierInput\.addEventListener\("input", syncSelection\)/);
  assert.match(controls, /writeUrlFilters\(\{\s*wiki: wikiInput.value,\s*activityTiers: count === boxes.length \? undefined : selected,/);
});

test("relative retention aligns first follow-up years and keeps missing years blank", async () => {
  const {retentionGrid} = await import("./src/components/cohorts.js");
  const history = [
    {cohort_year: "2010", year: "2010", years_since: 0},
    {cohort_year: "2010", year: "2011", years_since: 1},
    {cohort_year: "2010", year: "2020", years_since: 10, is_partial: true},
    {cohort_year: "2018", year: "2019", years_since: 1},
    {cohort_year: "2018", year: "2020", years_since: 2, is_partial: true},
  ];
  const grid = retentionGrid(history, true);
  assert.deepEqual(grid.domain, ["n=", 1, 2, 10]);
  assert.deepEqual(grid.cells.filter(d => d[grid.column] === 1), [history[1], history[3]]);
  assert.deepEqual(grid.cells.filter(d => d.is_partial), [history[2], history[4]]);
  assert.deepEqual(retentionGrid([history[0]], true).cells, []);
  assert.equal(retentionGrid(history, false).cells, history);
  assert.match(cohortPage, /retentionGrid\(heatmap, byAge\)/);
  assert.match(cohortPage, /Plot.cell\(complete, \{x: column,/);
});

test("retention comparisons preserve cutoff observations and missing benchmark years", async () => {
  const {cohortRetentionComparison, representativeCohortYears} = await import("./src/components/cohorts.js");
  const history = [
    {cohort_year: "2010", years_since: 1, initial_editors: 100, retention: 0.5},
    {cohort_year: "2010", years_since: 3, initial_editors: 100, retention: 0.4},
    {cohort_year: "2020", years_since: 1, initial_editors: 20, retention: 0.3},
    {cohort_year: "2020", years_since: 5, initial_editors: 20, retention: 0.1, is_partial: true},
  ];
  const comparison = cohortRetentionComparison(history, ["2020"]);
  assert.deepEqual(comparison.curves, history.slice(2));
  assert.equal(comparison.benchmarks[0].years[5].is_partial, true);
  assert.equal(comparison.benchmarks[0].years[10], null);
  assert.equal(comparison.benchmarks[0].years[1].retention, 0.3);
  assert.deepEqual(cohortRetentionComparison(history, []), {curves: [], benchmarks: []});
  assert.deepEqual(representativeCohortYears(["2010", "2005", "2020", "2015", "2025"]), ["2005", "2010", "2020", "2025"]);
});
