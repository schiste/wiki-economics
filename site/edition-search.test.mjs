import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {editionIndex} from "./src/components/edition-index.js";
import {searchEditions} from "./src/components/edition-search.js";
import {editionName, editionNamer, fullEditionName} from "./src/components/edition-name.js";
import {editionLink} from "./src/components/edition-link.js";
import {contentName, contentNote, nsLabel} from "./src/components/namespace-labels.js";

const published = ["enwiki", "frwiki", "dewiki", "eswiki", "simplewiki", "zh_yuewiki", "be_x_oldwiki", "nowiki", "mswiki", "sqwiki",
  "enwiktionary", "frwiktionary", "dewikisource", "itwikiquote", "eswikibooks"];
const known = JSON.parse(readFileSync(new URL("./src/wikimedia-editions.json", import.meta.url), "utf8"));
const index = editionIndex({published, missing: known.filter(wiki => !published.includes(wiki))});
const first = query => searchEditions(index, query).found[0];

test("a database name, a code, a shortcut and a name all lead to the edition", () => {
  for (const [query, wiki] of Object.entries({
    enwiki: "enwiki", "ENWIKI ": "enwiki", frwiktionary: "frwiktionary", dewikisource: "dewikisource",
    en: "enwiki", fr: "frwiki", "w:en": "enwiki", "en:w": "enwiki", "wikipedia:fr": "frwiki",
    "wikt:fr": "frwiktionary", "fr:wikt": "frwiktionary", "wiktionary:fr": "frwiktionary", ":wikt:fr:": "frwiktionary",
    "s:de": "dewikisource", "de:s": "dewikisource", "q:it": "itwikiquote", "it:q": "itwikiquote", "b:es": "eswikibooks",
    "fr.wiktionary.org": "frwiktionary", "https://de.m.wikisource.org/wiki/Hauptseite": "dewikisource",
    french: "frwiki", "French Wiktionary": "frwiktionary", "wiktionary french": "frwiktionary", "french wikt": "frwiktionary",
    "français": "frwiki", francais: "frwiki", "Espanol": "eswiki", "español wikibooks": "eswikibooks",
    "zh-yue": "zh_yuewiki", zh_yuewiki: "zh_yuewiki", yue: "zh_yuewiki", cantonese: "zh_yuewiki",
    "be-tarask": "be_x_oldwiki", nb: "nowiki", simple: "simplewiki", germ: "dewiki",
  })) assert.equal(first(query), wiki, query);
});

test("a language lists Wikipedia first and then the other projects", () => {
  assert.deepEqual(searchEditions(index, "en").found.slice(0, 2), ["enwiki", "enwiktionary"]);
  assert.deepEqual(searchEditions(index, "wikt:").found, ["enwiktionary", "frwiktionary"]);
  assert.deepEqual(searchEditions(index, "wiktionary").found, ["enwiktionary", "frwiktionary"]);
});

test("a single letter is a project only next to a colon", () => {
  assert.ok(!searchEditions(index, "s").found.every(wiki => wiki.endsWith("wikisource")));
  assert.equal(first("sq"), "sqwiki");
});

test("editions that are not published here are named, unknown ones are not", () => {
  assert.deepEqual(searchEditions(index, "svwiktionary"), {found: [], missing: ["svwiktionary"], more: 0});
  assert.deepEqual(searchEditions(index, "wikt:de"), {found: [], missing: ["dewiktionary"], more: 0});
  assert.ok(searchEditions(index, "french").missing.includes("frwikisource"));
  assert.deepEqual(searchEditions(index, "klingonese"), {found: [], missing: [], more: 0});
  assert.deepEqual(searchEditions(index, "  "), {found: [], missing: [], more: 0});
});

test("a long list is cut and says how much is left", () => {
  const {found, more} = searchEditions(index, "e", 1);
  assert.equal(found.length, 1);
  assert.ok(more > 0);
});

test("every known edition has a name and finds itself by its database name", () => {
  const all = editionIndex({published: known, missing: []});
  for (const wiki of known) {
    assert.equal(searchEditions(all, wiki).found[0], wiki);
    assert.match(fullEditionName(wiki), /^\p{Lu}[\p{L} '()-]+ (Wikipedia|Wiktionary|Wikisource|Wikiquote|Wikibooks)$/u, wiki);
  }
});

test("names say the project unless every edition is a Wikipedia", () => {
  assert.equal(editionName("frwiki"), "French");
  assert.equal(editionName("frwiktionary"), "French Wiktionary");
  assert.equal(editionName("arzwikibooks"), "Egyptian Arabic Wikibooks");
  assert.equal(editionName("all"), "All Wikipedias");
  assert.equal(editionNamer(["frwiki", "dewiki"])("frwiki"), "French");
  assert.equal(editionNamer(["frwiki", "frwiktionary"])("frwiki"), "French Wikipedia");
});

test("choosing an edition keeps the page, or opens its activity", () => {
  const to = (address, wiki) => editionLink("https://example.test" + address, wiki).replace("https://example.test", "");
  assert.equal(to("/labor?wiki=enwiki&gran=month&start=2020-01&end=2021-01&ns=0", "frwiktionary"), "/labor?wiki=frwiktionary&gran=month");
  assert.equal(to("/patrol.html", "frwiki"), "/patrol.html?wiki=frwiki");
  assert.equal(to("/", "frwiki"), "/gdp?wiki=frwiki");
  assert.equal(to("/learn#gini", "frwiki"), "/gdp?wiki=frwiki");
  assert.equal(to("/compare?wikis=enwiki,frwiki&metric=retention", "frwiktionary"), "/compare?metric=retention&wikis=enwiki%2Cfrwiki%2Cfrwiktionary");
  assert.equal(to("/compare?wikis=a,b,c,d,e", "frwiki"), "/compare?wikis=b%2Cc%2Cd%2Ce%2Cfrwiki");
  assert.equal(to("/compare", "frwiki"), "/compare?wiki=frwiki");
});

test("namespaces outside Wikipedia have the names their own edition gives them", () => {
  assert.equal(nsLabel(0), "Article");
  assert.equal(nsLabel(100, "frwiki"), "Portal");
  assert.equal(nsLabel(0, "frwiktionary"), "Main");
  assert.equal(nsLabel(4, "frwiktionary"), "Wiktionary");
  assert.equal(nsLabel(104, "enwikisource"), "Page");
  assert.equal(nsLabel(105, "enwikisource"), "Page Talk");
  assert.equal(nsLabel(106, "enwikisource"), "Index");
  assert.equal(nsLabel(106, "frwikisource"), "Portail");
  assert.equal(nsLabel(112, "frwikisource"), "Index");
  assert.equal(nsLabel(102, "enwikibooks"), "Cookbook");
  assert.equal(nsLabel(998, "enwikibooks"), "ns 998");
  assert.equal(nsLabel(250, "pawikisource"), "Page");
  assert.equal(nsLabel(250, "frwiktionary"), "ns 250");
  assert.equal(nsLabel(828, "frwiktionary"), "Module");
  assert.equal(nsLabel(1728, "frwiktionary"), "Event");
  assert.equal(contentName("frwiki"), "article");
  assert.equal(contentName("frwikisource"), "content page");
  assert.equal(contentNote("frwiktionary"), "");
  assert.match(contentNote("frwikisource"), /proofread/);
});
