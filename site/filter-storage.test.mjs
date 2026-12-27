import assert from "node:assert/strict";
import test from "node:test";
import {readPersistedFilters, writePersistedFilters} from "./src/components/filter-storage.js";

function useStorage(entries = {}) {
  const items = new Map(Object.entries(entries));
  Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
  }});
}

test("filters saved before this version keep everything except their dates", () => {
  useStorage({"wiki-econ.filters.v1": JSON.stringify({
    wiki: "cywiki", granularity: "month", startPeriod: "2003-07", endPeriod: "2026-10",
    rangeByWiki: {cywiki: {startPeriod: "2003-07", endPeriod: "2026-10"}},
  })});
  assert.deepEqual(readPersistedFilters(), {wiki: "cywiki", granularity: "month"});
  writePersistedFilters({wiki: "frwiki", endPeriod: "latest"});
  assert.deepEqual(readPersistedFilters(), {wiki: "frwiki", endPeriod: "latest"});
});

test("other stored lists are not mixed up with old filters", () => {
  useStorage({"wiki-econ.filters.v1": JSON.stringify({wiki: "cywiki"})});
  assert.equal(readPersistedFilters("saved-views"), null);
});
