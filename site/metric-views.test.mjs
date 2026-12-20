import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import vm from "node:vm";

async function page(name) {
  return readFile(new URL(`./src/${name}.md`, import.meta.url), "utf8");
}

function cell(markdown, needle) {
  const match = [...markdown.matchAll(/```js\n([\s\S]*?)\n```/g)]
    .find(([, source]) => source.includes(needle));
  assert.ok(match, `missing cell for ${needle}`);
  return match[1];
}

test("edit variation reads the selected wiki from a separate reactive cell", async () => {
  const markdown = await page("edit-variation");
  const selection = cell(markdown, "const selected =");
  assert.doesNotMatch(selection, /view\(/);
  const defaults = {byWiki: [
    {wiki: "enwiki", summary: [{rows: 12}], topVariation: [{week_start: "2025-01-06"}, {week_start: "2026-03-02"}]},
    {wiki: "frwiki", summary: [{rows: 50}], topVariation: [{week_start: "2026-04-06"}]},
  ]};
  const source = `${selection}\n${cell(markdown, "const topVariation =")}\n; [summary.rows, topVariation.length]`;
  const result = (wiki, surgeYear) => Array.from(vm.runInNewContext(source, {defaults, wiki, surgeYear}));
  assert.deepEqual(result("enwiki", "all"), [12, 2]);
  assert.deepEqual(result("enwiki", "2026"), [12, 1]);
  assert.deepEqual(result("frwiki", "2025"), [50, 0]);
  assert.deepEqual(result("missingwiki", "all"), [null, 0]);
  assert.match(markdown, /rank: rankedSurges.indexOf\(row\) \+ 1/);
});

test("headline departure average excludes the last observed period", async () => {
  const markdown = await page("business");
  const source = cell(markdown, "const lastObservedPeriod").split("const totalEdits")[0] + "\navgChurnRate";
  const churnData = [{period: "2024", departure_rate: 0.3}, {period: "2025", departure_rate: 0.2}, {period: "2026", departure_rate: 1}];
  const result = vm.runInNewContext(source, {
    toPeriod: value => value.slice(0, 4), granularity: "year",
    rangeByWiki: new Map([["enwiki", {mx: "2026-11"}]]),
    wiki: "enwiki", maxMonth: "2026-11", churnData,
    d3: {mean: (rows, getter) => rows.length ? rows.reduce((v, row) => v + getter(row), 0) / rows.length : undefined},
  });
  assert.equal(result, 0.25);
});

test("signed net output is excluded from percentage shares", async () => {
  const markdown = await page("gdp");
  const source = cell(markdown, "const tierShareData") + "\ntierShareData";
  assert.deepEqual(Array.from(vm.runInNewContext(source, {tierMetric: "net_bytes", tiersAgg: []})), []);
});

test("patrol coverage has no fallback zero when the revision denominator is missing", async () => {
  const markdown = await page("patrol");
  const source = cell(markdown, "const latestCoverage") + "\n; [latestCoverage, latestAdjusted]";
  const result = vm.runInNewContext(source, {data: [], granularity: "year"});
  assert.deepEqual(Array.from(result), [null, null]);
});
