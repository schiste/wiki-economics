import {IDBFactory} from "fake-indexeddb";
import test from "node:test";
import assert from "node:assert/strict";
import {createBrowserCache} from "../../site/src/components/browser-cache.js";

test("two tabs share a single byte ceiling, recency and schema invalidation", async () => {
  let clock = 0;
  const options = {indexedDBImpl: new IDBFactory(), maxBytes: 8, now: () => ++clock};
  const left = createBrowserCache(options);
  const right = createBrowserCache(options);
  const item = n => ({sha256: String(n), bytes: 4});
  const put = (cache, n, schema = 1) => cache.put(item(n), schema, new Uint8Array([n, 0, 0, 0]).buffer);
  const writes = Array.from({length: 10}, (_, n) => put(n % 2 ? left : right, n));
  assert.ok((await Promise.all(writes)).every(Boolean));
  assert.deepEqual(await left.stats(), {bytes: 8, entries: 2, maxBytes: 8});
  await put(left, 10);
  await put(right, 11);
  assert.equal(new Uint8Array(await left.get(item(10), 1))[0], 10);
  await put(right, 12);
  assert.equal(await left.get(item(11), 1), undefined);
  await put(left, 12, 2);
  assert.equal(await right.get(item(12), 1), undefined);
  assert.deepEqual(await right.stats(), {bytes: 4, entries: 1, maxBytes: 8});
});
