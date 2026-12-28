import {NAMESPACE_NAMES} from "./namespace-names.js";
import {contentNamespaces, parseWiki} from "./wiki-projects.js";

const LABELS = {
  0: "Article", 1: "Talk", 2: "User", 3: "User Talk",
  4: "Wikipedia", 5: "Wikipedia Talk", 6: "File", 7: "File Talk",
  8: "MediaWiki", 9: "MediaWiki Talk", 10: "Template", 11: "Template Talk",
  12: "Help", 13: "Help Talk", 14: "Category", 15: "Category Talk",
  100: "Portal", 101: "Portal Talk",
  710: "TimedText", 711: "TimedText Talk",
  828: "Module", 829: "Module Talk",
  1728: "Event", 1729: "Event Talk",
  2300: "Gadget", 2301: "Gadget definition", 2302: "Gadget Talk",
  2303: "Gadget definition Talk",
  2600: "Topic"
};

const PROOFREADING = {250: "Page", 251: "Page Talk", 252: "Index", 253: "Index Talk"};

/** The name of a namespace. Outside Wikipedia the numbers from 100 mean something else in each edition. */
export function nsLabel(n, wiki = "enwiki") {
  if (n == null) return "(no namespace)";
  const {project} = parseWiki(wiki) ?? {};
  if (!project || project.id === "wikipedia") return LABELS[n] ?? `ns ${n}`;
  if (n === 0) return "Main";
  if (n === 4 || n === 5) return LABELS[n].replace("Wikipedia", project.name);
  // The two namespaces of the proofreading tool have the same number and name in most editions that use them.
  if (project.id === "wikisource" && PROOFREADING[n]) return PROOFREADING[n];
  if (n < 100 || LABELS[n] && n >= 700) return LABELS[n] ?? `ns ${n}`;
  const own = NAMESPACE_NAMES[wiki]?.[n - n % 2];
  if (own) return n % 2 ? `${own} Talk` : own;
  return `ns ${n}`;
}

/** What the content of an edition is called in a sentence. */
export function contentName(wiki) {
  return parseWiki(wiki)?.project.id === "wikipedia" ? "article" : "content page";
}

/** Wikisource keeps most of its work outside the main namespace, which its figures have to say. */
export function contentNote(wiki) {
  return parseWiki(wiki)?.project.id === "wikisource" && contentNamespaces(wiki).length > 1 ? "Content pages include proofread pages, which this project keeps in their own namespaces." : "";
}
