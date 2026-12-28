import {parseWiki} from "./wiki-projects.js";

const detailed = new Set(["/labor", "/gdp", "/business", "/inequality", "/patrol"]);
const bucketPages = new Set(["/labor", "/gdp", "/business", "/cohorts"]);

/** Only transfer controls whose units and populations are compatible. */
export function relatedView(source, destination) {
  const target = new URL(destination);
  if (target.origin !== source.origin || target.pathname === source.pathname ||
      target.searchParams.has("wiki") || target.searchParams.has("wikis")) return target;
  const from = source.searchParams;
  const wiki = from.get("wiki") ?? from.get("wikis")?.split(",")[0];
  const edition = /^[a-z0-9_]+$/.test(wiki ?? "") && parseWiki(wiki);
  // The overview of the project being read; Wikipedia has the plain address.
  if (target.pathname === "/" && edition && edition.project.id !== "wikipedia") target.searchParams.set("project", edition.project.id);
  if (!detailed.has(target.pathname) && !["/cohorts", "/edit-variation", "/compare", "/account-creations", "/experiments"].includes(target.pathname)) return target;
  if (!edition) return target;
  target.searchParams.set("wiki", wiki);
  if (detailed.has(source.pathname) && detailed.has(target.pathname)) {
    for (const key of ["types", "gran", "start", "end", "ns"]) {
      if (key === "ns" && ["/labor", "/inequality"].includes(target.pathname)) continue;
      if (from.has(key)) target.searchParams.set(key, from.get(key));
    }
  }
  if (bucketPages.has(source.pathname) && bucketPages.has(target.pathname) && from.has("activityTiers")) {
    const tiers = from.get("activityTiers");
    if (source.pathname === "/cohorts") {
      target.searchParams.set("gran", "year");
      target.searchParams.set("types", "registered");
      if (!tiers.split(",").includes("0 edits")) target.searchParams.set("activityTiers", tiers);
    } else if (target.pathname !== "/cohorts" || from.get("gran") === "year") {
      target.searchParams.set("activityTiers", tiers);
    }
  }
  return target;
}
