import {CONTENT_NAMESPACES, PROJECTS} from "./wiki-project-data.js";

export {PROJECTS};

/** "frwikiquote" as its project and language code, "fr"; undefined for anything else. */
export function parseWiki(wiki) {
  const project = PROJECTS.find(({suffix}) => wiki.endsWith(suffix) && wiki.length > suffix.length);
  return project && {project, language: wiki.slice(0, -project.suffix.length)};
}

/** The database name of a project's edition: "wiktionary" and "fr" give "frwiktionary". */
export function wikiId(projectId, language) {
  return language.replaceAll("-", "_") + PROJECTS.find(({id}) => id === projectId).suffix;
}

/** The public address, such as "https://fr.wiktionary.org". */
export function wikiAddress(wiki) {
  const {project, language} = parseWiki(wiki);
  return `https://${language.replaceAll("_", "-")}.${project.domain}`;
}

/** Namespaces holding the project's content: articles, entries, or proofread pages. */
export function contentNamespaces(wiki) {
  return CONTENT_NAMESPACES[wiki] ?? [0];
}
