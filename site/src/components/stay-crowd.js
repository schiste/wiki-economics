import {html} from "npm:htl@1.0.0";

const PEOPLE = 100;
const ROW = 10;

/**
 * One hundred people in rows of ten. While `onPick` accepts guesses, pressing or
 * sliding over the crowd picks how many of them stay.
 */
export function stayCrowd(onPick) {
  const people = Array.from({length: PEOPLE}, () => html`<i></i>`);
  const element = html`<div class="stays-crowd" aria-hidden="true">${people}</div>`;
  const pick = event => {
    const box = element.getBoundingClientRect();
    const cell = (position, size) => Math.min(ROW - 1, Math.max(0, Math.floor(ROW * position / size)));
    onPick(cell(event.clientY - box.top, box.height) * ROW + cell(event.clientX - box.left, box.width) + 1);
  };
  element.addEventListener("pointerdown", event => { if (event.pointerType === "mouse") element.setPointerCapture(event.pointerId); });
  element.addEventListener("pointermove", event => { if (event.buttons) pick(event); });
  // A tap that turns into a scroll never becomes a click, so scrolling past does not change the guess.
  element.addEventListener("click", pick);
  return Object.assign(element, {
    /** Colour the people who stay, and mark the seats covered by the guess. */
    show(staying, guess = 0) {
      people.forEach((person, i) => {
        person.classList.toggle("is-gone", i >= staying);
        person.classList.toggle("is-guess", i < guess);
      });
    }
  });
}

/** Run `draw` with a share of the way through, from 0 to 1. Returns a function that jumps to the end. */
export function play(duration, draw, done) {
  const began = performance.now();
  let frame;
  const finish = () => { cancelAnimationFrame(frame); draw(1); done(); };
  const tick = now => {
    // A frame can carry a timestamp from just before the click.
    const share = Math.max(0, now - began) / duration;
    if (share >= 1) return finish();
    draw(share);
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return {finish, cancel: () => cancelAnimationFrame(frame)};
}
