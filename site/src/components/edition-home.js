import {readPersistedFilters} from "./filter-storage.js";
import {parseWiki} from "./wiki-projects.js";

/** The edition to show first: the one asked for, else the one in English, else the first of the list. */
export function homeEdition(wikis, wanted) {
  return wikis.includes(wanted) ? wanted : wikis.find(wiki => parseWiki(wiki)?.language === "en") ?? wikis[0];
}

/** The edition in the address, or else the last one that was looked at. */
export function rememberedEdition() {
  return new URLSearchParams(location.search).get("wiki") ?? readPersistedFilters()?.wiki;
}

/** The project of an edition; Wikipedia when there is none. */
export function projectOf(wiki) {
  return (parseWiki(wiki ?? "") ?? parseWiki("enwiki")).project;
}
