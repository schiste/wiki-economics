import {html} from "npm:htl@1.0.0";
import {editionNamer, languageName} from "./edition-name.js";
import {editionSelects} from "./edition-picker.js";
import {parseWiki} from "./wiki-projects.js";

/** Choose up to `limit` editions: the chosen ones as chips, the rest by project and language. */
export function editionChips(wikis, selected, limit = 5) {
  let chosen = selected.filter(wiki => wikis.includes(wiki)).slice(0, limit);
  const nameOf = editionNamer(wikis);
  const chips = html`<ul class="edition-chips"></ul>`;
  const add = editionSelects(wikis, chosen[0], {placeholder: "Add an edition…", taken: () => chosen});
  const siblings = html`<button type="button" class="view-action"></button>`;
  const element = html`<fieldset class="comparison-wikis"><legend>Editions</legend>
    <div>${chips}${add}${siblings}</div>
  </fieldset>`;

  function draw() {
    chips.replaceChildren(...chosen.map(wiki => {
      const remove = html`<button type="button" aria-label=${"Remove " + nameOf(wiki)}>${nameOf(wiki)} <span aria-hidden="true">×</span></button>`;
      remove.onclick = () => change(chosen.filter(other => other !== wiki));
      return html`<li>${remove}</li>`;
    }));
    const full = chosen.length >= limit;
    add.fill("");
    for (const select of add.querySelectorAll("select")) select.disabled = full;
    if (full) add.language.options[0].textContent = `${limit} is the maximum`;
    const language = parseWiki(chosen.at(-1) ?? "")?.language;
    const others = wikis.filter(wiki => parseWiki(wiki)?.language === language && !chosen.includes(wiki));
    siblings.hidden = full || !others.length;
    siblings.textContent = others.length ? `Add ${languageName(language)} in other projects` : "";
    siblings.onclick = () => change([...chosen, ...others].slice(0, limit));
  }

  function change(next) {
    chosen = next;
    draw();
    // Removing a chip removes the focused button with it.
    if (!element.contains(document.activeElement) || document.activeElement.hidden) (chosen.length >= limit ? chips.querySelector("button") : add.language).focus();
    element.dispatchEvent(new Event("input", {bubbles: true}));
  }

  add.addEventListener("input", event => {
    event.stopPropagation();
    if (add.language.value) change([...chosen, add.language.value]);
  });
  draw();
  return Object.defineProperty(element, "value", {get: () => chosen});
}
