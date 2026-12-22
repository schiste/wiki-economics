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

test("absolute newcomer observations cover every year of every edition and do not invent missing cohorts", () => {
  const result = comparisonSeries(editions, state);
  assert.equal(result.cutoff, 2013);
  assert.deepEqual(result.rows.filter(row => row.wiki === "enwiki").map(row => row.year), [2009, 2010, 2011, 2012, 2013]);
  // enwiki starts in 2010, and its partial 2013 is left out while frwiki continues.
  assert.deepEqual(values(result, "enwiki"), [null, 10, 20, 30, null]);
  assert.deepEqual(values(result, "frwiki"), [5, 5, 10, null, 15]);
  assert.deepEqual(result.rows.filter(row => row.wiki === "enwiki").map(row => row.population), [null, 10, 30, 60, null]);
});

test("relative newcomer observations divide by the cumulative observed population of each edition", () => {
  const result = comparisonSeries(editions, {...state, mode: "relative"});
  assert.deepEqual(values(result, "enwiki"), [null, 100, 200 / 3, 50, null]);
  assert.deepEqual(values(result, "frwiki"), [100, 50, 50, null, 100 * 15 / 35]);
});

test("indexed newcomers have a common first positive year and retain null observations", () => {
  const result = comparisonSeries(editions, {...state, mode: "indexed"});
  assert.equal(result.baseline, 2010);
  assert.deepEqual(values(result, "enwiki"), [null, 100, 200, 300, null]);
  assert.deepEqual(values(result, "frwiki"), [100, 100, 200, null, 300]);
});

test("retention aligns the same first-edit cohort, excludes partial years and preserves gaps", () => {
  const result = comparisonSeries(editions, {...state, metric: "retention", mode: "relative"});
  assert.deepEqual(result.rows.map(row => row.x), [0, 1, 2, 3, 0, 1, 2, 3]);
  assert.deepEqual(values(result, "enwiki"), [100, 50, null, null]);
  assert.deepEqual(values(result, "frwiki"), [100, 40, 20, null]);
  const indexed = comparisonSeries(editions, {...state, metric: "retention", mode: "indexed"});
  assert.equal(indexed.baseline, 0);
  assert.deepEqual(values(indexed, "frwiki"), [100, 40, 20, null]);
});

test("a missing shared baseline produces no indexed points", () => {
  const result = comparisonSeries(editions, {...state, metric: "retention", mode: "indexed", cohort: 2009});
  assert.equal(result.baseline, null);
  assert.ok(result.rows.every(row => row.value === null));
  assert.deepEqual(comparisonSeries(editions, {...state, wikis: ["enwiki"]}).rows, []);
});

test("retention holds the original cohort denominator and treats missing and invalid observations as gaps", () => {
  const historical = {
    enwiki: {history: [
      ["2001", "2001", 1342, 1342],
      ["2001", "2002", 1342, 502],
      ["2001", "2003", 100, 100],
      ["2001", "2004", 1342, 0],
      ["2001", "2005", 1342, 0],
    ], activity: []},
    frwiki: {history: [
      ["2001", "2001", 2, 2],
      ["2001", "2002", 2, 2],
      ["2001", "2003", 2, 1],
      ["2001", "2005", 2, 0],
    ], activity: []},
  };
  const series = comparisonSeries(historical, {...state, metric: "retention", mode: "relative", cohort: 2001});
  assert.equal(series.cutoff, 2004);
  assert.deepEqual(values(series, "enwiki"), [100, 100 * 502 / 1342, null, 0]);
  assert.deepEqual(values(series, "frwiki"), [100, 100, 50, null]);
  assert.deepEqual(series.rows.filter(row => row.wiki === "enwiki").map(row => row.population), [1342, 1342, 1342, 1342]);
  assert.deepEqual(series.rows.filter(row => row.wiki === "frwiki").map(row => row.population), [2, 2, 2, 2]);
});
