import {html} from "npm:htl@1.0.0";

const FIRST = 48;
const plain = text => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Trees to choose from: the largest first, then all of them or those that match a search. */
export function forest(trees, {draw, choose}) {
  const largest = new Set([...trees].sort((a, b) => b.size - a.size).slice(0, FIRST));
  const buttons = new Map();
  const search = html`<input type="search" placeholder="Find an edition" aria-label="Find an edition by name or code">`;
  const more = html`<button type="button" class="exp-button">Show all ${trees.length} editions</button>`;
  const grid = html`<div class="forest" role="group" aria-label="Choose an edition"></div>`;
  const status = html`<p class="forest-status" role="status"></p>`;
  let all = trees.length <= FIRST;
  let chosen;

  function button(tree) {
    if (!buttons.has(tree)) {
      const node = html`<button type="button" class="forest-tree">${draw(tree)}<span>${tree.name}</span></button>`;
      node.addEventListener("click", () => choose(tree.wiki));
      buttons.set(tree, node);
    }
    buttons.get(tree).setAttribute("aria-pressed", String(tree.wiki === chosen));
    return buttons.get(tree);
  }

  function show() {
    const wanted = plain(search.value.trim());
    const shown = trees.filter(tree => wanted
      ? plain(tree.name).includes(wanted) || tree.wiki.startsWith(wanted)
      : all || largest.has(tree) || tree.wiki === chosen);
    grid.replaceChildren(...shown.map(button));
    more.hidden = all || Boolean(wanted);
    status.textContent = wanted ? `${shown.length || "No"} ${shown.length === 1 ? "edition matches" : "editions match"}`
      : all ? `All ${trees.length} editions` : `The ${FIRST} largest of ${trees.length} editions`;
  }

  search.addEventListener("input", show);
  more.addEventListener("click", () => { all = true; show(); });
  const root = html`<div class="forest-wrap"><div class="forest-head">${search}${status}</div>${grid}${more}</div>`;
  return Object.assign(root, {mark(wiki) { chosen = wiki; show(); }});
}
