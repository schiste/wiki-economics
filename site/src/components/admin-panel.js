import {html} from "npm:htl@1.0.0";

/**
 * A page section that redraws only when its content changes. Status arrives
 * every few seconds, so a redraw must not close what the operator opened, take
 * the keyboard focus, or erase a form they are filling in.
 */
export function createPanel(className, label) {
  const element = html`<section class=${className} aria-label=${label}></section>`;
  let shown = null;
  let latest = null;
  let pressed = false;

  function busy() {
    return pressed || element.querySelector("form[data-edited]") || document.activeElement?.closest("form, select") && element.contains(document.activeElement);
  }

  function draw() {
    if (!latest || latest.key === shown || busy()) return;
    const opened = new Set([...element.querySelectorAll("details[open]")].map(node => node.dataset.key));
    const active = element.contains(document.activeElement) ? document.activeElement : null;
    const caret = active?.matches("input[type=search]") ? active.selectionStart : null;
    shown = latest.key;
    element.replaceChildren(...[latest.build()].flat(Infinity).filter(Boolean));
    for (const node of element.querySelectorAll("details[data-key]")) if (opened.has(node.dataset.key)) node.open = true;
    if (!active?.dataset.key) return;
    const again = [...element.querySelectorAll("[data-key]")].find(node => node.dataset.key === active.dataset.key);
    again?.focus({preventScroll: true});
    if (caret !== null) again?.setSelectionRange(caret, caret);
  }

  // Replacing a button between press and release would swallow the click.
  element.addEventListener("pointerdown", () => {
    pressed = true;
    const release = () => setTimeout(() => { pressed = false; draw(); });
    addEventListener("pointerup", release, {once: true});
    addEventListener("pointercancel", release, {once: true});
  });
  element.addEventListener("focusout", () => setTimeout(draw));
  element.addEventListener("input", event => event.target.closest("form")?.setAttribute("data-edited", ""));
  return {
    element,
    update(content, build) {
      element.hidden = content == null;
      if (element.hidden) return this.reset();
      latest = {key: JSON.stringify(content), build};
      draw();
    },
    /** Empty the panel, including unsaved edits; the next update fills it. */
    reset() {
      element.replaceChildren();
      latest = shown = null;
    },
  };
}

/** Buttons for the suggested next steps; the first one is the main action. */
export function nextButtons(steps, run, {scope, main = true}) {
  return steps.map((step, i) => html`<button type="button" class=${main && i === 0 ? "admin-button is-main" : "admin-button"}
    data-key=${`${scope}:${step.action}`} onclick=${() => run(step)}>${step.label}</button>`);
}
