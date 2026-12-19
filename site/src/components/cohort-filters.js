import * as Inputs from "npm:@observablehq/inputs";
import {html} from "npm:htl@1.0.0";
import {COHORT_ACTIVITY_TIERS} from "./cohorts.js";

/** A wiki and annual activity filter with no unrelated date-range controls. */
export function createCohortFilterBar({wikis, defaultWiki}) {
  const wikiInput = Inputs.select(wikis, {
    label: "Wiki",
    value: wikis.includes(defaultWiki) ? defaultWiki : wikis[0],
    format: wiki => wiki.replace(/wiki$/, ""),
  });
  const boxes = COHORT_ACTIVITY_TIERS.map(tier =>
    html`<input type="checkbox" value=${tier} checked>`);
  const tierInput = html`<form class="cohort-buckets" aria-label="Annual edit count">
    <label>Edit count buckets</label>
    <div>${boxes.map(box => html`<label>${box}${box.value}</label>`)}</div>
  </form>`;
  Object.defineProperty(tierInput, "value", {
    get: () => boxes.filter(box => box.checked).map(box => box.value),
  });
  const selectionSummary = html`<span class="cohort-filter-selection" role="status"></span>`;
  const selectAll = html`<button type="button">Select all</button>`;
  const clearAll = html`<button type="button">Clear all</button>`;
  const actions = html`<span class="cohort-filter-actions" role="group" aria-label="Edit bucket actions">${selectAll}${clearAll}</span>`;
  const container = html`<div class="filters-bar cohort-filters">
    <div class="filters-row">${wikiInput}${actions}${tierInput}</div>
    <p class="filter-desc">${selectionSummary}</p>
  </div>`;

  function updateSummary() {
    const count = tierInput.value.length;
    selectionSummary.textContent = `${count} of ${boxes.length} edit buckets selected`;
  }
  tierInput.addEventListener("input", updateSummary);
  for (const [button, selected] of [[selectAll, true], [clearAll, false]]) {
    button.addEventListener("click", () => {
      for (const box of boxes) box.checked = selected;
      tierInput.dispatchEvent(new Event("input", {bubbles: true}));
    });
  }
  updateSummary();
  return {container, wikiInput, tierInput};
}
