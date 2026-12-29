import {html, svg} from "npm:htl@1.0.0";
import {growthRings, ringOutline, ringPoint} from "./ring-geometry.js";
import {axisLabel} from "./theme-labels.js";
import {THEME_TOPICS, topicName} from "./theme-topics.js";
import {directionsOf} from "./tree-directions.js";

const SIZE = 300;
const THEMES = directionsOf({themes: "topics"});
/** Made-up edits of a young edition: one row per year, one number per theme. */
const EXAMPLE = {
  people: [[30, 20, 10, 25, 35, 30, 25, 10], [60, 45, 30, 30, 50, 45, 35, 10], [70, 60, 190, 35, 60, 50, 40, 15]],
  bots: [[0, 0, 0, 0, 5, 0, 0, 0], [5, 5, 5, 5, 130, 10, 15, 10], [10, 5, 10, 5, 20, 10, 10, 10]],
};

/** A tree of three years, with a number on each part that the page explains. */
export function treeExample() {
  const rings = growthRings(EXAMPLE);
  const between = (year, theme, from, to) => ringPoint(SIZE * (rings[year][from][theme] + rings[year][to][theme]) / 2, theme);
  const marks = [between(1, 0, "inner", "outer"), between(2, 2, "inner", "middle"), between(1, 4, "middle", "outer"), between(2, 6, "inner", "outer")];
  return svg`<svg class="tree tree-example" viewBox="-335 -335 670 670" role="img"
    aria-label="An example tree of three years. It leans towards Sport, and bots drew a blue band towards Places in the second year.">
    ${THEMES.map((_, i) => { const [x, y] = ringPoint(SIZE, i); return svg`<line class="tree-spoke" x2=${x} y2=${y}></line>`; })}
    ${THEMES.map((theme, i) => axisLabel(theme, i, SIZE))}
    ${rings.map(({inner, middle, outer}) => {
      const [a, b, c] = [inner, middle, outer].map(radii => ringOutline(radii, SIZE));
      return svg`<g class="ring"><path class="ring-people" fill-rule="evenodd" d=${a + b}></path>
        <path class="ring-bots" fill-rule="evenodd" d=${b + c}></path><path class="ring-edge" d=${c}></path></g>`;
    })}
    <circle class="knot" cx=${marks[3][0]} cy=${marks[3][1]} r="6"></circle>
    ${marks.map(([x, y], i) => svg`<g class="tree-mark" transform=${`translate(${x},${i === 3 ? y - 26 : y})`}>
      <circle r="15"></circle><text text-anchor="middle" dominant-baseline="central">${i + 1}</text></g>`)}
  </svg>`;
}

/** Every theme with the topics it is made of. */
export function themeTable() {
  return html`<table class="theme-topics"><thead><tr><th scope="col">Theme</th><th scope="col">What it covers</th><th scope="col">Wikimedia topics</th></tr></thead>
    <tbody>${THEMES.map(({id, label}) => {
      const {about, topics} = THEME_TOPICS[id];
      const names = topics.map(topicName).join(", ") || "None of the topics above";
      return html`<tr><th scope="row">${label}</th><td>${about}</td>
        <td>${names}${id === "places" ? ". The 22 world regions, such as West Asia, count only when an article has no other theme." : ""}</td></tr>`;
    })}</tbody></table>`;
}

/** What each direction covers, for the projects that are not divided by topic. */
export function directionTable(themes, heading) {
  return html`<table class="theme-topics"><thead><tr><th scope="col">${heading}</th><th scope="col">What it covers</th></tr></thead>
    <tbody>${directionsOf({themes}).map(({label, about}) => html`<tr><th scope="row">${label}</th><td>${about}</td></tr>`)}</tbody></table>`;
}
