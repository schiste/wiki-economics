import {html, svg} from "npm:htl@1.0.0";
import {editionName, fullEditionName} from "./edition-name.js";
import {accents} from "./accents.js";
import {articleUrl} from "./article-url.js";
import {shareBar} from "./share-bar.js";

const STEP_SECONDS = 0.24;
const HEADLINE_MONTHS = 9;
const ROW = 10;
const PEAK = 24;
const PENTATONIC = [0, 2, 4, 7, 9];
const monthName = new Intl.DateTimeFormat("en", {month: "long", year: "numeric", timeZone: "UTC"});

/** Largest editions take the lowest notes of a five-note scale. */
function pitch(rank, voices) {
  const step = Math.round(rank / Math.max(1, voices - 1) * 22);
  return 82.4 * 2 ** ((12 * Math.floor(step / 5) + PENTATONIC[step % 5]) / 12);
}

function createSynth() {
  const context = new AudioContext();
  const output = context.createDynamicsCompressor();
  output.connect(context.destination);
  function note(frequency, loudness, seconds, type) {
    const start = context.currentTime;
    const gain = context.createGain();
    const oscillator = context.createOscillator();
    oscillator.type = type;
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(loudness, start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + seconds);
    oscillator.connect(gain).connect(output);
    oscillator.start(start);
    oscillator.stop(start + seconds);
  }
  return {
    context,
    voice: (frequency, loudness) => note(frequency, 0.13 * loudness, 1.1, "triangle"),
    bell(frequency) {
      note(frequency, 0.11, 2.4, "sine");
      note(frequency * 2.76, 0.035, 1.5, "sine");
    },
  };
}

function ridge(series, row) {
  const peak = Math.max(...series, 1);
  const base = PEAK + row * ROW;
  return `M0,${base}` + series.map((value, i) => `L${i},${(base - PEAK * value / peak).toFixed(1)}`).join("")
    + `L${series.length - 1},${base}Z`;
}

/** Twenty-five years of the largest editions, drawn as a score and played as one. */
export function editionScore({editions, months}, {invalidation}) {
  const total = edition => edition.people.map((value, i) => value + edition.bots[i]);
  const sum = series => series.reduce((a, b) => a + b, 0);
  const voices = Object.entries(editions).filter(([, {people}]) => people)
    .map(([wiki, edition]) => ({wiki, series: total(edition), surges: edition.surges}))
    .sort((a, b) => sum(b.series) - sum(a.series))
    .map((voice, rank, all) => ({...voice, rank, accents: accents(voice.series), pitch: pitch(rank, all.length)}));
  const surges = new Map();
  for (const {wiki, surges: list, rank} of voices) {
    for (const [index, title, edits] of list) {
      if (!(surges.get(index)?.edits >= edits)) surges.set(index, {wiki, title, edits, rank});
    }
  }

  const height = PEAK + voices.length * ROW;
  const clipId = "score-played-" + Math.random().toString(36).slice(2);
  const played = svg`<rect x="0" y="0" width="0" height=${height}></rect>`;
  const shapes = () => voices.map(({series, rank}) => svg`<path data-rank=${rank} d=${ridge(series, rank)}></path>`);
  const coming = shapes();
  const heard = shapes();
  const drawing = svg`<svg viewBox=${`0 0 ${months - 1} ${height}`} preserveAspectRatio="none" aria-hidden="true">
    <defs><clipPath id=${clipId}>${played}</clipPath></defs>
    <g class="score-coming">${coming}</g>
    <g class="score-heard" clip-path=${`url(#${clipId})`}>${heard}</g>
  </svg>`;
  const labels = voices.map(({wiki}) => html`<button type="button" aria-pressed="false">${editionName(wiki)}</button>`);
  const play = html`<button type="button" class="exp-button is-primary">Play 25 years</button>`;
  const sound = html`<input type="checkbox" checked>`;
  const scrubber = html`<input type="range" min="0" max=${months - 1} value="0" aria-label="Month">`;
  const clock = html`<strong class="score-clock"></strong>`;
  const headline = html`<p class="score-headline"></p>`;
  const head = html`<div class="score-head"></div>`;
  const root = html`<div class="score">
    <div class="score-controls">${play}<label>${sound} Sound</label>${clock}</div>
    ${headline}
    <div class="score-sheet" style=${{"--voices": voices.length}}>
      <div class="score-labels" role="group" aria-label="Listen to one edition">${labels}</div>
      <div class="score-plot">${drawing}${head}</div>
      ${scrubber}
    </div>
    ${shareBar({id: "score"})}
  </div>`;

  let synth;
  let timer;
  let month = 0;
  let solo = null;
  let lastHeadline = -Infinity;

  function draw() {
    const share = month / (months - 1);
    played.setAttribute("width", month);
    head.style.left = 100 * share + "%";
    scrubber.value = month;
    clock.textContent = monthName.format(new Date(Date.UTC(2001, month)));
    scrubber.setAttribute("aria-valuetext", clock.textContent);
  }

  function announce({wiki, title, edits}) {
    lastHeadline = month;
    headline.replaceChildren(html`<a href=${articleUrl(wiki, title)} dir="auto">${title.replaceAll("_", " ")}</a>
      <span>${edits.toLocaleString("en")} edits in one week on ${fullEditionName(wiki)}, ${clock.textContent}</span>`);
  }

  function soundMonth() {
    const audible = synth && sound.checked;
    for (const voice of voices) {
      const loudness = solo == null || solo === voice.rank ? voice.accents[month] : 0;
      labels[voice.rank].classList.toggle("is-sounding", loudness > 0);
      if (audible && loudness) synth.voice(voice.pitch, loudness);
    }
    const surge = solo == null ? surges.get(month)
      : voices[solo].surges.filter(([index]) => index === month)
        .map(([, title, edits]) => ({wiki: voices[solo].wiki, title, edits, rank: solo}))
        .sort((a, b) => b.edits - a.edits)[0];
    if (surge && (solo != null || month - lastHeadline >= HEADLINE_MONTHS)) {
      announce(surge);
      if (audible) synth.bell(voices[surge.rank].pitch * 4);
    }
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    play.textContent = month >= months - 1 ? "Play again" : month ? "Continue" : "Play 25 years";
    labels.forEach(label => label.classList.remove("is-sounding"));
  }

  play.addEventListener("click", async () => {
    if (timer) return stop();
    if (month >= months - 1) month = 0;
    lastHeadline = -Infinity;
    play.textContent = "Pause";
    timer = setInterval(() => {
      if (month >= months - 1 || !root.isConnected) return stop();
      month += 1;
      draw();
      soundMonth();
    }, STEP_SECONDS * 1000);
    try {
      synth ??= createSynth();
      await synth.context.resume();
    } catch {
      // The score still plays as a picture where audio is unavailable.
      synth = null;
    }
  });
  scrubber.addEventListener("input", () => {
    month = Number(scrubber.value);
    lastHeadline = -Infinity;
    draw();
    if (!timer) stop();
  });
  labels.forEach((label, rank) => label.addEventListener("click", () => {
    solo = solo === rank ? null : rank;
    lastHeadline = -Infinity;
    labels.forEach((other, i) => other.setAttribute("aria-pressed", String(i === solo)));
    for (const path of [...coming, ...heard]) path.classList.toggle("is-muted", solo != null && Number(path.dataset.rank) !== solo);
  }));
  invalidation.then(() => { stop(); synth?.context.close(); });
  headline.textContent = "Press play. An edition sounds when it is busier than its own past year; a bell marks a page everyone suddenly edits.";
  draw();
  return root;
}
