import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import {nsLabel} from "./src/components/namespace-labels.js";
import {contentNamespaces, parseWiki, PROJECTS, wikiAddress, wikiId} from "./src/components/wiki-projects.js";

const require = createRequire(import.meta.url);
const {databases, content_namespaces} = require("../config/wikimedia-projects.json");
const {browserCopy, editionList, editionsTarget, namesTarget, namespaceNames, target} = require("../scripts/generate-wiki-projects.cjs");

test("the site's copies of the projects are up to date", () => {
  assert.equal(readFileSync(target, "utf8"), browserCopy());
  assert.equal(readFileSync(editionsTarget, "utf8"), editionList());
  assert.equal(readFileSync(namesTarget, "utf8"), namespaceNames());
});

test("every database name belongs to exactly its own project", () => {
  for (const [id, wikis] of Object.entries(databases)) {
    assert.deepEqual(wikis, [...new Set(wikis)].sort());
    for (const wiki of wikis) {
      const {project, language} = parseWiki(wiki);
      assert.equal(project.id, id);
      assert.equal(PROJECTS.filter(({suffix}) => wiki.endsWith(suffix)).length, 1);
      assert.equal(wikiId(id, language), wiki);
    }
  }
  assert.equal(parseWiki("enwiki").project.id, "wikipedia");
  assert.equal(parseWiki("all"), undefined);
});

test("addresses and content follow the edition", () => {
  assert.equal(wikiAddress("zh_min_nanwiktionary"), "https://zh-min-nan.wiktionary.org");
  assert.equal(wikiAddress("frwiki"), "https://fr.wikipedia.org");
  assert.deepEqual(contentNamespaces("frwiki"), [0]);
  const known = new Set(Object.values(databases).flat());
  for (const [wiki, spaces] of Object.entries(content_namespaces)) {
    assert.ok(known.has(wiki), wiki);
    assert.ok(spaces.includes(0) && spaces.every(Number.isInteger), wiki);
    for (const space of spaces) assert.doesNotMatch(nsLabel(space, wiki), /^ns /, `${wiki} ${space}`);
  }
});
