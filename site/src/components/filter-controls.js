import * as Inputs from "npm:@observablehq/inputs";
import {html} from "npm:htl@1.0.0";
import {readPersistedFilters, writePersistedFilters} from "./filter-storage.js";

const names = new Intl.DisplayNames(["en"], {type: "language"});
export function editionName(wiki) {
  if (wiki === "all") return "All Wikipedias";
  if (wiki === "arzwiki") return "Egyptian Arabic";
  if (wiki === "warwiki") return "Waray";
  if (wiki === "cewiki") return "Chechen";
  if (wiki === "cebwiki") return "Cebuano";
  if (wiki === "zh_min_nanwiki") return "Minnan";
  if (wiki === "simplewiki") return "Simple English";
  const code = wiki.replace(/wiki$/, "").replaceAll("_", "-");
  try { return names.of(code) ?? code; } catch { return code; }
}

/** A native keyboard picker plus a searchable list for long edition names. */
export function createWikiPicker(wikis, defaultWiki, sync = true) {
  const preferred = new URLSearchParams(location.search).get("wiki") ?? readPersistedFilters()?.wiki;
  const value = wikis.includes(preferred) ? preferred : wikis.includes(defaultWiki) ? defaultWiki : wikis[0];
  const options = [...wikis].sort((a, b) => editionName(a).localeCompare(editionName(b)));
  const form = Inputs.select(options, {label: "Wikipedia", value, format: editionName});
  const search = html`<button type="button" class="view-action" aria-label="Search editions">Find</button>`;
  const query = html`<input type="search" placeholder="Language or code" aria-label="Find Wikipedia">`;
  const results = html`<div class="edition-results"></div>`;
  const close = html`<button type="button">Cancel</button>`;
  const dialog = html`<dialog class="view-dialog" aria-label="Find Wikipedia">${query}${results}${close}</dialog>`;
  const select = form.querySelector("select");
  const controls = html`<span class="edition-picker"></span>`;
  select.replaceWith(controls);
  controls.append(select, search, dialog);
  function showMatches() {
    const term = query.value.trim().toLowerCase();
    results.replaceChildren();
    options.forEach((wiki, i) => {
      if (!(editionName(wiki) + " " + wiki).toLowerCase().includes(term)) return;
      const button = html`<button type="button">${editionName(wiki)} · ${wiki}</button>`;
      button.onclick = () => {
        dialog.close();
        select.selectedIndex = i;
        select.dispatchEvent(new Event("input", {bubbles: true}));
      };
      results.append(button);
    });
    if (!results.childElementCount) results.textContent = "No published edition matches.";
  }
  search.onclick = () => { query.value = ""; showMatches(); dialog.showModal(); query.focus(); };
  query.oninput = event => { event.stopPropagation(); showMatches(); };
  query.onkeydown = event => {
    if (event.key === "Enter") { event.preventDefault(); results.querySelector("button")?.click(); }
  };
  close.onclick = () => dialog.close();
  if (sync) {
    const update = () => {
      const current = form.value;
      if (!wikis.includes(current)) return;
      writePersistedFilters({...readPersistedFilters(), wiki: current});
      const url = new URL(location.href);
      url.searchParams.set("wiki", current);
      history.replaceState(history.state, "", url);
    };
    form.addEventListener("input", update);
    update();
  }
  return form;
}

export function bucketActions(input, options, bulk = true) {
  const boxes = [...input.querySelectorAll('input[type="checkbox"]')];
  function pick(predicate) {
    boxes.forEach((box, i) => { box.checked = predicate(i); });
    input.dispatchEvent(new Event("input", {bubbles: true}));
  }
  boxes.forEach((box, index) => {
    const only = html`<button type="button" class="only-tier" aria-label=${"Only " + options[index]}>Only</button>`;
    only.onclick = event => { event.preventDefault(); event.stopPropagation(); pick(i => i === index); };
    // The group heading supplies the unit. Keep full labels in accessible
    // names and in the underlying selection and URL values.
    const label = box.closest("label");
    box.setAttribute("aria-label", options[index]);
    label.replaceChildren(box, options[index].replace(/ edits?$/, ""));
    label.after(only);
    const group = html`<div class="tier-choice"></div>`;
    only.before(group);
    group.append(label, only);
  });
  input.classList.add("activity-options");
  if (bulk) {
    const all = html`<button type="button">Select all</button>`;
    const none = html`<button type="button">Clear all</button>`;
    all.onclick = () => pick(() => true);
    none.onclick = () => pick(() => false);
    input.append(html`<span class="tier-actions">${all}${none}</span>`);
  }
}

export function rangeActions(start, end, bounds, dispatch) {
  const choices = html`<span class="range-actions"></span>`;
  for (const [label, months] of [["12 months", 12], ["5 years", 60], ["All history", 0]]) {
    const button = html`<button type="button">${label}</button>`;
    button.onclick = () => {
      const {mn, mx} = bounds();
      if (!mx || !mn) return;
      const [year, month] = mx.split("-").map(Number);
      const from = months ? new Date(Date.UTC(year, month - months, 1)).toISOString().slice(0, 7) : mn;
      start.value = from < mn ? mn : from;
      end.value = mx;
      dispatch();
    };
    choices.append(button);
  }
  return choices;
}
