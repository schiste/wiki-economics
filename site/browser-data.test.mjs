import test from "node:test";
import assert from "node:assert/strict";
import {makeRowsLoader} from "./src/components/browser-data.js";

const hash = "a".repeat(64);
const partition = {metric: "gdp", scope: "wiki", wiki: "nlwiki", file: "browser-data/gdp/nlwiki.parquet",
  sha256: hash, artifact_receipt_sha256: hash, rows: 1, bytes: 42, minimum_date: "2025-01", maximum_date: "2025-12"};
const index = entries => ({schema_version: 3, cache_schema_version: 1, generation: hash, license_spdx: "MIT", entries});
const response = entries => ({ok: true, url: "https://example.org/browser-data/index.json", json: async () => index(entries)});

test("reject malformed partition metadata before consulting the cache", async () => {
  let reads = 0;
  for (const patch of [{bytes: -1}, {rows: 1.5}, {sha256: []}, {metric: null}, {file: "//other.org/data"},
    {scope: "global"}, {maximum_date: "2020-01"}, {wiki: "../data"}]) {
    const load = makeRowsLoader({gdp: "gdp"}, {fetchImpl: async () => response([{...partition, ...patch}]),
      cache: {get() { reads++; }}});
    await assert.rejects(load("nlwiki"), /Invalid browser data index/);
  }
  assert.equal(reads, 0);
});
