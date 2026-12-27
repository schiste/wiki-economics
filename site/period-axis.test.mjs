import assert from "node:assert/strict";
import {readFileSync, readdirSync} from "node:fs";
import test from "node:test";
import {periodAxis} from "./src/components/period-axis.js";

const months = (from, to) => Array.from({length: (to - from + 1) * 12}, (_, i) =>
  `${from + Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, "0")}`);

test("a long monthly range names each year once, at its first month", () => {
  const axis = periodAxis(months(2001, 2026).slice(8))(1100);
  assert.equal(axis.ticks[0], "2002-01");
  assert.equal(axis.ticks.length, 25);
  assert.equal(axis.tickFormat("2014-01"), "2014");
  assert.equal(axis.label, null);
});

test("labels fit the width of the chart", () => {
  for (const width of [320, 640, 1100]) {
    for (const periods of [months(2001, 2026), months(2025, 2026), months(2001, 2026).map(d => d.slice(0, 4))]) {
      const {ticks, tickFormat = String} = periodAxis(periods)(width);
      assert.ok(ticks.length > 0);
      const text = ticks.reduce((sum, tick) => sum + tickFormat(tick).length * 7, 0);
      assert.ok(text < width, `${ticks.length} labels do not fit ${width}px`);
    }
  }
});

test("a short range names every period, and quarters fall back to years", () => {
  assert.deepEqual(periodAxis(["2026-02", "2026-01", "2026-02"])(700).ticks, ["2026-01", "2026-02"]);
  const quarters = Array.from({length: 80}, (_, i) => `${2005 + Math.floor(i / 4)}-Q${i % 4 + 1}`);
  assert.equal(periodAxis(quarters)(900).ticks[1], "2006-Q1");
  assert.deepEqual(periodAxis([])(700).ticks, []);
});

test("no chart uses an axis option that the chart library ignores", () => {
  const pages = readdirSync(new URL("./src/", import.meta.url)).filter(file => file.endsWith(".md"));
  for (const page of pages) {
    assert.doesNotMatch(readFileSync(new URL(`./src/${page}`, import.meta.url), "utf8"), /tickFilter/, page);
  }
});
