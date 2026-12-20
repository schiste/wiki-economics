import {createBrowserCache} from "./browser-cache.js";
import {ALL_WIKIS, isAllWikis} from "./wiki-scope.js";

const DEFAULT_INDEX_URL = "/browser-data/index.json";
let decoderPromise;
const DEFAULT_MAX_DECODED_ROWS = 50_000;

/** The tool's static server sends raw files without HTTP gzip encoding. */
export async function compressedWasmResponse(compressedUrl, rawUrl, {
  fetchImpl = (...args) => fetch(...args),
  DecompressionStreamImpl = globalThis.DecompressionStream,
} = {}) {
  // Older browsers can initialize from the original vendored module.
  if (!DecompressionStreamImpl) return rawUrl;
  const response = await fetchImpl(compressedUrl);
  if (!response.ok || !response.body) {
    throw new Error(`Unable to load compressed Parquet decoder (${response.status})`);
  }
  return new Response(response.body.pipeThrough(new DecompressionStreamImpl("gzip")), {
    headers: {"Content-Type": "application/wasm"},
  });
}

function decoder() {
  if (!decoderPromise) {
    decoderPromise = Promise.all([
      import("npm:apache-arrow"),
      import("npm:parquet-wasm"),
      import("./parquet-decoder-asset.js").then(async ({compressedDecoder}) =>
        compressedWasmResponse(
          await compressedDecoder(),
          import.meta.resolve("npm:parquet-wasm/esm/parquet_wasm_bg.wasm"),
        )),
    ]).then(async ([Arrow, Parquet, module]) => {
      await Parquet.default({module_or_path: module});
      return {Arrow, Parquet};
    }).catch(error => {
      decoderPromise = undefined;
      throw error;
    });
  }
  return decoderPromise;
}

function arrowRowToObject(row) {
  const object = row.toJSON();
  for (const key in object) {
    if (typeof object[key] === "bigint") object[key] = Number(object[key]);
  }
  return object;
}

