import {html, svg} from "npm:htl@1.0.0";
import {homeEdition, projectOf} from "./edition-home.js";
import {editionName, fullEditionName} from "./edition-name.js";
import {ringPoint} from "./ring-geometry.js";
import {svgImage} from "./save-image.js";
import {shareBar} from "./share-bar.js";
import {experimentPicture} from "./share-picture.js";
import {axisLabel} from "./theme-labels.js";
import {themeTips} from "./theme-tips.js";
import {directionsOf, treeWords} from "./tree-directions.js";
import {parseWiki} from "./wiki-projects.js";
import {balancePoint, separate, themePulls} from "./theme-pull.js";

const SIZE = 300;
const DOT = 13;
const times = new Intl.NumberFormat("en", {maximumSignificantDigits: 2});
const count = new Intl.NumberFormat("en", {notation: "compact", maximumSignificantDigits: 3});

/** What sets an edition apart, in words. */
function describe({wiki, total, share, pull}, series, year) {
  const project = projectOf(wiki);
  const directions = directionsOf(project);
  const order = directions.map((_, theme) => theme).sort((a, b) => pull[b] - pull[a]);
  const line = theme => html`<li><span>${directions[theme].label}</span><strong>${pull[theme] < 0.1 ? "<0.1" : times.format(pull[theme])}×</strong>
    <span>${share[theme] < 0.01 ? "<1" : Math.round(100 * share[theme])}% of edits</span></li>`;
  return html`<h3>${editionName(wiki)}, ${year}</h3>
    <p>${count.format(total)} ${treeWords(project).edits} by ${series}. Compared with the average edition:</p>
    <p class="tug-heading">Pulled hardest by</p><ul>${order.filter(theme => pull[theme] > 1).slice(0, 3).map(line)}</ul>
    <p class="tug-heading">Least by</p><ul>${order.filter(theme => pull[theme] < 1).slice(-2).reverse().map(line)}</ul>`;
}

