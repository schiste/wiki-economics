import {html} from "npm:htl@1.0.0";
import {monthWords} from "./role-history.js";

/** A slider through months such as "2005-03", with a button that plays them. `show` gets the number of the month. */
export function monthPlayer(months, show, invalidation) {
  const last = months.length - 1;
  const slider = html`<input type="range" min="0" max=${last} value=${last} step="1" aria-label="Month">`;
  const month = html`<output></output>`;
  const play = html`<button type="button" class="key-play">Play</button>`;
  let timer;

  function move(to) {
    slider.value = to;
    month.textContent = monthWords(months[to]);
    slider.setAttribute("aria-valuetext", month.textContent);
    show(to);
  }
  const stop = () => { clearInterval(timer); timer = undefined; play.textContent = "Play"; };
  play.addEventListener("click", () => {
    if (timer) return stop();
    if (Number(slider.value) === last) move(0);
    play.textContent = "Pause";
    timer = setInterval(() => Number(slider.value) < last ? move(Number(slider.value) + 1) : stop(), 60);
  });
  slider.addEventListener("input", () => { stop(); move(Number(slider.value)); });
  invalidation?.then(stop);
  move(last);
  return Object.assign(html`<div class="key-controls">${play}${slider}${month}</div>`, {move: to => { stop(); move(to); }});
}