function validHash(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function validPartition(entry) {
  if (!entry || typeof entry.metric !== "string" || !/^[\w-]+$/.test(entry.metric)
      || typeof entry.wiki !== "string" || !/^[\w-]+$/.test(entry.wiki)
      || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0
      || !Number.isSafeInteger(entry.rows) || entry.rows <= 0
      || typeof entry.minimum_date !== "string" || !entry.minimum_date
      || typeof entry.maximum_date !== "string" || entry.maximum_date < entry.minimum_date
      || !validHash(entry.sha256) || !validHash(entry.artifact_receipt_sha256)) return false;
  const global = entry.scope === "global";
  if (global !== isAllWikis(entry.wiki) || (!global && entry.scope !== "wiki")) return false;
  if (global && (typeof entry.shard !== "string" || !/^[\w-]+$/.test(entry.shard))) return false;
  const stem = global ? "all-" + entry.shard : entry.wiki;
  return entry.file === "browser-data/" + entry.metric + "/" + stem + ".parquet";
}

function validateBrowserIndex(index) {
  if (index?.schema_version !== 3
      || !Number.isSafeInteger(index.cache_schema_version)
      || index.cache_schema_version <= 0
      || !validHash(index.generation)
      || index.license_spdx !== "MIT"
      || !Array.isArray(index.entries)
      || !index.entries.length
      || !index.entries.every(validPartition)) {
    throw new Error("Invalid browser data index");
  }
  return index;
}

export function selectBrowserEntries(index, metrics, wiki, {startPeriod, endPeriod, optionalMetrics = []} = {}) {
  const requested = new Set(Object.values(metrics));
  const optional = new Set(optionalMetrics);
  const all = isAllWikis(wiki);
  const selected = index.entries.filter(entry => requested.has(entry.metric)
    && (all
      ? entry.scope === "global" && entry.wiki === ALL_WIKIS
        && (!startPeriod || entry.maximum_date >= startPeriod)
        && (!endPeriod || entry.minimum_date <= endPeriod)
      : entry.scope === "wiki" && entry.wiki === wiki));
  const available = new Set(selected.map(entry => entry.metric));
  for (const metric of requested) {
    if (!available.has(metric) && !optional.has(metric)) {
      throw new Error(`Browser data index has no ${metric} partition for ${wiki}`);
    }
  }
  return selected.sort((left, right) => left.metric.localeCompare(right.metric)
    || left.wiki.localeCompare(right.wiki)
    || left.minimum_date.localeCompare(right.minimum_date) || left.file.localeCompare(right.file));
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function decodeParquet(buffer) {
  const {Arrow, Parquet} = await decoder();
  const table = Arrow.tableFromIPC(Parquet.readParquet(new Uint8Array(buffer)).intoIPCStream());
  return Array.from(table, arrowRowToObject);
}

function emitLoad(detail) {
  if (typeof document !== "undefined" && typeof CustomEvent !== "undefined") {
    document.dispatchEvent(new CustomEvent("wiki-econ:data-load", {detail}));
  }
}

export function makeRowsLoader(metrics, {
  indexUrl = DEFAULT_INDEX_URL,
  fetchImpl = (...args) => fetch(...args),
  cache = createBrowserCache(),
  decode = decodeParquet,
  now = () => performance.now(),
  optionalMetrics = [],
  maxDecodedRows = DEFAULT_MAX_DECODED_ROWS,
} = {}) {
  let indexPromise;
  let expiresAt = 0;
  const pending = new Map();
  let decoded;

  async function indexAndUrl() {
    if (!indexPromise || now() >= expiresAt) {
      expiresAt = Infinity;
      indexPromise = (async () => {
        const response = await fetchImpl(indexUrl, {cache: "no-cache"});
        if (!response.ok) throw new Error(`Unable to load browser data index (${response.status})`);
        return {index: validateBrowserIndex(await response.json()), url: response.url || indexUrl};
      })().then(result => {
        expiresAt = now() + 60_000;
        return result;
      }).catch(error => {
        indexPromise = undefined;
        throw error;
      });
    }
    return indexPromise;
  }

  return async function loadRows(wiki, range = {}) {
    const {index, url} = await indexAndUrl();
    const entries = selectBrowserEntries(index, metrics, wiki, {...range, optionalMetrics});
    const key = JSON.stringify([index.generation, index.cache_schema_version, wiki,
      entries.map(entry => [entry.file, entry.sha256])]);
    if (decoded?.key === key) {
      emitLoad({wiki, metrics: [...new Set(Object.values(metrics))].sort(), compressedBytes: 0,
        rows: decoded.rowCount, cacheHits: entries.length, decodedCacheHit: true, durationMs: 0});
      return decoded.output;
    }
    if (pending.has(key)) return pending.get(key);
    const task = (async () => {
      const started = performance.now();
      let cacheHits = 0;
      let compressedBytes = 0;
      const grouped = new Map(Object.values(metrics).map(metric => [metric, []]));
      async function loadPartition(entry) {
        let buffer = await cache.get(entry, index.cache_schema_version);
        if (buffer && buffer.byteLength === entry.bytes && await sha256Hex(buffer) === entry.sha256) {
          cacheHits += 1;
        } else {
          const response = await fetchImpl(new URL(`/${entry.file}`, url).href);
          if (!response.ok) throw new Error(`Unable to load ${entry.file} (${response.status})`);
          buffer = await response.arrayBuffer();
          if (buffer.byteLength !== entry.bytes || await sha256Hex(buffer) !== entry.sha256) {
            throw new Error(`Browser data integrity check failed for ${entry.file}`);
          }
          await cache.put(entry, index.cache_schema_version, buffer);
        }
        compressedBytes += entry.bytes;
        return {entry, buffer};
      }
      // Overlap two independent reads, then decode in shard order. Decoding
      // more than one Arrow table at a time multiplies peak heap usage.
      for (let offset = 0; offset < entries.length; offset += 2) {
        // Start loading the decoder alongside the first partition reads on
        // cold views. Await both together so failures propagate immediately.
        const [batch] = await Promise.all([
          Promise.all(entries.slice(offset, offset + 2).map(loadPartition)),
          offset === 0 && decode === decodeParquet ? decoder() : null,
        ]);
        for (const {entry, buffer} of batch) {
          const rows = await decode(buffer);
          const list = grouped.get(entry.metric);
          for (const row of rows) list.push(row);
        }
      }
      const output = Object.fromEntries(Object.entries(metrics).map(([name, metric]) => [name, grouped.get(metric)]));
      const rowCount = [...grouped.values()].reduce((total, rows) => total + rows.length, 0);
      // Keep at most one small decoded selection per dashboard loader. Wiki
      // detail partitions contain the whole available history, so date and
      // bucket changes normally reuse this exact authenticated data.
      if (rowCount <= maxDecodedRows) {
        for (const rows of grouped.values()) {
          for (const row of rows) Object.freeze(row);
          Object.freeze(rows);
        }
        decoded = {key, rowCount, output: Object.freeze(output)};
      } else {
        decoded = undefined;
      }
      emitLoad({wiki, metrics: [...new Set(Object.values(metrics))].sort(), compressedBytes,
        rows: rowCount, cacheHits, durationMs: performance.now() - started});
      return output;
    })();
    pending.set(key, task);
    try {
      return await task;
    } finally {
      pending.delete(key);
    }
  };
}
