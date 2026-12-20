import {readPersistedFilters, writePersistedFilters} from "./filter-storage.js";
import {html} from "npm:htl@1.0.0";

const storageKey = "wiki-econ.views.v1";

export function savedViews() {
  try {
    const list = readPersistedFilters(storageKey);
    if (!Array.isArray(list)) return [];
    return list.filter(item => typeof item?.url === "string" && item.url.startsWith("/")
      && new URL(item.url, location.origin).origin === location.origin
      && typeof item.title === "string" && typeof item.note === "string").slice(0, 40);
  } catch {
    return [];
  }
}

export function persist(views, status) {
  if (writePersistedFilters(views, storageKey)) return true;
  status.textContent = "Browser storage unavailable. Copy the link instead.";
  return false;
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
