// Written by scripts/generate-wiki-projects.cjs from config/wikimedia-projects.json.
export const PROJECTS = [
  {"id":"wikipedia","name":"Wikipedia","suffix":"wiki","domain":"wikipedia.org","prefixes":["w","wikipedia"],"themes":true},
  {"id":"wiktionary","name":"Wiktionary","suffix":"wiktionary","domain":"wiktionary.org","prefixes":["wikt","wiktionary"],"themes":false},
  {"id":"wikisource","name":"Wikisource","suffix":"wikisource","domain":"wikisource.org","prefixes":["s","wikisource"],"themes":false},
  {"id":"wikiquote","name":"Wikiquote","suffix":"wikiquote","domain":"wikiquote.org","prefixes":["q","wikiquote"],"themes":false},
  {"id":"wikibooks","name":"Wikibooks","suffix":"wikibooks","domain":"wikibooks.org","prefixes":["b","wikibooks"],"themes":false},
];

/** Editions whose content is not only in the main namespace, 0. */
export const CONTENT_NAMESPACES = {
  enwikisource: [0,102,104,106,114],
};
