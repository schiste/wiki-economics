import {relatedView} from "./view-links.js";
import {html} from "npm:htl@1.0.0";

import {savedViews, persist} from "./saved-views.js";

export async function copyLink(status, hash = "") {
  const url = new URL(location.href);
  if (hash) url.hash = hash;
  try {
    await navigator.clipboard.writeText(url.href);
    status.textContent = "Link copied";
  } catch {
    const field = html`<input readonly aria-label="Copy this link" value=${url.href}>`;
    status.replaceChildren(field);
    field.select();
  }
}

const connections = {
  "/": ["/compare", "Compare Wikipedia editions", "active"],
  "/labor": ["/cohorts", "How long do newcomers stay?", "churn"],
  "/cohorts": ["/compare", "How do cohorts differ across languages?", "retention"],
  "/gdp": ["/inequality", "Who makes half the edits?", "bytes"],
  "/business": ["/labor", "Is the community growing?", "revert"],
  "/inequality": ["/gdp", "What do these editors produce?", "concentration"],
  "/edit-variation": ["/gdp", "How much content remains?", "namespace"],
  "/patrol": ["/business", "How many edits survive?", "patrol"],
  "/account-creations": ["/cohorts", "How long do new editors stay?", "active"],
  "/compare": ["/cohorts", "Explore individual cohorts", "retention"],
};

export function installExploration() {
  const main = document.querySelector("main");
  const route = location.pathname.replace(/\.html$/, "");
  const next = connections[route];
  if (!main || !next || main.querySelector(".view-tools")) return;
  // Refresh at navigation time so a link reflects the last filter interaction.
  function transfer(event) {
    const link = event.target.closest?.("a[href]");
    if (!link || link.closest(".view-library")) return;
    link.dataset.baseUrl ??= link.href;
    const target = relatedView(new URL(location.href), link.dataset.baseUrl);
    if (target.href !== link.href) link.href = target.href;
  }
  document.addEventListener("click", transfer, true);
  document.addEventListener("contextmenu", transfer, true);
  document.addEventListener("auxclick", transfer, true);
  const status = html`<span role="status"></span>`;
  function icon(label, path, href) {
    const control = href ? html`<a href=${href}></a>` : html`<button type="button"></button>`;
    control.title = label;
    control.setAttribute("aria-label", label);
    control.className = "title-icon";
    control.append(html`<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`);
    return control;
  }
  const copy = icon("Copy link", "M10 14l4-4M8 11l-3 3a4 4 0 0 0 6 6l3-3M16 13l3-3a4 4 0 0 0-6-6l-3 3");
  copy.onclick = () => copyLink(status);
  const save = icon("Save view", "M6 3h12v18l-6-4-6 4z");
  const guide = icon("Reading guide", "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14", "/learn#" + next[2]);
  const download = icon("Download page data", "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5");
  const empty = html`<dialog class="view-dialog" aria-label="Download page data">
    <p>No CSV is available for this view.</p>
    <form method="dialog"><button type="button">Print or save as PDF</button><button>Close</button></form>
  </dialog>`;
  empty.querySelector("button").onclick = () => { empty.close(); window.print(); };
  download.setAttribute("aria-haspopup", "dialog");
  save.setAttribute("aria-haspopup", "dialog");
  download.onclick = () => {
    // Reactive cells replace the dialog when the selection changes.
    const options = main.querySelector("dialog.download-page");
    (options ?? empty).showModal();
  };
  const title = html`<input required maxlength="100" aria-label="View name">`;
  const note = html`<textarea maxlength="1000" placeholder="What changed? Add a date, event or observation." aria-label="Private note"></textarea>`;
  const feedback = html`<span role="status"></span>`;
  const cancel = html`<button type="button">Cancel</button>`;
  const dialog = html`<dialog class="view-dialog" aria-label="Save view"><form>
    <strong>Save on this browser</strong><label>Name ${title}</label>
    <label>Private note ${note}</label><small>Notes stay on this device. Shared links open the latest data.</small>
    <div><button type="submit">Save</button> ${cancel}</div>${feedback}</form></dialog>`;
  let url;
  save.onclick = () => {
    url = location.pathname + location.search + location.hash;
    const existing = savedViews().find(item => item.url === url);
    title.value = existing?.title ?? [main.querySelector("h1")?.innerText, new URL(location.href).searchParams.get("wiki")].filter(Boolean).join(" · ");
    note.value = existing?.note ?? "";
    feedback.textContent = "";
    dialog.showModal();
  };
  cancel.onclick = () => dialog.close();
  dialog.querySelector("form").onsubmit = event => {
    event.preventDefault();
    const others = savedViews().filter(item => item.url !== url);
    if (others.length >= 40) {
      feedback.textContent = "Remove a saved view before adding another.";
      return;
    }
    if (persist([{url, title: title.value, note: note.value}, ...others], feedback)) {
      status.textContent = "Saved on this browser";
      dialog.close();
    }
  };
  const badge = ["/account-creations", "/business", "/patrol"].includes(route)
    ? html`<span class="experimental">Experimental</span>` : "";
  const tools = html`<div class="view-tools" role="group" aria-label="View actions">${copy}${save}${guide}${download}</div>`;
  const heading = main.querySelector("h1");
  const row = html`<div class="view-heading"></div>`;
  heading.replaceWith(row);
  row.append(heading, tools, badge, status, dialog, empty);
  if (route === "/") return;
  main.append(html`<nav class="follow-up" aria-label="Explore next"><a href=${next[0]}>${next[1]}</a>
    <a href="/coverage">Data coverage</a></nav>`);
}
