import {html} from "npm:htl@1.0.0";
import {editionName} from "./filter-controls.js";
import {seating, seedPositions} from "./seed-head.js";
import {shareBar} from "./share-bar.js";
import {experimentPicture} from "./share-picture.js";

const PIXELS = 1200;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];

/** One seed per editor of a month; the heart made half of the edits. */
export function sunflower({editions, months}, shared, {invalidation, onWiki}) {
  const month = MONTHS[(months - 1) % 12];
  const wikis = Object.keys(editions).filter(wiki => editions[wiki].crowd.some(([crowd]) => crowd))
    .sort((a, b) => editionName(a).localeCompare(editionName(b)));
  if (!wikis.length) return html`<p>Editors have not been counted yet.</p>`;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const select = html`<select>${wikis.map(wiki => html`<option value=${wiki}>${editionName(wiki)}</option>`)}</select>`;
  const slider = html`<input type="range" aria-label="Year">`;
  const grow = html`<button type="button" class="exp-button is-primary">Watch it grow</button>`;
  const canvas = html`<canvas width=${PIXELS} height=${PIXELS} role="img"></canvas>`;
  const caption = html`<div class="flower-caption"></div>`;
  const root = html`<div class="flower">
    <div class="flower-stage">${canvas}</div>
    <div class="flower-side"><label class="exp-pick">Edition ${select}</label>${caption}<div class="rings-controls">${slider}${grow}</div>
      ${shareBar({id: "flower", state: () => ({wiki: select.value, year: slider.value === slider.max ? null : slider.value}), draw: picture})}</div>
  </div>`;
  let positions;
  let timer;

  function draw() {
    const {crowd: years} = editions[select.value];
    const [crowd, core] = years[slider.value - 2001];
    const style = getComputedStyle(root);
    const context = canvas.getContext("2d");
    // One scale for all years of an edition, so the flower really grows and shrinks.
    const step = PIXELS / 2 / (Math.sqrt(positions.length / 2) + 1);
    const seed = Math.min(36, step * 0.78);
    context.clearRect(0, 0, PIXELS, PIXELS);
    for (const [from, to, color] of [[core, crowd, "--exp-people"], [0, core, "--wk-text-primary"]]) {
      context.fillStyle = style.getPropertyValue(color);
      context.beginPath();
      for (let i = from; i < to; i++) {
        const [x, y] = [PIXELS / 2 + positions[i * 2] * step, PIXELS / 2 + positions[i * 2 + 1] * step];
        // Seeds of a few pixels look the same as squares, which draw much faster.
        if (seed < 3) context.rect(x - seed, y - seed, seed * 1.7, seed * 1.7);
        else { context.moveTo(x + seed, y); context.arc(x, y, seed, 0, 2 * Math.PI); }
      }
      context.fill();
    }
    const people = core === 1 ? "1 person" : `${core.toLocaleString("en")} people`;
    canvas.setAttribute("aria-label", `${crowd.toLocaleString("en")} editors, of whom ${core.toLocaleString("en")} made half of the edits`);
    caption.replaceChildren(html`<p class="rings-year">${slider.value}</p>
      ${crowd ? html`<p><strong>${people} made half of the edits</strong> on ${editionName(select.value)} Wikipedia in ${month}. They would fit in ${seating(core)}.</p>
        <p>The other half took ${(crowd - core).toLocaleString("en")} more.</p>`
        : html`<p>Nobody with an account edited in ${month}.</p>`}`);
  }

  function stop() { clearInterval(timer); timer = null; }

  async function picture(link) {
    stop();
    const [crowd, core] = editions[select.value].crowd[slider.value - 2001];
    return {name: `${select.value}-sunflower-${slider.value}`, canvas: await experimentPicture(root, {
      title: `The editors of ${editionName(select.value)} Wikipedia`,
      note: `${month} ${slider.value}: ${crowd.toLocaleString("en")} editors, and ${core.toLocaleString("en")} made half of the edits.`,
      keys: [["Made half of the edits", "--wk-text-primary"], ["Everyone else", "--exp-people"]],
      drawing: async () => canvas, link,
    })};
  }

  function start(year) {
    stop();
    const {crowd} = editions[select.value];
    positions = seedPositions(Math.max(...crowd.map(([editors]) => editors)));
    slider.min = 2001 + crowd.findIndex(([editors]) => editors);
    slider.max = 2000 + crowd.length;
    slider.value = year >= slider.min && year <= slider.max ? year : slider.max;
    draw();
  }

  grow.addEventListener("click", () => {
    stop();
    slider.value = slider.min;
    draw();
    timer = setInterval(() => {
      slider.value = Number(slider.value) + 1;
      draw();
      if (slider.value === slider.max) stop();
    }, still ? 1200 : 350);
  });
  slider.addEventListener("input", () => { stop(); draw(); });
  select.addEventListener("change", () => { start(); onWiki(select.value, root); });
  // Canvas pixels do not follow the theme by themselves.
  const theme = new MutationObserver(draw);
  theme.observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme"]});
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  scheme.addEventListener("change", draw);
  invalidation.then(() => { stop(); theme.disconnect(); scheme.removeEventListener("change", draw); });
  select.value = wikis.includes(shared.wiki) ? shared.wiki : wikis.includes("enwiki") ? "enwiki" : wikis[0];
  // Theme colors are only known once the flower is on the page.
  requestAnimationFrame(() => start(shared.year));
  return Object.assign(root, {choose(wiki) { if (wikis.includes(wiki)) { select.value = wiki; start(); } }});
}
