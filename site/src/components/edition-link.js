const EDITION_PAGES = new Set(["/labor", "/cohorts", "/account-creations", "/gdp", "/edit-variation",
  "/inequality", "/business", "/patrol", "/experiments"]);
/** Dates and namespaces belong to the edition shown before; the next one starts with its own. */
const EDITION_FILTERS = ["start", "end", "ns", "year"];

/** Where choosing an edition leads: the same page about that edition, or its activity. */
export function editionLink(href, wiki) {
  const url = new URL(href);
  const page = url.pathname.replace(/\.html$/, "");
  if (page === "/compare") {
    const others = (url.searchParams.get("wikis") ?? "").split(",").filter(other => other && other !== wiki);
    // On its own, an edition is compared with the one the page suggests.
    url.searchParams.delete("wikis");
    url.searchParams.set(...others.length ? ["wikis", [...others.slice(-4), wiki].join(",")] : ["wiki", wiki]);
    return url.href;
  }
  if (!EDITION_PAGES.has(page)) return new URL("/gdp?wiki=" + wiki, url).href;
  for (const name of EDITION_FILTERS) url.searchParams.delete(name);
  url.searchParams.set("wiki", wiki);
  return url.href;
}
