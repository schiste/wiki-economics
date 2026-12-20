const FILTER_STATE_STORAGE_KEY = "wiki-econ.filters.v1";

function getFilterStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readPersistedFilters(storageKey = FILTER_STATE_STORAGE_KEY) {
  const storage = getFilterStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(storageKey);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function writePersistedFilters(state, storageKey = FILTER_STATE_STORAGE_KEY) {
  const storage = getFilterStorage();
  if (!storage) return false;
  try {
    storage.setItem(storageKey, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}
