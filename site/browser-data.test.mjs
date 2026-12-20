import test from "node:test";
import assert from "node:assert/strict";
import {compressedWasmResponse} from "./src/components/decoder-response.js";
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

import {createHash} from "node:crypto";
const buffer = n => new Uint8Array([n]).buffer;
const shard = n => ({...partition, wiki: "all", scope: "global", shard: String(n),
  file: "browser-data/gdp/all-" + n + ".parquet", bytes: 1,
  sha256: createHash("sha256").update(new Uint8Array(buffer(n))).digest("hex")});
const emptyCache = {get: async () => undefined, put: async () => true};

test("optional activity partitions may be absent while cohort history remains loadable", async () => {
  const cohortPartition = {...partition, metric: "labor_cohorts", wiki: "nlwiki",
    file: "browser-data/labor_cohorts/nlwiki.parquet", bytes: 1, minimum_date: "2020", maximum_date: "2026",
    sha256: createHash("sha256").update(new Uint8Array(buffer(7))).digest("hex")};
  const load = makeRowsLoader({cohorts: "labor_cohorts", activity: "labor_cohort_activity"}, {
    optionalMetrics: ["labor_cohort_activity"],
    cache: emptyCache,
    decode: async () => [{cohort_year: "2020"}],
    fetchImpl: async url => url.endsWith("index.json")
      ? response([cohortPartition])
      : {ok: true, arrayBuffer: async () => buffer(7)},
  });

  assert.deepEqual(await load("nlwiki"), {
    cohorts: [{cohort_year: "2020"}],
    activity: [],
  });
});

test("overlap reads, coalesce requests and preserve order across reversed completion", async () => {
  const starts = [];
  const release = [];
  const load = makeRowsLoader({gdp: "gdp"}, {
    cache: emptyCache,
    decode: async bytes => [new Uint8Array(bytes)[0]],
    fetchImpl: async url => {
      if (url.endsWith("index.json")) return response([shard(2), shard(1)]);
      starts.push(performance.now());
      const n = Number(url.match(/all-(\d+)/)[1]);
      return new Promise(resolve => {
        release[n] = () => resolve({ok: true, arrayBuffer: async () => buffer(n)});
      });
    },
  });
  const result = Promise.all([load("all"), load("all")]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] < 15);
  release[2]();
  release[1]();
  assert.deepEqual(await result, [{gdp: [1, 2]}, {gdp: [1, 2]}]);
});

test("index errors are retried and stale cached bytes are replaced", async () => {
  let clock = 0;
  let indexReads = 0;
  let transfers = 0;
  const load = makeRowsLoader({gdp: "gdp"}, {
    now: () => clock,
    maxDecodedRows: 0,
    cache: {...emptyCache, get: async () => buffer(9)},
    decode: async bytes => [new Uint8Array(bytes)[0]],
    fetchImpl: async url => {
      if (url.endsWith("index.json")) return ++indexReads === 1 ? {ok: false, status: 503} : response([shard(1)]);
      transfers++;
      return {ok: true, arrayBuffer: async () => buffer(1)};
    },
  });
  await assert.rejects(load("all"), /503/);
  assert.deepEqual(await load("all"), {gdp: [1]});
  await load("all");
  assert.equal(indexReads, 2);
  clock += 60_001;
  await load("all");
  assert.equal(indexReads, 3);
  assert.equal(transfers, 3);
});

test("decoded selections reuse immutable rows, including after index refresh with unchanged content", async () => {
  let indexReads = 0;
  let transfers = 0;
  let decodes = 0;
  let clock = 0;
  let revision = hash;
  const entry = {...shard(1), scope: "wiki", wiki: "nlwiki", file: "browser-data/gdp/nlwiki.parquet"};
  const load = makeRowsLoader({gdp: "gdp"}, {
    now: () => clock,
    cache: emptyCache,
    decode: async bytes => {
      decodes++;
      return [{value: new Uint8Array(bytes)[0]}];
    },
    fetchImpl: async url => {
      if (url.endsWith("index.json")) {
        indexReads++;
        return {...response([entry]), json: async () => ({...index([entry]), generation: revision})};
      }
      transfers++;
      return {ok: true, arrayBuffer: async () => buffer(1)};
    },
  });
  const first = await load("nlwiki");
  const second = await load("nlwiki", {startPeriod: "2025-03", endPeriod: "2025-07"});
  assert.strictEqual(second, first);
  assert.throws(() => first.gdp[0].value = 9, TypeError);
  clock += 60_001;
  assert.strictEqual(await load("nlwiki"), first);
  assert.equal(indexReads, 2);
  assert.equal(transfers, 1);
  assert.equal(decodes, 1);
  clock += 60_001;
  revision = "f".repeat(64);
  assert.notStrictEqual(await load("nlwiki"), first);
  assert.equal(transfers, 2);
  assert.equal(decodes, 2);
});

test("oversized decoded outputs are not retained", async () => {
  let decodes = 0;
  const load = makeRowsLoader({gdp: "gdp"}, {
    cache: emptyCache,
    maxDecodedRows: 1,
    decode: async () => { decodes++; return [{value: 1}, {value: 2}]; },
    fetchImpl: async url => url.endsWith("index.json")
      ? response([shard(1)])
      : {ok: true, arrayBuffer: async () => buffer(1)},
  });
  await load("all");
  await load("all");
  assert.equal(decodes, 2);
});

test("compressed decoder is byte-identical to the pinned original and cuts download by at least 60%", async () => {
  const {readFile} = await import("node:fs/promises");
  const {gunzipSync} = await import("node:zlib");
  const compressed = await readFile(new URL("./src/components/parquet-decoder.wasm.gz", import.meta.url));
  const raw = await readFile(new URL("./vendor/observable-cache/_npm/parquet-wasm@0.7.2/esm/parquet_wasm_bg.wasm", import.meta.url));
  assert.ok(compressed.byteLength / raw.byteLength < 0.4);
  assert.deepEqual(gunzipSync(compressed), raw);
  const streamed = await compressedWasmResponse("https://example.org/decoder.gz", "https://example.org/decoder.wasm", {
    fetchImpl: async () => new Response(compressed),
  });
  assert.equal(streamed.headers.get("Content-Type"), "application/wasm");
  assert.deepEqual(Buffer.from(await streamed.arrayBuffer()), raw);
  assert.equal(await compressedWasmResponse("https://example.org/decoder.gz", "https://example.org/decoder.wasm", {
    DecompressionStreamImpl: null,
    fetchImpl: async () => assert.fail("unsupported browsers should use raw asset"),
  }), "https://example.org/decoder.wasm");
});
