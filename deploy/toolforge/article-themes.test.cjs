"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {Readable} = require("node:stream");
const {test} = require("node:test");
const {themes} = require("../../config/article-themes.json");
const {shareEdits, themeMask} = require("./article-theme-map.cjs");
const {editReader, topicReader} = require("./article-theme-readers.cjs");
const {eachLine} = require("./article-theme-scan.cjs");
const {refresh} = require("./article-themes.cjs");

const names = topics => themes.filter((_, bit) => themeMask(topics) >> bit & 1).map(({id}) => id);
const only = id => themes.map(theme => theme.id === id ? 1 : 0);

async function feed(reader, text, size = 7) {
  const bytes = Buffer.from(text);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
  await eachLine(Readable.from(chunks), reader.visit);
  return reader.result();
}

test("topics become themes, with catch-alls used only when nothing is more precise", () => {
  assert.deepEqual(names(["Culture.Media.Media*", "Culture.Media.Books", "Culture.Literature"]), ["arts"]);
  assert.deepEqual(names(["Culture.Media.Media*"]), ["media"]);
  assert.deepEqual(names(["Culture.Media.Software", "Culture.Media.Media*", "STEM.STEM*"]), ["science"]);
  assert.deepEqual(names(["Culture.Biography.Biography*", "Culture.Sports", "Geography.Regions.Asia.Asia*"]), ["people", "sport"]);
  assert.deepEqual(names(["Geography.Regions.Europe.Europe*"]), ["places"]);
  assert.deepEqual(names([]), []);
});

test("a page takes its subject's themes before its own", async () => {
  const pages = new Uint8Array(20);
  pages[4] = 8;
  const tags = topic => `"weighted_tags": ["classification.prediction.articletopic/${topic}|900"]`;
  await feed(topicReader({pages, items: Uint32Array.of(7, 9, 12), masks: Uint8Array.of(2, 0, 4)}), [
    '{"index": {"_id": 1}}', `{"wikibase_item": "Q12", ${tags("Culture.Sports")}}`,
    '{"index": {"_id": 2}}', `{"wikibase_item": "Q8", ${tags("Culture.Sports")}}`,
    '{"index": {"_id": 3}}', `{"wikibase_item": "Q9", ${tags("Culture.Sports")}}`,
    '{"index": {"_id": 4}}', '{"title": "\\"weighted_tags\\": [", "weighted_tags": []}', "",
  ].join("\n"));
  assert.deepEqual([...pages.subarray(1, 5)], [4, themeMask(["Culture.Sports"]), 0, 8]);
});

test("only article edits inside the published months are counted", async () => {
  const row = ({entity = "revision", event = "create", time = "2001-02-03 04:05:06.0", bot = "", page = "2", title = "Lune", namespace = "0"}) => {
    const columns = Array(78).fill("");
    Object.assign(columns, {2: entity, 3: event, 4: time, 15: bot, 28: page, 30: title, 33: namespace});
    return columns.join("\t");
  };
  const {counts, surgeMasks} = await feed(editReader({pages: Uint8Array.of(0, 0, 5), months: 2, surges: {1: ["Lune"]}}), [
    row({}), row({bot: "name,group"}), row({page: ""}), row({namespace: "1"}), row({namespace: "10"}),
    row({entity: "page"}), row({entity: "user"}), row({time: "2001-03-01 00:00:00.0"}), "",
  ].join("\n"));
  assert.deepEqual([...counts].flatMap((value, i) => value ? [[i, value]] : []), [[256, 1], [256 + 5, 1], [384 + 5, 1]]);
  assert.deepEqual(Object.keys(surgeMasks), ["Lune"]);
  await assert.rejects(feed(editReader({pages: new Uint8Array(1), months: 2, surges: {}}), "half a line"), /middle of a line/);
});

test("shared edits stay whole and add up to the real total", () => {
  const counts = Array(128).fill(0);
  counts[0] = 2;
  counts[0b11] = 5;
  counts[0b10101] = 1;
  const shared = shareEdits(counts);
  assert.equal(shared.reduce((a, b) => a + b, 0), 8);
  assert.equal(shared.at(-1), 2);
  assert.deepEqual(shareEdits(Array(128).fill(0)), Array(themes.length).fill(0));
});

test("scheduled runs count one edition at a time and publish once", async () => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "article-themes-"));
  try {
    fs.writeFileSync(path.join(output, "publication-gate.json"), JSON.stringify({wiki_proofs: {
      aawiki: {snapshot: "2026-11"}, bbwiki: {snapshot: "2026-11"},
    }}));
    const counted = [];
    const builds = [];
    const step = options => refresh({output, scheduled: true, load: () => ({}), run: (...call) => builds.push(call),
      count: async ({wiki, snapshot}) => { counted.push(wiki); return {wiki, snapshot, people: [only("sport")]}; }, ...options});
    await assert.rejects(step({count: async () => { throw new Error("dump is not ready"); }}), /1 editions failed/);
    await step();
    assert.deepEqual([counted, builds.length], [["bbwiki"], 0], "a failed edition waits a day and does not block the next");
    await step({now: Date.now() + 25 * 3600 * 1000});
    assert.deepEqual([counted, builds.length], [["bbwiki", "aawiki"], 1]);
    await step();
    assert.deepEqual([counted.length, builds.length], [2, 1], "nothing is left to do");
    assert.deepEqual(fs.readdirSync(path.join(output, "_staging/article-themes")), ["aawiki.json", "bbwiki.json"]);

    fs.rmSync(path.join(output, "_staging"), {recursive: true});
    counted.length = 0;
    await Promise.all([step({scheduled: false}), step({scheduled: false})]);
    assert.deepEqual(counted.sort(), ["aawiki", "bbwiki"], "jobs running side by side never repeat an edition");
  } finally {
    fs.rmSync(output, {recursive: true, force: true});
  }
});
