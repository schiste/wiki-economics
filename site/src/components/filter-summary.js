import {html} from "npm:htl@1.0.0";

export function filterSummary(content) {
  const toggle = html`<button type="button" class="filters-toggle" aria-expanded="true" title="Collapse filters" aria-label="Collapse filters">▾</button>`;
  const line = html`<p class="filter-desc">${content}${toggle}</p>`;
  toggle.onclick = () => {
    const collapsed = line.closest(".filters-bar").classList.toggle("filters-collapsed");
    toggle.textContent = collapsed ? "▸" : "▾";
    toggle.title = collapsed ? "Expand filters" : "Collapse filters";
    toggle.setAttribute("aria-label", toggle.title);
    toggle.setAttribute("aria-expanded", String(!collapsed));
  };
  return line;
}

/** Keep the controls mounted while their dependent chart cells recompute. */
export function compactFilters(inputs, describe) {
  const summary = html`<span role="status"></span>`;
  const bar = html`<div class="filters-bar">
    <div class="filter-fields filters-row">${inputs}</div>
    ${filterSummary(summary)}
  </div>`;
  function update() {
    summary.textContent = "Showing " + describe(...inputs.map(input => input.value));
  }
  bar.addEventListener("input", update);
  update();
  return bar;
}
