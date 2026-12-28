import {html} from "npm:htl@1.0.0";

export function bucketActions(input, options, bulk = true) {
  const boxes = [...input.querySelectorAll('input[type="checkbox"]')];
  function pick(predicate) {
    boxes.forEach((box, i) => { box.checked = predicate(i); });
    input.dispatchEvent(new Event("input", {bubbles: true}));
  }
  boxes.forEach((box, index) => {
    const only = html`<button type="button" class="only-tier" aria-label=${"Only " + options[index]}>Only</button>`;
    only.onclick = event => { event.preventDefault(); event.stopPropagation(); pick(i => i === index); };
    // The group heading supplies the unit. Keep full labels in accessible
    // names and in the underlying selection and URL values.
    const label = box.closest("label");
    box.setAttribute("aria-label", options[index]);
    label.replaceChildren(box, options[index].replace(/ edits?$/, ""));
    label.after(only);
    const group = html`<div class="tier-choice"></div>`;
    only.before(group);
    group.append(label, only);
  });
  input.classList.add("activity-options");
  if (bulk) {
    const all = html`<button type="button">Select all</button>`;
    const none = html`<button type="button">Clear all</button>`;
    all.onclick = () => pick(() => true);
    none.onclick = () => pick(() => false);
    input.append(html`<span class="tier-actions">${all}${none}</span>`);
  }
}

export function rangeActions(start, end, bounds, dispatch) {
  const choices = html`<span class="range-actions"></span>`;
  for (const [label, months] of [["12 months", 12], ["5 years", 60], ["All history", 0]]) {
    const button = html`<button type="button">${label}</button>`;
    button.onclick = () => {
      const {mn, mx} = bounds();
      if (!mx || !mn) return;
      const [year, month] = mx.split("-").map(Number);
      const from = months ? new Date(Date.UTC(year, month - months, 1)).toISOString().slice(0, 7) : mn;
      start.value = from < mn ? mn : from;
      end.value = mx;
      dispatch();
    };
    choices.append(button);
  }
  return choices;
}
