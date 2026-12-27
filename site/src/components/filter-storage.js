const FILTER_STATE_STORAGE_KEY = "wiki-econ.filters.v2";
// Version 1 kept the newest month as a fixed date, which later hid new months.
const DATED_FILTERS_KEY = "wiki-econ.filters.v1";

function withoutDates({startPeriod: _start, endPeriod: _end, rangeByWiki: _ranges, ...filters}) {
  return filters;
}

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
    if (raw || storageKey !== FILTER_STATE_STORAGE_KEY) return raw ? JSON.parse(raw) : null;
    const dated = storage.getItem(DATED_FILTERS_KEY);
    return dated ? withoutDates(JSON.parse(dated)) : null;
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
