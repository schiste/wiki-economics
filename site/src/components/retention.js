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
