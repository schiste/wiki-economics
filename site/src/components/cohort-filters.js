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
  const tierInput = Inputs.checkbox(COHORT_ACTIVITY_TIERS, {
    label: "Edit count buckets",
    value: COHORT_ACTIVITY_TIERS,
  });
  const selectionSummary = html`<span class="cohort-filter-selection"></span>`;
  const selectAll = html`<a href="#all-cohort-buckets">Select all</a>`;
  const clearAll = html`<a href="#clear-cohort-buckets">Clear all</a>`;
  const actions = html`<span class="cohort-filter-actions">${selectAll} · ${clearAll}</span>`;
  const container = html`<div class="filters-bar cohort-filters">
    <div class="filters-row">${wikiInput}${tierInput}${actions}</div>
    <p class="filter-desc">${selectionSummary}</p>
  </div>`;

  function getValue() {
    return {wiki: wikiInput.value, activityTiers: tierInput.value};
  }
  Object.defineProperty(container, "value", {get: getValue, enumerable: true});

  const updateSummary = () => {
    selectionSummary.textContent = `${tierInput.value.length} of ${COHORT_ACTIVITY_TIERS.length} edit buckets selected`;
  };
  const dispatch = () => {
    updateSummary();
    container.dispatchEvent(new Event("input", {bubbles: true}));
  };
  wikiInput.addEventListener("input", dispatch);
  tierInput.addEventListener("input", dispatch);
  for (const [link, selected] of [[selectAll, true], [clearAll, false]]) {
    link.addEventListener("click", event => {
      event.preventDefault();
      tierInput.querySelectorAll("input[type=checkbox]").forEach(input => {
        input.checked = selected;
      });
      tierInput.dispatchEvent(new Event("input", {bubbles: true}));
    });
  }
  updateSummary();
  return container;
}
