import {allEditorCohortDistribution, editionCohorts} from "./cohorts.js";

const COMPARE_METRICS = Object.freeze(["newcomers", "retention"]);
const COMPARE_MODES = Object.freeze(["absolute", "relative", "indexed"]);

export function comparisonYears(editions, wikis) {
  return [...new Set(wikis.flatMap(wiki =>
    editions[wiki].history.map(row => Number(row[0]))))]
    .filter(Number.isInteger)
    .sort((left, right) => left - right);
}

/** Restore the shared comparison, with a default of two available editions. */
export function readComparison(search, wikis, years) {
  const params = new URLSearchParams(search);
  const preferred = [params.get("wiki"), "enwiki", "frwiki", ...wikis]
    .filter(wiki => wikis.includes(wiki));
  const defaults = [...new Set(preferred)].slice(0, 2);
  const requested = params.get("wikis");
  const valid = [...new Set((requested ?? "").split(","))]
    .filter(wiki => wikis.includes(wiki)).slice(0, 5);
  const requestedYear = Number(params.get("cohort"));
  const lastYear = years.at(-1);
  const defaultYear = years.filter(year => year <= lastYear - 5).at(-1) ?? years[0];
  return {
    wikis: requested === "" ? [] : valid.length ? valid : defaults,
    metric: COMPARE_METRICS.includes(params.get("metric")) ? params.get("metric") : "newcomers",
    mode: COMPARE_MODES.includes(params.get("mode")) ? params.get("mode") : "absolute",
    cohort: years.includes(requestedYear) ? requestedYear : defaultYear,
  };
}

export function comparisonURL(href, selection) {
  const url = new URL(href);
  url.searchParams.delete("wiki");
  url.searchParams.set("wikis", selection.wikis.join(","));
  url.searchParams.set("metric", selection.metric);
  url.searchParams.set("mode", selection.mode);
  if (selection.cohort !== undefined) url.searchParams.set("cohort", String(selection.cohort));
  return url;
}

/**
 * Construct comparable annual observations. The latest observed year of
 * every edition is treated as potentially partial, so the common interval
 * ends before the earliest of those years. Missing years remain gaps.
 */
export function comparisonSeries(editions, selection) {
  const {wikis, metric, mode, cohort} = selection;
  if (wikis.length < 2 || wikis.length > 5) return {rows: [], baseline: null, cutoff: null};

  const series = wikis.map(wiki => {
    const {cohortData} = editionCohorts(editions, wiki);
    const distribution = allEditorCohortDistribution(cohortData);
    return {
      wiki,
      history: cohortData,
      distribution,
      first: Math.min(...distribution.map(row => Number(row.cohort_year))),
      last: Math.max(...cohortData.map(row => Number(row.year))),
    };
  });

  const cutoff = Math.min(...series.map(entry => entry.last)) - 1;
  const start = metric === "retention" ? cohort : Math.max(...series.map(entry => entry.first));
  if (!Number.isFinite(cutoff) || !Number.isInteger(start) || start > cutoff) {
    return {rows: [], baseline: null, cutoff: null};
  }
  const years = Array.from({length: cutoff - start + 1}, (_, index) => start + index);

  const rawRows = series.flatMap(({wiki, history, distribution}) => {
    if (metric === "retention") {
      const byYear = new Map(history.filter(row => Number(row.cohort_year) === cohort)
        .map(row => [Number(row.year), row]));
      const entry = byYear.get(cohort);
      // The first-edit year is the original cohort. Use its size as the
      // fixed denominator, even when a follow-up year is unavailable.
      const population = Number.isSafeInteger(entry?.initial_editors)
        && entry.initial_editors > 0
        && entry.initial_editors === entry.survived_editors
        ? entry.initial_editors : null;
      return years.map(year => {
        const observed = byYear.get(year);
        const observedCount = observed?.survived_editors;
        const valid = population !== null
          && observed?.initial_editors === population
          && Number.isSafeInteger(observedCount)
          && observedCount >= 0
          && observedCount <= population;
        return {
          wiki, year, cohort_year: cohort, x: year - cohort,
          editors: valid ? observedCount : null,
          population,
        };
      });
    }
    const byYear = new Map(distribution.map(row => [Number(row.cohort_year), row.editors]));
    let population = distribution
      .filter(row => Number(row.cohort_year) < start)
      .reduce((total, row) => total + row.editors, 0);
    return years.map(year => {
      const editors = byYear.get(year) ?? null;
      population += editors ?? 0;
      return {wiki, year, x: year, editors, population};
    });
  });

  const baseline = mode === "indexed"
    ? years.find(year => series.every(({wiki}) => rawRows.some(row =>
      row.wiki === wiki && row.year === year && row.editors > 0))) ?? null
    : null;
  const baselineEditors = new Map(rawRows.filter(row => row.year === baseline)
    .map(row => [row.wiki, row.editors]));

  const rows = rawRows.map(row => ({
    ...row,
    value: row.editors === null ? null
      : mode === "relative" ? (row.population > 0 ? 100 * row.editors / row.population : null)
      : mode === "indexed" ? (baseline === null ? null : 100 * row.editors / baselineEditors.get(row.wiki))
      : row.editors,
  }));
  return {rows, baseline: baseline === null ? null : metric === "retention" ? baseline - cohort : baseline, cutoff};
}
