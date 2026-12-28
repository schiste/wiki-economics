import {html} from "npm:htl@1.0.0";
import {editionIndex} from "./edition-index.js";
import {editionLink} from "./edition-link.js";
import {loadEditions} from "./edition-list.js";
import {fullEditionName} from "./edition-name.js";
import {searchEditions} from "./edition-search.js";

const HINT = "Type a language or a shortcut: French, frwiki, wikt:fr, fr:wikt.";

/** One search box for all editions. Returns the function that opens it. */
export function createSearchDialog() {
  const input = html`<input type="text" role="combobox" aria-label="Find an edition" aria-autocomplete="list" aria-expanded="false"
    aria-controls="search-results" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="go" placeholder="Language, code or shortcut">`;
  const list = html`<ul id="search-results" role="listbox" aria-label="Editions"></ul>`;
  const status = html`<p role="status"></p>`;
  const close = html`<button type="button">Close</button>`;
  const dialog = html`<dialog class="site-search" aria-label="Find an edition"><div>${input}${close}</div>${list}${status}</dialog>`;
  let index;
  let found = [];
  let active = 0;

  function mark(position) {
    active = position;
    [...list.children].forEach((option, i) => option.setAttribute("aria-selected", String(i === active)));
    input.setAttribute("aria-activedescendant", found.length ? "search-result-" + active : "");
    list.children[active]?.scrollIntoView({block: "nearest"});
  }

  function draw() {
    const result = index ? searchEditions(index, input.value) : {found: [], missing: [], more: 0};
    const {missing, more} = result;
    found = result.found;
    list.replaceChildren(...found.map((wiki, i) => {
      const option = html`<li id=${"search-result-" + i} role="option"><span>${fullEditionName(wiki)}</span><code>${wiki}</code></li>`;
      option.onclick = () => location.assign(editionLink(location.href, wiki));
      option.onpointermove = () => { if (active !== i) mark(i); };
      return option;
    }));
    input.setAttribute("aria-expanded", String(found.length > 0));
    mark(0);
    status.textContent = !input.value.trim() ? HINT : !index ? "Loading editions…" : [
      more ? `${more} more. Keep typing to narrow the list.` : "",
      missing.length ? `Not published here yet: ${missing.map(fullEditionName).join(", ")}.` : "",
      found.length || missing.length ? "" : "No Wikimedia edition matches.",
    ].filter(Boolean).join(" ");
  }

  input.addEventListener("input", draw);
  input.addEventListener("keydown", event => {
    if (event.isComposing) return;
    const step = {ArrowDown: 1, ArrowUp: -1}[event.key];
    if (step && found.length) mark((active + step + found.length) % found.length);
    else if (event.key === "Enter") list.children[active]?.click();
    if (step || event.key === "Enter") event.preventDefault();
  });
  close.onclick = () => dialog.close();
  // The dialog has no padding, so only its backdrop is the target of a click outside.
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  document.body.append(dialog);

  return async function open() {
    if (dialog.open) return;
    input.value = "";
    draw();
    dialog.showModal();
    input.focus();
    try { index ??= editionIndex(await loadEditions()); } catch {
      status.textContent = "The list of editions could not be loaded. Close this box and try again.";
      return;
    }
    draw();
  };
}
