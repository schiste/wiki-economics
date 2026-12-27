import assert from "node:assert/strict";
import test from "node:test";
import {normalizeRangeSelection, openRange} from "./src/components/filter-range.js";

const november = {mn: "2003-07", mx: "2026-11"};
const december = {mn: "2003-07", mx: "2026-12"};

test("a view up to the newest month follows the data when a month is added", () => {
  const stored = openRange({startPeriod: "2020-01", endPeriod: "2026-11"}, november);
  assert.deepEqual(stored, {startPeriod: "2020-01", endPeriod: "latest"});
  assert.deepEqual(normalizeRangeSelection(stored, december), {startPeriod: "2020-01", endPeriod: "2026-12"});
});

test("the whole history stays the whole history", () => {
  const stored = openRange({startPeriod: "2003-07", endPeriod: "2026-11"}, november);
  assert.deepEqual(normalizeRangeSelection(stored, december), {startPeriod: "2003-07", endPeriod: "2026-12"});
});

test("a chosen end month stays as chosen", () => {
  const stored = openRange({startPeriod: "2010-01", endPeriod: "2019-12"}, november);
  assert.deepEqual(normalizeRangeSelection(stored, december), {startPeriod: "2010-01", endPeriod: "2019-12"});
});
