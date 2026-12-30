import {html, svg} from "npm:htl@1.0.0";
import {homeEdition, projectOf} from "./edition-home.js";
import {editionName, fullEditionName} from "./edition-name.js";
import {articleUrl} from "./article-url.js";
import {forest} from "./forest.js";
import {goneNote} from "./gone-note.js";
import {growthRings, ringOutline, ringPoint, yearlyTotals} from "./ring-geometry.js";
import {svgImage} from "./save-image.js";
import {pictureButton, savePicture, shareBar} from "./share-bar.js";
import {experimentLink} from "./share-link.js";
import {experimentPicture, forestPicture} from "./share-picture.js";
import {axisLabel, themeBars} from "./theme-labels.js";
import {themeTips} from "./theme-tips.js";
import {directionsOf, treeWords} from "./tree-directions.js";
import {treePaths} from "./tree-paths.js";

const SIZE = 300;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];
const count = new Intl.NumberFormat("en", {notation: "compact", maximumSignificantDigits: 3});

function botShare({people, bots}) {
  const share = 100 * bots / (people + bots || 1);
  return share > 0 && share < 1 ? "under 1%" : Math.round(share) + "%";
}

function thumbnail({themes}) {
  const {people, bots, outline, mostly} = treePaths(themes, 30);
  return svg`<svg viewBox="-31 -31 62 62" aria-hidden="true">
    <path class=${`trunk-${mostly}`} d=${outline}></path>
    <path class="ring-people" fill-rule="evenodd" d=${people}></path>
    <path class="ring-bots" fill-rule="evenodd" d=${bots}></path>
  </svg>`;
}

