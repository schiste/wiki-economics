import {html, svg} from "npm:htl@1.0.0";
import {editionName} from "./filter-controls.js";
import {guessCurve, guessError, guessYears, stayCurve} from "./stay-guess.js";

const CROWD = 200;
const SMALLEST_CLASS = 100;
const HEIGHT = 330;
const LEFT = 46;
const RIGHT = 14;
const TOP = 14;
const BOTTOM = 34;

/** Guess how many newcomers of one year kept editing, then see what happened. */
export function whoStays({editions, months}, initialWiki, {invalidation}) {
  // Drawing units match screen pixels closely enough to keep text readable.
  const WIDTH = matchMedia("(max-width: 700px)").matches ? 380 : 640;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  // The newest year is unfinished: its members may simply not have edited yet.
  const lastYear = 2001 + Math.ceil(months / 12) - 2;
  const classes = Object.fromEntries(Object.entries(editions).map(([wiki, edition]) => [wiki,
    Object.entries(edition.classes)
      .filter(([year, stayed]) => Number(year) < lastYear && stayed[0] >= SMALLEST_CLASS)
      .map(([year, stayed]) => ({year: Number(year), stayed: stayed.slice(0, lastYear - Number(year) + 1)}))])
    .filter(([, list]) => list.length));
  const wikis = Object.keys(classes).sort((a, b) => editionName(a).localeCompare(editionName(b)));

  const wikiSelect = html`<select>${wikis.map(wiki => html`<option value=${wiki}>${editionName(wiki)}</option>`)}</select>`;
  const yearSelect = html`<select></select>`;
  const lucky = html`<button type="button" class="exp-button">Surprise me</button>`;
  const reveal = html`<button type="button" class="exp-button is-primary">Show what happened</button>`;
  const result = html`<p class="stays-result" role="status"></p>`;
  const board = html`<div class="stays-board"></div>`;
  const dots = Array.from({length: CROWD}, () => html`<i></i>`);
  const crowdLabel = html`<p></p>`;
  // Leave in a scattered order, the same one every time.
  const order = dots.map((_, i) => i).sort((a, b) => (a * 7919) % 211 - (b * 7919) % 211);
  const root = html`<div class="stays">
    <div class="stays-controls"><label>Edition ${wikiSelect}</label><label>Joined in ${yearSelect}</label>${lucky}</div>
    <div class="stays-main">${board}
      <div class="stays-crowd">${crowdLabel}<div class="stays-dots" aria-hidden="true">${dots}</div></div></div>
    <div class="stays-controls">${reveal}${result}</div>
  </div>`;
  let frame;

  function crowd(percent, year) {
    const staying = Math.round(CROWD * percent / 100);
    order.forEach((dot, i) => dots[dot].classList.toggle("is-gone", i >= staying));
    crowdLabel.textContent = `${year}: ${staying} of every ${CROWD} still editing`;
  }

  function start() {
    cancelAnimationFrame(frame);
    const {year: joined, stayed} = classes[wikiSelect.value].find(d => d.year === Number(yearSelect.value));
    const actual = stayCurve(stayed);
    const last = actual.length - 1;
    const x = year => LEFT + (WIDTH - LEFT - RIGHT) * year / last;
    const y = percent => TOP + (HEIGHT - TOP - BOTTOM) * (1 - percent / 100);
    const line = curve => "M" + curve.map((value, year) => `${x(year).toFixed(1)},${y(value).toFixed(1)}`).join("L");
    const guesses = guessYears(last).map((year, i, all) => [year, Math.round(75 - 45 * i / Math.max(1, all.length - 1))]);
    const guessLine = svg`<path class="stays-guess"></path>`;
    const truth = svg`<path class="stays-truth"></path>`;
    const truthEnd = svg`<text class="stays-value" text-anchor="end"></text>`;
    let done = false;
    let dragging = null;

    const handles = guesses.map(([year], i) => {
      const value = svg`<text class="stays-value" text-anchor="middle" y="-18"></text>`;
      const handle = svg`<g class="stays-handle" tabindex="0" role="slider" aria-valuemin="0" aria-valuemax="100"
        aria-label=${`Your guess for ${joined + year}, ${year} ${year === 1 ? "year" : "years"} later`}>
        <circle class="stays-target" r="24"></circle><circle class="stays-dot" r="9"></circle>${value}</g>`;
      handle.addEventListener("pointerdown", event => {
        if (done) return;
        dragging = i;
        board.setPointerCapture?.(event.pointerId);
        event.preventDefault();
        handle.focus();
      });
      handle.addEventListener("keydown", event => {
        const step = {ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10, Home: -100, End: 100}[event.key];
        if (!step || done) return;
        event.preventDefault();
        move(i, guesses[i][1] + step);
      });
      return {handle, value};
    });

    function move(i, percent) {
      // Nobody rejoins the class, so a later guess can never be above an earlier one.
      const value = Math.round(Math.min(100, Math.max(0, percent)));
      guesses.forEach((guess, j) => {
        if (j === i) guess[1] = value;
        else if (j < i) guess[1] = Math.max(guess[1], value);
        else guess[1] = Math.min(guess[1], value);
      });
      guesses.forEach(([year, guess], j) => {
        handles[j].handle.setAttribute("transform", `translate(${x(year)},${y(guess)})`);
        handles[j].handle.setAttribute("aria-valuenow", guess);
        handles[j].handle.setAttribute("aria-valuetext", guess + "% still editing");
        handles[j].value.textContent = guess + "%";
      });
      guessLine.setAttribute("d", line(guessCurve(guesses)));
    }

    const ticks = Array.from({length: last + 1}, (_, year) => year).filter(year => last < 9 || year % 5 === 0);
    const chart = svg`<svg viewBox=${`0 0 ${WIDTH} ${HEIGHT}`} role="group" aria-label="Share of the class still editing, by year">
      ${[0, 25, 50, 75, 100].map(percent => svg`<g class="stays-grid"><line x1=${LEFT} x2=${WIDTH - RIGHT} y1=${y(percent)} y2=${y(percent)}></line>
        <text x=${LEFT - 8} y=${y(percent)} text-anchor="end" dominant-baseline="middle">${percent}%</text></g>`)}
      ${ticks.map(year => svg`<text class="stays-tick" x=${x(year)} y=${HEIGHT - 10} text-anchor=${year === 0 ? "start" : year === last ? "end" : "middle"}>${joined + year}</text>`)}
      ${truth}${guessLine}${truthEnd}${handles.map(({handle}) => handle)}
    </svg>`;
    board.replaceChildren(chart);
    board.onpointermove = event => {
      if (dragging == null) return;
      const box = chart.getBoundingClientRect();
      const top = (event.clientY - box.top) * HEIGHT / box.height;
      move(dragging, 100 * (1 - (top - TOP) / (HEIGHT - TOP - BOTTOM)));
    };
    board.onpointerup = board.onpointercancel = () => { dragging = null; };
    move(0, guesses[0][1]);
    crowd(100, joined);
    root.classList.remove("is-revealed");
    reveal.disabled = false;
    result.textContent = `${stayed[0].toLocaleString("en")} people made their first edit on ${editionName(wikiSelect.value)} Wikipedia in ${joined}. Drag the ${handles.length === 1 ? "point" : "points"} to guess how many kept going.`;

    reveal.onclick = () => {
      done = true;
      reveal.disabled = true;
      root.classList.add("is-revealed");
      handles.forEach(({handle}) => { handle.removeAttribute("tabindex"); handle.setAttribute("aria-disabled", "true"); });
      const began = performance.now();
      const duration = still ? 0 : 350 * last;
      const tick = now => {
        // A frame can carry a timestamp from just before the click.
        const position = duration ? Math.min(last, last * Math.max(0, now - began) / duration) : last;
        const year = Math.floor(position);
        const reached = actual.slice(0, year + 1);
        const next = actual[Math.min(last, year + 1)];
        const tip = actual[year] + (next - actual[year]) * (position - year);
        truth.setAttribute("d", line(reached) + `L${x(position).toFixed(1)},${y(tip).toFixed(1)}`);
        crowd(tip, joined + year);
        if (position < last) { frame = requestAnimationFrame(tick); return; }
        truthEnd.setAttribute("x", WIDTH - RIGHT);
        truthEnd.setAttribute("y", y(tip) - 10);
        truthEnd.textContent = tip.toFixed(tip < 10 ? 1 : 0) + "%";
        const error = guessError(guessCurve(guesses), actual);
        const verdict = error < 5 ? "Remarkably close" : error < 15 ? "Not far off" : "A long way off";
        result.textContent = `${verdict}: your guess was ${Math.round(error)} points away on average. After one year, ${actual[1].toFixed(0)}% were still editing. By ${joined + last}, ${stayed[last].toLocaleString("en")} of ${stayed[0].toLocaleString("en")} remained.`;
      };
      frame = requestAnimationFrame(tick);
    };
  }

  function fillYears(preferred) {
    const years = classes[wikiSelect.value].map(d => d.year);
    yearSelect.replaceChildren(...years.map(year => html`<option value=${year}>${year}</option>`));
    yearSelect.value = years.includes(preferred) ? preferred : years[Math.floor(years.length / 2)];
    start();
  }

  wikiSelect.addEventListener("change", () => fillYears(Number(yearSelect.value)));
  yearSelect.addEventListener("change", start);
  lucky.addEventListener("click", () => {
    const pick = list => list[Math.floor(Math.random() * list.length)];
    wikiSelect.value = pick(wikis);
    fillYears(pick(classes[wikiSelect.value]).year);
  });
  invalidation.then(() => cancelAnimationFrame(frame));
  wikiSelect.value = classes[initialWiki] ? initialWiki : classes.enwiki ? "enwiki" : wikis[0];
  fillYears(2010);
  return root;
}
