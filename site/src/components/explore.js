import {relatedView} from "./view-links.js";
import {html} from "npm:htl@1.0.0";

const storageKey = "wiki-econ.views.v1";

export function savedViews() {
  try {
    const list = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(list)) return [];
    return list.filter(item => typeof item?.url === "string" && item.url.startsWith("/")
      && new URL(item.url, location.origin).origin === location.origin
      && typeof item.title === "string" && typeof item.note === "string").slice(0, 40);
  } catch {
    return [];
  }
}

function persist(views, status) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(views));
    return true;
  } catch {
    status.textContent = "Browser storage unavailable. Copy the link instead.";
    return false;
  }
}

export function library() {
  const panel = html`<div class="view-library"></div>`;
  function refresh() {
    const items = savedViews();
    panel.replaceChildren();
    if (!items.length) panel.append("Use Save view on a dashboard to start a collection.");
    for (const item of items) {
      const remove = html`<button type="button" class="view-action">Remove</button>`;
      const status = html`<span role="status"></span>`;
      remove.onclick = () => {
        if (persist(items.filter(v => v.url !== item.url), status)) refresh();
      };
      panel.append(html`<article><a href=${item.url}>${item.title}</a><p>${item.note}</p>${remove} ${status}</article>`);
    }
  }
  refresh();
  return panel;
}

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
  "/labor": ["/cohorts", "How long do newcomers stay?", "churn"],
  "/cohorts": ["/compare", "How do cohorts differ across languages?", "retention"],
  "/gdp": ["/inequality", "Who makes half the edits?", "bytes"],
  "/business": ["/labor", "Is the community growing?", "revert"],
  "/inequality": ["/gdp", "What do these editors produce?", "concentration"],
  "/edit-variation": ["/gdp", "How much content remains?", "namespace"],
  "/patrol": ["/business", "How many edits survive?", "patrol"],
  "/account-creations": ["/cohorts?wiki=svwiki", "How long do Swedish editors stay?", "active"],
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
  const copy = html`<button type="button">Copy link</button>`;
  copy.onclick = () => copyLink(status);
  const save = html`<button type="button">Save view</button>`;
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
  const tools = html`<div class="view-tools">${badge}${copy}${save}<a href=${"/learn#" + next[2]}>Reading guide</a>${status}${dialog}</div>`;
  main.querySelector("h1")?.after(tools);
  main.append(html`<nav class="follow-up" aria-label="Explore next"><a href=${next[0]}>${next[1]} →</a>
    <a href="/coverage">Data coverage</a></nav>`);
}
