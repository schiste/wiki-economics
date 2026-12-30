import {html} from "npm:htl@1.0.0";

let created = 0;

/** A choice whose options follow from data. It keeps what was asked for, also while an edition does not have it. */
export function laterSelect(label, key, format = String) {
  const id = `later-${++created}`;
  const select = html`<select id=${id}></select>`;
  const form = html`<form class="later-select"><label for=${id}>${label}</label>${select}</form>`;
  let wish = new URLSearchParams(location.search).get(key);
  let usual;
  form.addEventListener("submit", event => event.preventDefault());
  select.addEventListener("input", () => {
    wish = select.value;
    const url = new URL(location.href);
    if (wish === usual) url.searchParams.delete(key);
    else url.searchParams.set(key, wish);
    history.replaceState(history.state, "", url);
  });
  Object.defineProperty(form, "value", {get: () => select.value});
  return Object.assign(form, {
    offer(options, first) {
      usual = String(first);
      select.replaceChildren(...options.map(option => html`<option value=${option}>${format(option)}</option>`));
      select.value = options.map(String).includes(wish) ? wish : usual;
      form.dispatchEvent(new Event("input", {bubbles: true}));
    },
    choose(option) {
      select.value = option;
      select.dispatchEvent(new Event("input", {bubbles: true}));
    },
  });
}
