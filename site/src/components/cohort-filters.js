import {filterSummary} from "./filter-summary.js";
import {html} from "npm:htl@1.0.0";
import {COHORT_ACTIVITY_TIERS} from "./cohorts.js";
import {editionName, readUrlFilters, writeUrlFilters, createWikiPicker, bucketActions} from "./filters.js";

const extraKeys = ["activityTiers"];

/** A wiki and annual activity filter with no unrelated date-range controls. */
export function createCohortFilterBar({wikis, defaultWiki}) {
  const shared = readUrlFilters(extraKeys);
  const requested = shared?.extra?.activityTiers;
  // A missing or malformed selection defaults to all. An explicit empty list means Clear all.
  const tiers = requested?.every(tier => COHORT_ACTIVITY_TIERS.includes(tier))
    ? requested : COHORT_ACTIVITY_TIERS;
  const wiki = wikis.includes(shared?.wiki) ? shared.wiki : defaultWiki;
  const wikiInput = createWikiPicker(wikis, wiki);
  const boxes = COHORT_ACTIVITY_TIERS.map(tier =>
    html`<input type="checkbox" value=${tier} checked=${tiers.includes(tier)}>`);
  const tierInput = html`<form class="cohort-buckets" aria-label="Annual edit count">
    <label>Edits in the latest year</label>
    <div>${boxes.map(box => html`<label>${box}${box.value}</label>`)}</div>
  </form>`;
  Object.defineProperty(tierInput, "value", {
    get: () => boxes.filter(box => box.checked).map(box => box.value),
  });
  bucketActions(tierInput, COHORT_ACTIVITY_TIERS, false);
  const selectionSummary = html`<span class="cohort-filter-selection" role="status"></span>`;
  const selectAll = html`<button type="button">Select all</button>`;
  const clearAll = html`<button type="button">Clear all</button>`;
  const actions = html`<span class="cohort-filter-actions" role="group" aria-label="Edit bucket actions">${selectAll}${clearAll}</span>`;
  const container = html`<div class="filters-bar cohort-filters">
    <div class="filter-fields filters-row">${wikiInput}${actions}${tierInput}</div>
    ${filterSummary(selectionSummary)}
  </div>`;

  function syncSelection() {
    const selected = tierInput.value;
    const count = selected.length;
    const params = new URLSearchParams(location.search);
    // Keep the all-editors link short and preserve unrelated query parameters.
    params.delete("activityTiers");
    writeUrlFilters({
      wiki: wikiInput.value,
      activityTiers: count === boxes.length ? undefined : selected,
    }, extraKeys, params);
    const scope = count === boxes.length ? "all edit counts" : count ? selected.join(", ") + " in the latest year" : "no edit buckets selected";
    selectionSummary.textContent = `Showing ${editionName(wikiInput.value)} · ${scope}`;
  }
  wikiInput.addEventListener("input", syncSelection);
  tierInput.addEventListener("input", syncSelection);
  for (const [button, selected] of [[selectAll, true], [clearAll, false]]) {
    button.addEventListener("click", () => {
      for (const box of boxes) box.checked = selected;
      tierInput.dispatchEvent(new Event("input", {bubbles: true}));
    });
  }
  syncSelection();
  return {container, wikiInput, tierInput};
}
