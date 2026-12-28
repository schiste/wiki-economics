// Loaded on every page, so it stays small: the search itself arrives when it is first opened.
let search;

function openSearch() {
  search ??= import("./search-dialog.js").then(({createSearchDialog}) => createSearchDialog()).catch(error => {
    search = undefined;
    throw error;
  });
  return search.then(open => open());
}

function searchButton(className, label) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.title = "Find an edition (press /)";
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-label", "Find an edition");
  button.setAttribute("aria-keyshortcuts", "/");
  button.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 21 21"/></svg>' + label;
  button.addEventListener("click", openSearch);
  return button;
}

if (!location.pathname.startsWith("/admin")) {
  document.addEventListener("DOMContentLoaded", () => {
    const menu = document.querySelector("#observablehq-sidebar > ol");
    menu?.after(searchButton("sidebar-search", "<span>Find an edition</span><kbd>/</kbd>"));
    document.querySelector(".mobile-menu-button")?.before(searchButton("masthead-search", ""));
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
    if (event.target.closest?.("input, textarea, select, [contenteditable]") || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    openSearch();
  });
}
