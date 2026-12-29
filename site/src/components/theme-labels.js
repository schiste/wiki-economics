import {html, svg} from "npm:htl@1.0.0";
import {ringPoint} from "./ring-geometry.js";

const count = new Intl.NumberFormat("en", {notation: "compact", maximumSignificantDigits: 3});

/** Theme names around the tree: side names are turned, diagonal ones sit in the corners. */
export function axisLabel({label}, i, size) {
  const [x, y] = ringPoint(size + 20, i);
  if (i % 4 === 0) return svg`<text class="tree-axis" x="0" y=${y} text-anchor="middle" dominant-baseline="middle">${label}</text>`;
  if (i % 4 === 2) return svg`<text class="tree-axis" x=${x} y="0" transform=${`rotate(${Math.sign(x) * 90} ${x} 0)`}
    text-anchor="middle" dominant-baseline="middle">${label}</text>`;
  return svg`<text class="tree-axis" x=${Math.sign(x) * (size + 30)} y=${Math.sign(y) * (size + 20)}
    text-anchor=${x > 0 ? "end" : "start"} dominant-baseline="middle">${label}</text>`;
}

/** One bar per theme for a year, people first and then bots. */
export function themeBars(directions, people, bots) {
  const largest = Math.max(...people.map((value, i) => value + bots[i]), 1);
  const width = value => `width: ${100 * value / largest}%`;
  return html`<ul class="theme-bars">${directions.map(({label}, i) => html`<li><span>${label}</span>
    <span class="theme-bar" aria-hidden="true"><i class="bar-people" style=${width(people[i])}></i><i class="bar-bots" style=${width(bots[i])}></i></span>
    <span>${count.format(people[i] + bots[i])}</span></li>`)}</ul>`;
}
