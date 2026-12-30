import {html, svg} from "npm:htl@1.0.0";
import {fmtNum} from "./filters.js";
import {monthPlayer} from "./month-player.js";

const STATES = [["used", "Used the tools"], ["edited", "Edited, tools at rest"], ["silent", "Away"]];
/** A key that hangs from its ring, in a box of 10 by 22. */
const KEY = "M5 0a4.5 4.5 0 0 0-1.2 8.8V21l1.2 1 1.2-1v-2.2h2.3v-2H6.2v-1.6h1.6v-2H6.2V8.8A4.5 4.5 0 0 0 5 0Zm0 2.4a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2Z";
const HEIGHT = 340;

/** The largest size at which all keys fit on the board. */
function boardLayout(keys, width, height = HEIGHT) {
  for (let size = 56; size > 3; size -= 1) {
    const columns = Math.floor(width / (size * .72));
    if (columns > 0 && Math.ceil(keys / columns) * size * 1.18 <= height) return {size, columns};
  }
  return {size: 3, columns: Math.floor(width / 2.2)};
}

const percent = (part, all) => all ? Math.round(100 * part / all) + "%" : "0%";

/** One key for every admin, with a slider through the years. */
export function keyBoard(states, name, {width, invalidation}) {
  const most = Math.max(...states.map(({people}) => people));
  const {size, columns} = boardLayout(most, width);
  const rows = Math.ceil(most / columns);
  const height = Math.ceil(rows * size * 1.18) + 4;
  const keys = Array.from({length: most}, (_, i) => svg`<path d=${KEY}
    transform=${`translate(${(i % columns) * size * .72 + 2} ${Math.floor(i / columns) * size * 1.18 + 2}) scale(${size / 24})`}></path>`);
  const picture = svg`<svg class="key-board" viewBox=${`0 0 ${width} ${height}`} width=${width} height=${height} role="img">${keys}</svg>`;
  const line = html`<p class="key-line" aria-live="polite"></p>`;
  const legend = html`<ul class="key-legend">${STATES.map(([state, label]) => html`<li data-state=${state}><span class="key-dot"></span><span>${label}</span> <strong></strong></li>`)}</ul>`;
  function show(month) {
    const now = states[month];
    line.textContent = `${fmtNum(now.people)} ${now.people === 1 ? "person" : "people"} held the keys to ${name}. ${now.used === 0 ? "Nobody" : percent(now.used, now.people)} used them that month.`;
    picture.setAttribute("aria-label", line.textContent);
    const turns = [now.used, now.used + now.edited, now.people];
    keys.forEach((key, i) => { key.dataset.state = STATES[turns.findIndex(end => i < end)]?.[0] ?? "none"; });
    for (const item of legend.children) item.querySelector("strong").textContent = fmtNum(now[item.dataset.state]);
  }
  const player = monthPlayer(states.map(({period}) => period), show, invalidation);
  return html`<div class="keys">${line}${picture}${player}${legend}</div>`;
}
