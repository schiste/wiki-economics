import {wikiAddress} from "./wiki-projects.js";

/** Address of a page on its own edition; titles come from the dumps with underscores. */
export function articleUrl(wiki, title) {
  return `${wikiAddress(wiki)}/wiki/${encodeURIComponent(title)}`;
}
