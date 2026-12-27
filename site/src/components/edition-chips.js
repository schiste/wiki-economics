import {html} from "npm:htl@1.0.0";
import {editionName} from "./edition-name.js";

/** Choose up to `limit` editions: the chosen ones as chips, the rest in a list. */
export function editionChips(wikis, selected, limit = 5) {
  let chosen = selected.filter(wiki => wikis.includes(wiki)).slice(0, limit);
  const chips = html`<ul class="edition-chips"></ul>`;
  const add = html`<select aria-label="Add a Wikipedia edition"></select>`;
  const element = html`<fieldset class="comparison-wikis"><legend>Wikipedia editions</legend>
    <div>${chips}${add}</div>
  </fieldset>`;

  function draw() {
    chips.replaceChildren(...chosen.map(wiki => {
      const remove = html`<button type="button" aria-label=${"Remove " + editionName(wiki)}>${editionName(wiki)} <span aria-hidden="true">×</span></button>`;
      remove.onclick = () => change(chosen.filter(other => other !== wiki));
      return html`<li>${remove}</li>`;
    }));
    const full = chosen.length >= limit;
    add.replaceChildren(
      html`<option value="">${full ? `${limit} is the maximum` : "Add an edition…"}</option>`,
      ...wikis.filter(wiki => !chosen.includes(wiki)).map(wiki => html`<option value=${wiki}>${editionName(wiki)}</option>`),
    );
    add.disabled = full;
  }

  function change(next) {
    chosen = next;
    draw();
    // Removing a chip removes the focused button with it.
    if (!element.contains(document.activeElement)) (add.disabled ? chips.querySelector("button") : add)?.focus();
    element.dispatchEvent(new Event("input", {bubbles: true}));
  }

  add.addEventListener("input", event => {
    event.stopPropagation();
    if (add.value) change([...chosen, add.value]);
  });
  draw();
  return Object.defineProperty(element, "value", {get: () => chosen});
}