/** Eight themes pull at every edition; each stands where the forces balance. */
export function tugOfWar({editions}, shared, {invalidation, onWiki}) {
  const wikis = Object.keys(editions).filter(wiki => editions[wiki].themes);
  if (!wikis.length) return html`<p>These edits have not been counted yet.</p>`;
  const project = projectOf(wikis[0]);
  const directions = directionsOf(project);
  const words = treeWords(project);
  const last = 2000 + Math.max(...wikis.map(wiki => editions[wiki].themes.people.length));
  const frames = Object.fromEntries(["people", "bots"].map(series => [series, Array.from({length: last - 2000}, (_, i) => {
    const pulls = themePulls(editions, series, 2001 + i);
    const places = separate(pulls.map(({pull}) => balancePoint(pull).map(v => v * SIZE)), DOT * 2 + 1);
    return new Map(pulls.map((item, k) => [item.wiki, {...item, place: places[k]}]));
  })]));
  const first = 2001 + frames.people.findIndex(frame => frame.size > 2);
  let series = shared.by === "bots" ? "bots" : "people";
  let year = shared.year >= first && shared.year <= last ? shared.year : last;
  let chosen = homeEdition(wikis, shared.wiki);
  let timer;

  const caption = html`<div class="tug-caption"></div>`;
  const ropes = directions.map(() => svg`<line class="tug-rope"></line>`);
  const trail = svg`<path class="tug-trail"></path>`;
  const dots = wikis.map(wiki => {
    // The last part is enough to tell zh_yue and zh_min_nan apart.
    const code = parseWiki(wiki).language.split("_").at(-1);
    const dot = svg`<g class="tug-dot" tabindex="0" role="button" aria-label=${editionName(wiki)}>
      <circle r=${DOT}></circle><text text-anchor="middle" dominant-baseline="central" class=${code.length > 3 ? "tug-long" : null}>${code}</text></g>`;
    const choose = () => { chosen = wiki; draw(); onWiki(wiki, root); };
    dot.addEventListener("click", choose);
    dot.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      choose();
    });
    return {wiki, dot};
  });
  const slider = html`<input type="range" min=${first} max=${last} aria-label="Year">`;
  const clock = html`<strong class="tug-year"></strong>`;
  const play = html`<button type="button" class="exp-button is-primary">Play the years</button>`;
  const sides = ["people", "bots"].map(name => {
    const button = html`<button type="button" class=${`exp-button tug-${name}`}>${name === "people" ? "Edits by people" : "Edits by bots"}</button>`;
    button.addEventListener("click", () => { series = name; draw(); });
    return {name, button};
  });

  function draw() {
    const frame = frames[series][year - 2001];
    const item = frame.get(chosen);
    root.dataset.series = series;
    slider.value = year;
    clock.textContent = year;
    for (const {name, button} of sides) button.setAttribute("aria-pressed", String(name === series));
    for (const {wiki, dot} of dots) {
      const place = frame.get(wiki)?.place;
      if (place) dot.style.transform = `translate(${place[0].toFixed(1)}px,${place[1].toFixed(1)}px)`;
      dot.classList.toggle("is-away", !place);
      dot.setAttribute("tabindex", place ? 0 : -1);
      dot.setAttribute("aria-pressed", String(wiki === chosen));
    }
    ropes.forEach((rope, theme) => {
      const [x2, y2] = ringPoint(SIZE, theme);
      const [x1, y1] = item?.place ?? [x2, y2];
      for (const [name, value] of Object.entries({x1, y1, x2, y2})) rope.setAttribute(name, value.toFixed(1));
      rope.style.strokeWidth = item ? Math.min(12, 2.5 * item.pull[theme]) : 0;
    });
    const path = frames[series].slice(0, year - 2000).flatMap(past => past.has(chosen) ? [past.get(chosen).place.map(v => v.toFixed(1)).join(",")] : []);
    trail.setAttribute("d", path.length > 1 ? "M" + path.join("L") : "");
    caption.replaceChildren(item ? describe(item, series, year)
      : html`<h3>${editionName(chosen)}, ${year}</h3><p>Fewer than 500 ${words.edits} by ${series} this year, too few to say.</p>`);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    play.textContent = "Play the years";
  }

  play.addEventListener("click", () => {
    if (timer) return stop();
    if (year === last) year = first;
    play.textContent = "Pause";
    draw();
    timer = setInterval(() => {
      year++;
      draw();
      if (year === last) stop();
    }, 900);
  });
  slider.addEventListener("input", () => { stop(); year = Number(slider.value); draw(); });
  invalidation.then(stop);

  async function picture(link) {
    stop();
    const top = frames[series][year - 2001].get(chosen);
    const theme = top ? directions[top.pull.indexOf(Math.max(...top.pull))].label : null;
    return {name: `${chosen}-tug-of-war-${year}`, canvas: await experimentPicture(root, {
      title: `Eight ways to pull a ${project.name}`,
      note: theme ? `In ${year}, ${fullEditionName(chosen)} was pulled hardest by ${theme}.` : `Editions in ${year}.`,
      keys: [[`Edits by ${series}`, "--tug"]], drawing: size => svgImage(ring, size, size), link,
    })};
  }

  const ring = svg`<svg class="tug-ring" viewBox="-335 -335 670 670" role="group" aria-label="Editions pulled in eight directions">
      <circle class="tug-edge" r=${SIZE}></circle>${directions.map((theme, i) => axisLabel(theme, i, SIZE))}
      ${ropes}${trail}${dots.map(({dot}) => dot)}</svg>`;
  const root = html`<div class="tug">
    <div class="tug-stage">${ring}</div>
    ${caption}
    <div class="tug-controls">${play}${slider}${clock}${sides.map(({button}) => button)}</div>
    ${shareBar({id: "tug", state: () => ({wiki: chosen, year: year < last ? year : null, by: series === "bots" ? series : null}), draw: picture})}
  </div>`;
  themeTips(ring.parentElement, ring, directions, words);
  draw();
  return Object.assign(root, {choose(wiki) { if (wikis.includes(wiki)) { chosen = wiki; draw(); } }});
}
