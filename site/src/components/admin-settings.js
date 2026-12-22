import {html} from "npm:htl@1.0.0";
import {formatCount} from "./admin-console.js";

const SIZES = [["small", "Small"], ["medium_large", "Medium or large"], ["isolated", "Very large, runs alone"]];
const DATASETS = {
  business_funnel: "Newcomer milestones", gdp: "Content production", gdp_activity_tiers: "Production by activity",
  gdp_user_type_share: "Production by editor type", inequality: "Edit distribution", labor_churn: "Arrivals and departures",
  labor_cohort_activity: "Cohort activity", labor_cohorts: "Editor cohorts", labor_monthly: "Monthly editors",
  page_weekly_edits: "Weekly page edits", patrol: "Patrol",
};

export function datasetName(id) {
  return DATASETS[id] ?? id.replaceAll("_", " ").replace(/^./, letter => letter.toUpperCase());
}

/** Update settings of one language. `values()` returns only what the server accepts. */
export function settingsFields(wiki, lifecycle, contract, {approving = false} = {}) {
  const entry = lifecycle ?? {};
  const refresh = html`<select name="refresh"><option value="scheduled">Automatic, every month</option><option value="manual">Only when I ask</option></select>`;
  const size = html`<select name="size">${SIZES.map(([value, label]) => html`<option value=${value}>${label}</option>`)}</select>`;
  size.value = entry.fleet_resource_class ?? "medium_large";
  const days = html`<input name="days" type="number" min="1" max="365" step="1" required value=${entry.freshness_sla_days ?? 14}>`;
  const datasets = contract?.datasets ?? {};
  const floors = Object.entries(datasets).sort(([a], [b]) => datasetName(a).localeCompare(datasetName(b))).map(([id, rule]) => {
    const own = rule.minimum_rows_by_wiki?.[wiki] ?? null;
    const input = html`<input type="number" min="1" step="1" name=${`minimum-${id}`} placeholder=${formatCount(rule.minimum_rows_per_wiki)} value=${own ?? ""}>`;
    return {id, own, input};
  });
  const reviewed = html`<input type="checkbox" name="reviewed" required>`;
  const fields = html`<div class="admin-settings">
    ${approving ? html`<label class="admin-field">Updates ${refresh}</label>` : null}
    <label class="admin-field">Job size ${size}</label>
    <label class="admin-field">Warn me when data is older than (days) ${days}</label>
    <details data-key="minimums" open=${approving}><summary>Smallest acceptable result</summary>
      <p>Publishing stops if a statistic has fewer rows than this. Leave a field empty to use the usual minimum, shown in grey.</p>
      <div class="admin-minimums">${floors.map(({id, input}) => html`<label class="admin-field">${datasetName(id)} ${input}</label>`)}</div>
      ${approving ? html`<label class="admin-check">${reviewed} I have checked these minimums</label>` : null}
    </details>
  </div>`;

  function values() {
    const minimums = {};
    for (const {id, own, input} of floors) {
      const next = input.value.trim() === "" ? null : Number(input.value);
      if (next !== own) minimums[id] = next;
    }
    return {
      ...(approving ? {refresh: refresh.value} : {}),
      resourceClass: size.value,
      freshnessSlaDays: Number(days.value),
      ...(Object.keys(minimums).length ? {minimumRowsByDataset: minimums} : {}),
    };
  }
  return {fields, values};
}
