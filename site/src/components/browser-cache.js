export const DEFAULT_CACHE_MAX_BYTES = 96 * 1024 * 1024;
const DATABASE_NAME = "wiki-econ-browser-data";
const DATABASE_VERSION = 2;
const METADATA = "metadata";
const STORE_NAME = "partitions";

export function cacheKey(cacheSchemaVersion, entry) {
  return `${cacheSchemaVersion}:${entry.sha256}`;
}

export function planCacheWrite(records, incoming, maxBytes, cacheSchemaVersion) {
  if (incoming.bytes > maxBytes) return {cacheable: false, deleteKeys: []};
  const stale = records.filter(record => record.cacheSchemaVersion !== cacheSchemaVersion);
  const current = records
    .filter(record => record.cacheSchemaVersion === cacheSchemaVersion && record.key !== incoming.key)
    .sort((left, right) => left.lastAccess - right.lastAccess || left.key.localeCompare(right.key));
  let retainedBytes = current.reduce((total, record) => total + record.bytes, 0);
  const deleteKeys = stale.map(record => record.key);
  for (const victim of current) {
    if (retainedBytes + incoming.bytes <= maxBytes) break;
    retainedBytes -= victim.bytes;
    deleteKeys.push(victim.key);
  }
  return {cacheable: true, deleteKeys: [...new Set(deleteKeys)].sort()};
}

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error || new Error("IndexedDB transaction aborted"));
  });
}

export function createBrowserCache({
  indexedDBImpl,
  maxBytes = DEFAULT_CACHE_MAX_BYTES,
  now = () => Date.now(),
} = {}) {
  let databasePromise;

  function open() {
    if (databasePromise) return databasePromise;
    databasePromise = new Promise(resolve => {
      let request;
      let blocked = false;
      try {
        request = (indexedDBImpl ?? globalThis.indexedDB).open(DATABASE_NAME, DATABASE_VERSION);
      } catch {
        return resolve(null);
      }
      request.onupgradeneeded = () => {
        const database = request.result;
        if (database.objectStoreNames.contains(STORE_NAME)) database.deleteObjectStore(STORE_NAME);
        // Version 1 was a disposable cache of immutable public files.
        database.createObjectStore(STORE_NAME);
        database.createObjectStore(METADATA, {keyPath: "key"});
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) return db.close();
        db.onclose = () => { databasePromise = undefined; };
        db.onversionchange = () => {
          db.close();
          databasePromise = undefined;
        };
        resolve(db);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => {
        blocked = true;
        resolve(null);
      };
    });
    return databasePromise;
  }

  async function get(entry, cacheSchemaVersion) {
    try {
      const database = await open();
      if (!database) return undefined;
      const key = cacheKey(cacheSchemaVersion, entry);
      const tx = database.transaction([METADATA, STORE_NAME], "readwrite");
      const meta = tx.objectStore(METADATA);
      const lookup = meta.get(key);
      const payload = tx.objectStore(STORE_NAME).get(key);
      lookup.onsuccess = () => {
        if (lookup.result) meta.put({...lookup.result, lastAccess: now()});
      };
      await transactionDone(tx);
      if (lookup.result?.bytes !== entry.bytes || payload.result?.byteLength !== entry.bytes) return undefined;
      return payload.result;
    } catch {
      return undefined;
    }
  }

  async function put(entry, cacheSchemaVersion, payload) {
    try {
      if (payload.byteLength !== entry.bytes || entry.bytes > maxBytes) return false;
      const database = await open();
      if (!database) return false;
      const key = cacheKey(cacheSchemaVersion, entry);
      // Serialize planning and writes across tabs. Only small metadata rows
      // are scanned, even when the payload store is at its byte ceiling.
      const tx = database.transaction([METADATA, STORE_NAME], "readwrite");
      const meta = tx.objectStore(METADATA);
      const store = tx.objectStore(STORE_NAME);
      const existing = meta.getAll();
      existing.onsuccess = () => {
        const plan = planCacheWrite(existing.result, {key, bytes: entry.bytes}, maxBytes, cacheSchemaVersion);
        for (const staleKey of plan.deleteKeys) {
          store.delete(staleKey);
          meta.delete(staleKey);
        }
        store.put(payload, key);
        meta.put({key, cacheSchemaVersion, bytes: entry.bytes, lastAccess: now()});
      };
      await transactionDone(tx);
      return true;
    } catch {
      return false;
    }
  }

  async function stats() {
    try {
      const database = await open();
      if (!database) return {entries: 0, bytes: 0, maxBytes};
      const records = await requestValue(database.transaction(METADATA, "readonly").objectStore(METADATA).getAll());
      return {entries: records.length, bytes: records.reduce((total, record) => total + record.bytes, 0), maxBytes};
    } catch {
      return {entries: 0, bytes: 0, maxBytes};
    }
  }

  return {get, put, stats, maxBytes};
}
