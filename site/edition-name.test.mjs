import assert from "node:assert/strict";
import test from "node:test";
import {editionName} from "./src/components/edition-name.js";

test("every edition has a name, not a code", () => {
  const editions = "bewiki kawiki slwiki tawiki azbwiki minwiki nnwiki mkwiki zh_yuewiki lvwiki lawiki astwiki tewiki tgwiki mywiki sqwiki mgwiki mrwiki thwiki zh_min_nanwiki frwiki simplewiki";
  for (const wiki of editions.split(" ")) assert.match(editionName(wiki), /^[A-Z]\p{L}+( \p{L}+)*$/u, wiki);
  assert.equal(editionName("zh_yuewiki"), "Cantonese");
  // Browsers call this code Albanian.
  assert.equal(editionName("alswiki"), "Alemannic");
  assert.equal(editionName("roa_tarawiki"), "Tarantino");
  // Chrome answers these with the code or another language's name.
  assert.equal(editionName("abwiki"), "Abkhazian");
  assert.equal(editionName("bxrwiki"), "Buryat");
  assert.equal(editionName("diqwiki"), "Zazaki");
});
