import {html} from "npm:htl@1.0.0";
import {THEME_TOPICS} from "./theme-topics.js";

/** Explains a theme when its name around a drawing is pointed at, tapped or focused. */
export function themeTips(stage, drawing, directions, {guide, more}) {
  const tip = html`<div class="theme-tip" role="status" hidden></div>`;
  const labels = [...drawing.querySelectorAll(".tree-axis")];
  let closing;
  const hide = () => { tip.hidden = true; };
  // Leaves time to move the pointer from the name to the link.
  const leave = () => { clearTimeout(closing); closing = setTimeout(hide, 250); };
  const show = (label, {id, label: name, about}) => {
    clearTimeout(closing);
    tip.replaceChildren(html`<strong>${name}</strong><p>${about ?? THEME_TOPICS[id].about}</p>
      <a href=${guide.includes("#") ? guide : `${guide}#which-topics-make-up-each-theme`}>${more}</a>`);
    tip.hidden = false;
    const [box, at] = [stage, label].map(node => node.getBoundingClientRect());
    const left = Math.min(Math.max(0, at.left - box.left + at.width / 2 - tip.offsetWidth / 2), box.width - tip.offsetWidth);
    // Below the name, or above it at the bottom of the drawing.
    const top = at.top - box.top > box.height / 2 ? at.top - box.top - tip.offsetHeight - 6 : at.bottom - box.top + 6;
    Object.assign(tip.style, {left: `${left}px`, top: `${top}px`});
  };
  labels.forEach((label, i) => {
    label.setAttribute("tabindex", 0);
    label.setAttribute("role", "button");
    label.setAttribute("aria-label", `${directions[i].label}: what it covers`);
    for (const type of ["pointerenter", "focus", "click"]) label.addEventListener(type, () => show(label, directions[i]));
    for (const type of ["pointerleave", "blur"]) label.addEventListener(type, leave);
    label.addEventListener("keydown", event => { if (event.key === "Escape") hide(); });
  });
  tip.addEventListener("pointerenter", () => clearTimeout(closing));
  tip.addEventListener("pointerleave", leave);
  tip.addEventListener("focusin", () => clearTimeout(closing));
  tip.addEventListener("focusout", leave);
  stage.append(tip);
}
