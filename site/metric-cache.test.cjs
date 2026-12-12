const test = require("node:test");
const assert = require("node:assert/strict");
const {createMetricCache} = require("./metric-cache.cjs");

test("successive evictions preserve byte accounting and recent hits", async () => {
  const cache = createMetricCache(4, 1);
  const seen = [];
  const load = (key, size = 2) => cache.get(key, () => {
    seen.push(key);
    return Array(size).fill(key);
  });
  for (const key of ["a", "b", "a", "c", "d", "a", "c"]) await load(key);
  assert.deepEqual(seen, ["a", "b", "c", "d", "a", "c"]);
  await load("huge", 5);
  await load("huge", 5);
  await load("c");
  assert.deepEqual(seen.slice(-2), ["huge", "huge"]);
});

test("concurrent misses share one decode, propagate errors and retry", async () => {
  const cache = createMetricCache(10, 1);
  let calls = 0;
  const jobs = Array.from({length: 10}, () => cache.get("file", () => {
    calls++;
    throw new Error("read failed");
  }));
  for (const result of await Promise.allSettled(jobs)) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /read failed/);
  }
  assert.equal(calls, 1);
  assert.deepEqual(await cache.get("file", () => [1]), [1]);
  assert.deepEqual(await cache.get("new-version", () => [2]), [2]);
});