function editionTree(wiki, edition) {
  const directions = directionsOf(projectOf(wiki));
  const rings = growthRings(edition.themes);
  const totals = yearlyTotals(edition.themes);
  const knots = edition.surges.map(([index, title, edits, theme]) => ({year: 2001 + Math.floor(index / 12), month: index % 12, title, edits, theme}));
  for (const knot of knots) {
    // Surges of the same year and theme share the width of the ring.
    const near = knots.filter(({year, theme}) => year === knot.year && theme === knot.theme);
    const {inner, outer} = rings[knot.year - 2001];
    const along = (near.indexOf(knot) + 1) / (near.length + 1);
    knot.point = ringPoint(SIZE * (inner[knot.theme] + (outer[knot.theme] - inner[knot.theme]) * along), knot.theme);
  }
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
    aria-label=${`Growth rings of ${fullEditionName(wiki)}, one ring per year and one direction per ${treeWords(projectOf(wiki)).direction}`}>
    ${directions.map((_, i) => {
      const [x, y] = ringPoint(SIZE, i);
      return svg`<line class="tree-spoke" x2=${x} y2=${y}></line>`;
    })}${directions.map((theme, i) => axisLabel(theme, i, SIZE))}
    ${groups}${marks}
  </svg>`;
  return {drawing, groups, marks, knots, totals, last: totals.at(-1).year};
}

/** Every edition of a project as a tree trunk: one ring per year, eight directions. */
export function growthRingsExplorer({editions: all}, shared, {invalidation, onWiki}) {
  const editions = Object.fromEntries(Object.entries(all).filter(([, {themes}]) => themes));
  if (!Object.keys(editions).length) return html`<p>These trees have not been counted yet.</p>`;
  const project = projectOf(Object.keys(editions)[0]);
  const directions = directionsOf(project);
  const words = treeWords(project);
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
    const {people, bots, gone, months} = editions[root.value].themes;
    const knots = tree.knots.filter(knot => knot.year === focus).sort((a, b) => b.edits - a.edits).slice(0, 3);
    const partial = focus === tree.last && months % 12;
    caption.replaceChildren(html`<p class="rings-year">${focus}</p>
      ${edits ? html`<p><strong>${count.format(edits)} ${words.edits}${partial ? " so far" : ""}</strong>, ${botShare(total)} made by bots.</p>${themeBars(directions, people[focus - 2001], bots[focus - 2001])}`
        : html`<p>${fullEditionName(root.value)} had no ${words.edits} in the tree this year.</p>`}
      ${gone ? goneNote([gone[focus - 2001]], edits, words) : null}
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

  function stop() { clearInterval(timer); timer = null; }

  function animate() {
    stop();
    if (still) return show(tree.last);
    show(tree.totals.find(d => d.people + d.bots)?.year ?? tree.last);
    timer = setInterval(() => {
      if (year >= tree.last) stop();
      else show(year + 1);
    }, 110);
  }

  const listed = Object.entries(editions)
    .map(([wiki, {themes}]) => ({wiki, name: editionName(wiki), themes,
      size: yearlyTotals(themes).reduce((sum, d) => sum + d.people + d.bots, 0)}))
    .sort((a, b) => a.name.localeCompare(b.name));
  const picker = html`<select>${listed.map(({wiki, name}) => html`<option value=${wiki}>${name}</option>`)}</select>`;
  const pick = wiki => { select(wiki); onWiki(wiki, root); };
  const trees = forest(listed, {
    draw: thumbnail,
    choose(wiki) {
      pick(wiki);
      if (stage.getBoundingClientRect().top < 0) stage.scrollIntoView({block: "start", behavior: still ? "auto" : "smooth"});
    },
  });

  function select(wiki, from) {
    root.value = wiki;
    picker.value = wiki;
    tree = editionTree(wiki, editions[wiki]);
    slider.max = tree.last;
    trees.mark(wiki);
    const overall = tree.totals.reduce((sum, d) => ({people: sum.people + d.people, bots: sum.bots + d.bots}));
    stage.replaceChildren(html`<h3>${fullEditionName(wiki)}</h3>
      <p class="exp-legend"><span class="key-people">People</span><span class="key-bots">Bots, ${botShare(overall)} of ${words.edits}</span><span class="key-knot">A page surge</span><a href=${words.guide}>How to read a tree</a></p>`,
      tree.drawing, goneNote(editions[wiki].themes.gone ?? [], overall.people + overall.bots, words) ?? "");
    themeTips(stage, tree.drawing, directions, words);
    tree.drawing.addEventListener("pointermove", event => {
      const target = event.target.closest("[data-year]");
      if (target && Number(target.dataset.year) <= year) describe(Number(target.dataset.year));
    });
    tree.drawing.addEventListener("pointerleave", () => describe(year));
    if (from >= 2001 && from <= tree.last) { stop(); show(from); }
    else animate();
  }

  /** The tree as it stands; one that is still growing is finished first. */
  async function picture(link) {
    if (timer) { stop(); show(tree.last); }
    const wiki = root.value;
    const shown = tree.totals.slice(0, year - 2000);
    const overall = shown.reduce((sum, d) => ({people: sum.people + d.people, bots: sum.bots + d.bots}));
    return {name: `${wiki}-rings-${year}`, canvas: await experimentPicture(root, {
      title: `${fullEditionName(wiki)}, cut open`,
      note: `One ring per year to ${year}. ${count.format(overall.people + overall.bots)} ${words.edits}, ${botShare(overall)} made by bots.`,
      keys: [["People", "--exp-people"], ["Bots", "--exp-bots"]],
      drawing: size => svgImage(tree.drawing, size, size), link,
    })};
  }

  const posterStatus = html`<span class="share-status" role="status"></span>`;
  const poster = pictureButton(`Save all ${listed.length} trees as one picture`, posterStatus, async () => ({
    name: `${project.id}-forest`, canvas: forestPicture(root, listed, {
      title: `${listed.length} ${project.name} editions, cut open`,
      note: `One ring per year, one direction per ${words.direction}. Compare shapes, not sizes.`,
      keys: [["Edits by people", "--exp-people"], ["Edits by bots", "--exp-bots"]],
      link: experimentLink("rings", {}, location.href),
    }),
  }), savePicture);

  picker.addEventListener("change", () => pick(picker.value));
  slider.addEventListener("input", () => { stop(); show(Number(slider.value)); });
  grow.addEventListener("click", animate);
  invalidation.then(stop);
  root.append(stage, html`<div class="rings-side"><label class="exp-pick">Edition ${picker}</label>${caption}
    <div class="rings-controls">${slider}${grow}</div>
    ${shareBar({id: "rings", state: () => ({wiki: root.value, year: !timer && year < tree.last ? year : null}), draw: picture})}</div>`,
    trees, html`<div class="share-bar rings-poster">${poster}${posterStatus}</div>`);
  select(homeEdition(Object.keys(editions), shared.wiki), shared.year);
  return Object.assign(root, {choose(wiki) { if (editions[wiki]) select(wiki, 2000 + editions[wiki].themes.people.length); }});
}
