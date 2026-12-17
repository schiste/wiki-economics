import {activityTierLabels} from "./activity-tiers.js";

export const COHORT_ACTIVITY_TIERS = Object.freeze([
  "0 edits",
  ...activityTierLabels("year"),
]);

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
