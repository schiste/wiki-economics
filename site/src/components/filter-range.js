const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isValidPeriod(period) {
  return typeof period === "string" && PERIOD_RE.test(period);
}

export function normalizeRangeSelection(selection, range) {
  if (!range) return {startPeriod: "", endPeriod: ""};
  let startPeriod = isValidPeriod(selection?.startPeriod) ? selection.startPeriod : range.mn;
  let endPeriod = isValidPeriod(selection?.endPeriod) ? selection.endPeriod : range.mx;
  if (range.mn && startPeriod < range.mn) startPeriod = range.mn;
  if (range.mx && startPeriod > range.mx) startPeriod = range.mx;
  if (range.mn && endPeriod < range.mn) endPeriod = range.mn;
  if (range.mx && endPeriod > range.mx) endPeriod = range.mx;
  if (startPeriod && endPeriod && startPeriod > endPeriod) {
    startPeriod = range.mn;
    endPeriod = range.mx;
  }
  return {startPeriod, endPeriod};
}

/**
 * Remember an edge of the available history as "first" or "latest", so that
 * saved filters and links keep following the data when a month is added.
 * normalizeRangeSelection reads both words back as the current edge.
 */
export function openRange({startPeriod, endPeriod}, range) {
  return {
    startPeriod: startPeriod === range?.mn ? "first" : startPeriod,
    endPeriod: endPeriod === range?.mx ? "latest" : endPeriod,
  };
}
