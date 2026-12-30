import {FileAttachment} from "observablehq:stdlib";

// One set of files per project keeps a page about Wikipedia as light as it was.
// The framework finds attachments by reading the source, so every name is spelled out.
const FILES = {
  cohorts: {
    wikipedia: () => FileAttachment("../cohort-data.json"),
    wiktionary: () => FileAttachment("../projects/wiktionary/cohorts.json"),
    wikisource: () => FileAttachment("../projects/wikisource/cohorts.json"),
    wikiquote: () => FileAttachment("../projects/wikiquote/cohorts.json"),
    wikibooks: () => FileAttachment("../projects/wikibooks/cohorts.json"),
  },
  experiments: {
    wikipedia: () => FileAttachment("../experiments-data.json"),
    wiktionary: () => FileAttachment("../projects/wiktionary/experiments.json"),
    wikisource: () => FileAttachment("../projects/wikisource/experiments.json"),
    wikiquote: () => FileAttachment("../projects/wikiquote/experiments.json"),
    wikibooks: () => FileAttachment("../projects/wikibooks/experiments.json"),
  },
  accounts: {
    wikipedia: () => FileAttachment("../account-data.json"),
    wiktionary: () => FileAttachment("../projects/wiktionary/accounts.json"),
    wikisource: () => FileAttachment("../projects/wikisource/accounts.json"),
    wikiquote: () => FileAttachment("../projects/wikiquote/accounts.json"),
    wikibooks: () => FileAttachment("../projects/wikibooks/accounts.json"),
  },
  surges: {
    wikipedia: () => FileAttachment("../projects/wikipedia/surges.json"),
    wiktionary: () => FileAttachment("../projects/wiktionary/surges.json"),
    wikisource: () => FileAttachment("../projects/wikisource/surges.json"),
    wikiquote: () => FileAttachment("../projects/wikiquote/surges.json"),
    wikibooks: () => FileAttachment("../projects/wikibooks/surges.json"),
  },
  roles: {
    wikipedia: () => FileAttachment("../projects/wikipedia/roles.json"),
    wiktionary: () => FileAttachment("../projects/wiktionary/roles.json"),
    wikisource: () => FileAttachment("../projects/wikisource/roles.json"),
    wikiquote: () => FileAttachment("../projects/wikiquote/roles.json"),
    wikibooks: () => FileAttachment("../projects/wikibooks/roles.json"),
  },
  overview: {
    wikipedia: () => FileAttachment("../portfolio.json"),
    wiktionary: () => FileAttachment("../projects/wiktionary/overview.json"),
    wikisource: () => FileAttachment("../projects/wikisource/overview.json"),
    wikiquote: () => FileAttachment("../projects/wikiquote/overview.json"),
    wikibooks: () => FileAttachment("../projects/wikibooks/overview.json"),
  },
};
const loaded = new Map();

/** The data that a kind of page needs for one project, read once. A failed read can be tried again. */
export function loadProjectFile(kind, {id}) {
  const file = FILES[kind][id];
  if (!loaded.has(file)) loaded.set(file, file().json().catch(error => { loaded.delete(file); throw error; }));
  return loaded.get(file);
}
