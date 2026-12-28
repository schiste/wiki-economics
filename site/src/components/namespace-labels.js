import {contentNamespaces, parseWiki} from "./wiki-projects.js";

const LABELS = {
  0: "Article", 1: "Talk", 2: "User", 3: "User Talk",
  4: "Wikipedia", 5: "Wikipedia Talk", 6: "File", 7: "File Talk",
  8: "MediaWiki", 9: "MediaWiki Talk", 10: "Template", 11: "Template Talk",
  12: "Help", 13: "Help Talk", 14: "Category", 15: "Category Talk",
  100: "Portal", 101: "Portal Talk",
  828: "Module", 829: "Module Talk",
  1728: "Draft", 1729: "Draft Talk",
  2300: "Gadget", 2301: "Gadget definition", 2302: "Gadget Talk",
  2303: "Gadget definition Talk"
};

const PROOFREADING = {250: "Page", 251: "Page Talk", 252: "Index", 253: "Index Talk"};

/** The name of a namespace. Outside Wikipedia the numbers from 100 mean something else in each edition. */
export function nsLabel(n, wiki = "enwiki") {
  if (n == null) return "(no namespace)";
  const {project} = parseWiki(wiki) ?? {};
  if (!project || project.id === "wikipedia") return LABELS[n] ?? `ns ${n}`;
  if (n === 0) return "Main";
  if (n === 4 || n === 5) return LABELS[n].replace("Wikipedia", project.name);
  // The two namespaces of the proofreading tool have the same number and name in every edition that uses them.
  if (project.id === "wikisource" && PROOFREADING[n]) return PROOFREADING[n];
  if (n < 100 || n >= 800) return LABELS[n] ?? `ns ${n}`;
  return contentNamespaces(wiki).includes(n) ? `Content (ns ${n})` : `ns ${n}`;
}

/** What the content of an edition is called in a sentence. */
export function contentName(wiki) {
  return parseWiki(wiki)?.project.id === "wikipedia" ? "article" : "content page";
}

/** Wikisource keeps most of its work outside the main namespace, which its figures have to say. */
export function contentNote(wiki) {
  return parseWiki(wiki)?.project.id === "wikisource" && contentNamespaces(wiki).length > 1 ? "Content pages include proofread pages, which this project keeps in their own namespaces." : "";
}
