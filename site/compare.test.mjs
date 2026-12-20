import test from "node:test";
import assert from "node:assert/strict";
import {comparisonSeries, comparisonYears, comparisonURL, readComparison} from "./src/components/compare.js";

const editions = {
  enwiki: {history: [
    ["2010", "2010", 10, 10],
    ["2010", "2011", 10, 5],
    ["2010", "2013", 10, 2],
    ["2011", "2011", 20, 20],
    ["2012", "2012", 30, 30],
    ["2013", "2013", 100, 100],
  ], activity: []},
  frwiki: {history: [
    ["2009", "2009", 5, 5],
    ["2010", "2010", 5, 5],
    ["2010", "2011", 5, 2],
    ["2010", "2012", 5, 1],
    ["2011", "2011", 10, 10],
    ["2013", "2013", 15, 15],
    ["2014", "2014", 50, 50],
  ], activity: []},
};
const wikis = Object.keys(editions);
const state = {wikis, metric: "newcomers", mode: "absolute", cohort: 2010};
const selectionYears = comparisonYears(editions, wikis);
const values = (series, wiki) => series.rows.filter(row => row.wiki === wiki).map(row => row.value);

test("comparison URL round trips the metric, selected editions, measurement and cohort", () => {
  const selected = {...state, wikis: ["frwiki", "enwiki"], mode: "relative", metric: "retention"};
  const url = comparisonURL("https://example.test/compare?extra=yes#compare-editor-histories", selected);
  assert.deepEqual(readComparison(url.search, wikis, selectionYears), selected);
  assert.equal(url.searchParams.get("extra"), "yes");
  assert.equal(url.hash, "#compare-editor-histories");
});

test("unknown editions and invalid parameters cannot select unsupported data or more than five editions", () => {
  const available = [...wikis, "dewiki", "svwiki", "jawiki", "zhwiki"];
  const selected = readComparison("?wikis=frwiki,frwiki,unknown,enwiki,dewiki,svwiki,jawiki,zhwiki&metric=invalid&mode=invalid&cohort=123",
    available, selectionYears);
  assert.deepEqual(selected.wikis, ["frwiki", "enwiki", "dewiki", "svwiki", "jawiki"]);
  assert.equal(selected.metric, "newcomers");
  assert.equal(selected.mode, "absolute");
  assert.ok(selectionYears.includes(selected.cohort));
  assert.deepEqual(readComparison("?wikis=", available, selectionYears).wikis, []);
});

test("absolute newcomer observations use the same complete years and do not invent missing cohorts", () => {
  const result = comparisonSeries(editions, state);
  assert.equal(result.cutoff, 2012);
  assert.deepEqual(values(result, "enwiki"), [10, 20, 30]);
  assert.deepEqual(values(result, "frwiki"), [5, 10, null]);
});

test("relative newcomer observations divide by the cumulative observed population of each edition", () => {
  const result = comparisonSeries(editions, {...state, mode: "relative"});
  assert.deepEqual(values(result, "enwiki"), [100, 200 / 3, 50]);
  assert.deepEqual(values(result, "frwiki"), [50, 50, null]);
});

test("indexed newcomers have a common first positive year and retain null observations", () => {
  const result = comparisonSeries(editions, {...state, mode: "indexed"});
  assert.equal(result.baseline, 2010);
  assert.deepEqual(values(result, "enwiki"), [100, 200, 300]);
  assert.deepEqual(values(result, "frwiki"), [100, 200, null]);
});

test("retention aligns the same first-edit cohort, excludes partial years and preserves gaps", () => {
  const result = comparisonSeries(editions, {...state, metric: "retention", mode: "relative"});
  assert.deepEqual(result.rows.map(row => row.x), [1, 2, 1, 2]);
  assert.deepEqual(values(result, "enwiki"), [50, null]);
  assert.deepEqual(values(result, "frwiki"), [40, 20]);
  const indexed = comparisonSeries(editions, {...state, metric: "retention", mode: "indexed"});
  assert.equal(indexed.baseline, 1);
  assert.deepEqual(values(indexed, "frwiki"), [100, 50]);
});

test("a missing shared baseline produces no indexed points", () => {
  const result = comparisonSeries(editions, {...state, metric: "retention", mode: "indexed", cohort: 2011});
  assert.equal(result.baseline, null);
  assert.ok(result.rows.every(row => row.value === null));
  assert.deepEqual(comparisonSeries(editions, {...state, wikis: ["enwiki"]}).rows, []);
});
