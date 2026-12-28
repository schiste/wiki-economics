import {plain} from "./edition-index.js";
import {PROJECTS} from "./wiki-projects.js";

const EXACT = 90;

/** Split "wikt:fr", "fr:wikt", "fr.wiktionary.org" or "French Wiktionary" into its projects and the rest. */
function readQuery(query) {
  const typed = plain(query).replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const shortcut = /[:.]/.test(typed);
  const words = typed.split(/[\s:.]+/).filter(word => word && !(shortcut && ["www", "m", "org"].includes(word)));
  const matches = [
    // A single letter is a project only in a shortcut such as "s:de".
    word => PROJECTS.filter(({prefixes}) => prefixes.includes(word) && (shortcut || word.length > 1)),
    word => PROJECTS.filter(({id}) => id.startsWith(word) && word.length > (shortcut && words.length > 1 ? 1 : 2)),
  ];
  for (const named of matches) {
    const at = words.findIndex(word => named(word).length);
    if (at >= 0) return {projects: named(words[at]), text: words.toSpliced(at, 1).join(" ")};
  }
  return {projects: PROJECTS, text: words.join(" ")};
}

/** The best match first; Wikipedia comes before the other projects when a language matches equally well. */
export function searchEditions(index, query, limit = 10) {
  const {projects, text} = readQuery(query);
  if (!text && projects === PROJECTS) return {found: [], missing: [], more: 0};
  const score = ({code, codes, names}) => !text ? 1 : text === code ? 120 : codes.includes(text) ? 100
    : names.includes(text) ? EXACT : names.some(name => name.startsWith(text)) ? 70
    : names.some(name => name.includes(" " + text)) ? 60 : code.startsWith(text) || codes.some(other => other.startsWith(text)) ? 50
    : text.length > 2 && names.some(name => name.includes(text)) ? 20 : 0;
  const matches = index.filter(({project}) => projects.includes(project)).map(item => ({...item, score: score(item)}))
    .filter(item => item.score).sort((a, b) => b.score - a.score || PROJECTS.indexOf(a.project) - PROJECTS.indexOf(b.project)
      || a.names[0].localeCompare(b.names[0]));
  const found = matches.filter(({published}) => published);
  // A near miss is only worth mentioning when nothing published matches.
  const missing = matches.filter(item => !item.published && (item.score >= EXACT || !found.length));
  return {found: found.slice(0, limit).map(({wiki}) => wiki), missing: missing.slice(0, 4).map(({wiki}) => wiki), more: Math.max(0, found.length - limit)};
}
