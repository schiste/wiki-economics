"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const closed = require("../config/closed-editions.json");
const {WIKI_NAME, WIKI_PATTERN, otherProjectWikis} = require("./lib/wikimedia-projects.cjs");

test("every accepted edition has a valid name and nothing else does", () => {
  const others = otherProjectWikis();
  assert.equal(others.length, 504);
  for (const wiki of [...others, "frwiki", "zh_min_nanwiki"]) assert.match(wiki, WIKI_NAME);
  for (const name of ["wiktionary", "frwikinews", "FRwiki", "../frwiki", "frwiktionary/x", ""]) assert.doesNotMatch(name, WIKI_NAME);
});

test("the pattern keeps the whole name inside a file path", () => {
  const file = new RegExp(`^(${WIKI_PATTERN})(?:-|\\.|$)`);
  assert.equal(file.exec("frwiktionary-2026-11.json")[1], "frwiktionary");
  assert.equal(file.exec("frwiki.json")[1], "frwiki");
});

test("editions listed as closed are known ones", () => {
  const others = new Set(otherProjectWikis());
  assert.deepEqual(closed.wikis.filter(wiki => !others.has(wiki) && !wiki.endsWith("wiki")), []);
});
