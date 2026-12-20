import {activityTierLabels} from "./activity-tiers.js";
import {aggregateCohorts} from "./wiki-scope.js";

export const COHORT_ACTIVITY_TIERS = Object.freeze([
  "0 edits",
  ...activityTierLabels("year"),
]);

export function editionCohorts(editions, wiki) {
  const edition = editions[wiki];
  if (!edition) throw new Error("Missing cohort data for " + wiki);
  return {
    cohortData: aggregateCohorts(edition.history.map(([cohort_year, year, initial_editors, survived_editors]) =>
      ({cohort_year, year, initial_editors, survived_editors}))),
    cohortActivityData: edition.activity.map(([cohort_year, activity_year, tier, editors]) =>
      ({cohort_year, activity_year, activity_tier: COHORT_ACTIVITY_TIERS[tier], editors})),
  };
}

/** Use the first observed year of each cohort to show the full population. */
export function allEditorCohortDistribution(rows) {
  const counts = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const cohort = String(row.cohort_year ?? "");
    if (!cohort || String(row.year ?? "") !== cohort) continue;
    const count = Number(row.initial_editors);
    if (!Number.isSafeInteger(count) || count <= 0) continue;
    counts.set(cohort, (counts.get(cohort) ?? 0) + count);
  }

  const total = Array.from(counts.values()).reduce((sum, count) => sum + count, 0);
  return Array.from(counts, ([cohort_year, editors]) => ({
    cohort_year,
    all_editors: editors,
    editors,
    dropped_editors: 0,
    share: total > 0 ? editors / total : 0,
  })).sort((left, right) => Number(left.cohort_year) - Number(right.cohort_year));
}

/**
 * Summarize the current published-year cohort counts after activity-tier filtering.
 * Editors outside the selected buckets remain in `all_editors` and are counted
 * as dropped; this keeps the denominator visible while the selected distribution
 * is recalculated.
 */
export function summarizeCohortActivity(rows, selectedTiers = COHORT_ACTIVITY_TIERS) {
  const selected = selectedTiers == null ? null : new Set(selectedTiers);
  const cohorts = new Map();
  let activityYear = null;
  let allEditors = 0;
  let selectedEditors = 0;

  for (const row of Array.isArray(rows) ? rows : []) {
    const cohort = String(row.cohort_year ?? "");
    const tier = String(row.activity_tier ?? "");
    const count = Number(row.editors);
    if (!cohort || !Number.isSafeInteger(count) || count < 0) continue;

    const year = String(row.activity_year ?? "");
    if (year && (!activityYear || year > activityYear)) activityYear = year;

    let entry = cohorts.get(cohort);
    if (!entry) {
      entry = {cohort_year: cohort, all_editors: 0, editors: 0};
      cohorts.set(cohort, entry);
    }
    entry.all_editors += count;
    allEditors += count;
    if (selected === null || selected.has(tier)) {
      entry.editors += count;
      selectedEditors += count;
    }
  }

  const distribution = Array.from(cohorts.values())
    .sort((left, right) => Number(left.cohort_year) - Number(right.cohort_year))
    .map(row => ({
      ...row,
      dropped_editors: row.all_editors - row.editors,
      share: selectedEditors > 0 ? row.editors / selectedEditors : 0,
    }));

  return {
    activity_year: activityYear,
    all_editors: allEditors,
    editors: selectedEditors,
    dropped_editors: allEditors - selectedEditors,
    cohorts: distribution,
  };
}

/** Align observed cells only. A cohort's first calendar year is the baseline. */
export function retentionGrid(heatmap, byAge) {
  const cells = byAge ? heatmap.filter(row => row.years_since > 0) : heatmap;
  const column = byAge ? "years_since" : "year";
  const years = [...new Set(cells.map(row => row[column]))].sort((a, b) => a - b);
  return {cells, column, domain: ["n=", ...years]};
}


export const RETENTION_BENCHMARK_YEARS = Object.freeze([1, 3, 5, 10]);

/** Compare observed follow-up periods, retaining both gaps and cutoff status. */
export function cohortRetentionComparison(rows, cohortYears, ages = RETENTION_BENCHMARK_YEARS) {
  const selected = new Set(cohortYears);
  const curves = rows.filter(row => selected.has(row.cohort_year))
    .sort((a, b) => Number(a.cohort_year) - Number(b.cohort_year) || a.years_since - b.years_since);
  const byCohort = new Map();
  for (const row of curves) {
    if (!byCohort.has(row.cohort_year)) byCohort.set(row.cohort_year, new Map());
    byCohort.get(row.cohort_year).set(row.years_since, row);
  }
  const benchmarks = Array.from(byCohort, ([cohort_year, observations]) => ({
    cohort_year,
    initial_editors: observations.values().next().value.initial_editors,
    years: Object.fromEntries(ages.map(age => [age, observations.get(age) ?? null])),
  }));
  return {curves, benchmarks};
}

export function representativeCohortYears(years, count = 4) {
  const sorted = [...new Set(years)].sort((a, b) => Number(a) - Number(b));
  if (sorted.length <= count) return sorted;
  return Array.from({length: count}, (_, i) =>
    sorted[Math.round(i * (sorted.length - 1) / (count - 1))]);
}
