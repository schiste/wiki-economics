import {html, svg} from "npm:htl@1.0.0";
import {editionName} from "./filter-controls.js";
import {articleUrl} from "./article-url.js";
import {growthRings, ringOutline, ringPoint, yearlyTotals} from "./ring-geometry.js";

const SIZE = 300;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];
const count = new Intl.NumberFormat("en", {notation: "compact", maximumSignificantDigits: 3});

function botShare({people, bots}) {
  const share = 100 * bots / (people + bots || 1);
  return share > 0 && share < 1 ? "under 1%" : Math.round(share) + "%";
}

/** A whole edition in two paths: even-odd filling leaves only the wanted bands. */
function thumbnail(edition) {
  const rings = growthRings(edition);
  const people = rings.flatMap(({inner, middle}) => [ringOutline(inner, 30), ringOutline(middle, 30)]).join("");
  const bots = rings.flatMap(({middle, outer}) => [ringOutline(middle, 30), ringOutline(outer, 30)]).join("");
  return svg`<svg viewBox="-31 -31 62 62" aria-hidden="true">
    <path class="ring-people" fill-rule="evenodd" d=${people}></path>
    <path class="ring-bots" fill-rule="evenodd" d=${bots}></path>
  </svg>`;
}

function editionTree(wiki, edition) {
  const rings = growthRings(edition);
  const totals = yearlyTotals(edition);
  const knots = edition.surges.map(([index, title, edits]) => {
    const {inner, outer} = rings[Math.floor(index / 12)];
    const month = index % 12;
    return {year: 2001 + Math.floor(index / 12), month, title, edits,
      point: ringPoint(SIZE * (inner[month] + outer[month]) / 2, month)};
  });
  const groups = rings.map(({year, inner, middle, outer}) => {
    const [a, b, c] = [inner, middle, outer].map(radii => ringOutline(radii, SIZE));
    return svg`<g class="ring" data-year=${year}>
      <path class="ring-people" fill-rule="evenodd" d=${a + b}></path>
      <path class="ring-bots" fill-rule="evenodd" d=${b + c}></path>
      <path class="ring-edge" d=${c}></path>
    </g>`;
  });
  const marks = knots.map(({point: [x, y], year}) => svg`<circle class="knot" data-year=${year} cx=${x} cy=${y} r="4.5"></circle>`);
  const drawing = svg`<svg class="tree" viewBox="-335 -335 670 670" role="img"
    aria-label=${`Growth rings of ${editionName(wiki)} Wikipedia, one ring per year`}>
    ${["January", "April", "July", "October"].map((name, i) => {
      const [x, y] = ringPoint(SIZE + 20, i * 3);
      return svg`<text class="tree-month" x=${x} y=${y} transform=${i % 2 ? `rotate(${i === 1 ? 90 : -90} ${x} ${y})` : null}
        text-anchor="middle" dominant-baseline="middle">${name}</text>`;
    })}
    ${groups}${marks}
  </svg>`;
  return {drawing, groups, marks, knots, totals, last: totals.at(-1).year};
}

/** Every edition as a tree trunk: one ring per year, one direction per month. */
export function growthRingsExplorer({editions, months}, initialWiki, {invalidation, onWiki}) {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const root = html`<div class="rings"></div>`;
  const stage = html`<div class="rings-stage"></div>`;
  const caption = html`<div class="rings-caption"></div>`;
  const slider = html`<input type="range" min="2001" aria-label="Show growth up to year">`;
  const grow = html`<button type="button" class="exp-button">Grow it again</button>`;
  let tree;
  let year;
  let timer;

  function describe(focus) {
    const total = tree.totals[focus - 2001];
    const edits = total.people + total.bots;
    const offset = (focus - 2001) * 12;
    const {people, bots} = editions[root.value];
    const monthly = people.slice(offset, offset + 12).map((value, i) => value + bots[offset + i]);
    const busiest = monthly.indexOf(Math.max(...monthly));
    const knots = tree.knots.filter(knot => knot.year === focus).sort((a, b) => b.edits - a.edits).slice(0, 3);
    const partial = focus === tree.last && months % 12;
    caption.replaceChildren(html`<p class="rings-year">${focus}</p>
      ${edits ? html`<p><strong>${count.format(edits)} edits${partial ? " so far" : ""}</strong>, ${botShare(total)} made by bots. The busiest month was ${MONTHS[busiest]}.</p>`
        : html`<p>${editionName(root.value)} Wikipedia had no recorded edits yet.</p>`}
      ${knots.length ? html`<p>Pages that suddenly drew a crowd:</p><ul>${knots.map(({title, edits: n, month}) =>
        html`<li><a href=${articleUrl(root.value, title)} dir="auto">${title.replaceAll("_", " ")}</a> <span>${count.format(n)} edits in one week, ${MONTHS[month]}</span></li>`)}</ul>` : null}`);
    for (const node of [...tree.groups, ...tree.marks]) {
      node.classList.toggle("is-focus", Number(node.dataset.year) === focus);
    }
  }

  function show(value) {
    year = value;
    slider.value = value;
    slider.setAttribute("aria-valuetext", value);
    for (const node of [...tree.groups, ...tree.marks]) {
      node.classList.toggle("is-future", Number(node.dataset.year) > value);
    }
    describe(value);
  }

  function animate() {
    clearInterval(timer);
    if (still) return show(tree.last);
    show(tree.totals.find(d => d.people + d.bots).year);
    timer = setInterval(() => {
      if (year >= tree.last) clearInterval(timer);
      else show(year + 1);
    }, 110);
  }

  const forest = Object.entries(editions)
    .sort(([a], [b]) => editionName(a).localeCompare(editionName(b)))
    .map(([wiki, edition]) => {
      const button = html`<button type="button" class="forest-tree">${thumbnail(edition)}<span>${editionName(wiki)}</span></button>`;
      button.addEventListener("click", () => {
        select(wiki);
        onWiki(wiki);
        if (stage.getBoundingClientRect().top < 0) stage.scrollIntoView({block: "start", behavior: still ? "auto" : "smooth"});
      });
      return {wiki, button};
    });

  function select(wiki) {
    root.value = wiki;
    tree = editionTree(wiki, editions[wiki]);
    slider.max = tree.last;
    for (const item of forest) item.button.setAttribute("aria-pressed", String(item.wiki === wiki));
    const all = tree.totals.reduce((sum, d) => ({people: sum.people + d.people, bots: sum.bots + d.bots}));
    stage.replaceChildren(html`<h3>${editionName(wiki)}</h3>
      <p class="exp-legend"><span class="key-people">People</span><span class="key-bots">Bots, ${botShare(all)} of all edits</span><span class="key-knot">A page surge</span></p>`, tree.drawing);
    tree.drawing.addEventListener("pointermove", event => {
      const target = event.target.closest("[data-year]");
      if (target && Number(target.dataset.year) <= year) describe(Number(target.dataset.year));
    });
    tree.drawing.addEventListener("pointerleave", () => describe(year));
    animate();
  }

  slider.addEventListener("input", () => { clearInterval(timer); show(Number(slider.value)); });
  grow.addEventListener("click", animate);
  invalidation.then(() => clearInterval(timer));
  root.append(stage, html`<div class="rings-side">${caption}
    <div class="rings-controls">${slider}${grow}</div></div>`,
  html`<div class="forest" role="group" aria-label="Choose an edition">${forest.map(({button}) => button)}</div>`);
  select(editions[initialWiki] ? initialWiki : "enwiki" in editions ? "enwiki" : Object.keys(editions)[0]);
  return root;
}
