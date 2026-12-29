"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {inflateSync} = require("node:zlib");
const {createSharePreview} = require("./share-preview.cjs");
const {treeImage} = require("./tree-image.cjs");

const year = (...edits) => Object.assign(Array(8).fill(0), edits);
const themes = {people: [year(4, 4, 4, 4, 4, 4, 4, 4)], bots: [year(9)]};

/** The color of one pixel of a picture made by treeImage. */
function pixel(png, x, y) {
  const at = png.indexOf("IDAT");
  const rows = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)));
  return [...rows.subarray(y * 3601 + 1 + x * 3, y * 3601 + 4 + x * 3)];
}

test("the picture shows people in the middle and bots around them", () => {
  const png = treeImage(themes);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
  assert.deepEqual(pixel(png, 600, 315), [185, 130, 43]);
  assert.deepEqual(pixel(png, 600, 60), [54, 116, 168]);
  assert.deepEqual(pixel(png, 5, 5), [255, 255, 255]);
  const lone = treeImage({people: [year(7)], bots: [year()]});
  assert.notDeepEqual(pixel(lone, 600, 200), [255, 255, 255], "a tree of one theme is a line");
  assert.ok(treeImage({people: [year()], bots: [year()]}).length > 0);
});

test("a link to an edition is announced with its name and tree", (t) => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "share-preview-"));
  t.after(() => fs.rmSync(dist, {recursive: true, force: true}));
  const preview = createSharePreview(dist);
  const ask = (address, headers = {}, method = "GET") => {
    const sent = {};
    const res = {writeHead(status, values) { Object.assign(sent, {status, headers: values}); }, end(body) { sent.body = body; }};
    return preview({method, headers}, res, new URL(address, "http://local"), () => "https://example.org") && sent;
  };
  assert.equal(ask("/experiments"), false, "nothing is published yet");
  fs.mkdirSync(path.join(dist, "_file"));
  fs.writeFileSync(path.join(dist, "_file/experiments-data.0a1b2c3d.json"), JSON.stringify({editions: {frwiki: {themes}, dewiki: {}}}));
  fs.writeFileSync(path.join(dist, "experiments.html"), "<html><head><title>x</title></head><body>$&</body></html>");

  const french = ask("/experiments?wiki=frwiki");
  assert.equal(french.status, 200);
  assert.match(String(french.body), /og:title" content="French Wikipedia, cut open"/);
  assert.match(String(french.body), /og:image" content="https:\/\/example\.org\/experiments\/tree\/frwiki\.png"/);
  assert.match(String(french.body), /<\/head><body>\$&<\/body>/, "the page itself is unchanged");
  assert.equal(ask("/experiments?wiki=frwiki", {"if-none-match": french.headers.ETag}).status, 304);
  assert.equal(ask("/experiments", {"if-none-match": french.headers.ETag}).status, 200, "another preview has another tag");

  const odd = String(ask("/experiments?wiki=%22%3E%3Cscript%3E").body);
  assert.match(odd, /Five ways to meet Wikipedia/);
  assert.ok(!odd.includes("<script"), "the address never reaches the page");

  const image = ask("/experiments/tree/frwiki.png");
  assert.equal(image.headers["Content-Type"], "image/png");
  assert.equal(ask("/experiments/tree/frwiki.png", {}, "HEAD").body, undefined);
  assert.equal(ask("/experiments/tree/dewiki.png"), false, "no themes, no tree");
  assert.equal(ask("/gdp"), false);

  assert.equal(ask("/experiments/tree/frwiktionary.png"), false, "its project is not published yet");
  fs.mkdirSync(path.join(dist, "_file/projects/wiktionary"), {recursive: true});
  fs.writeFileSync(path.join(dist, "_file/projects/wiktionary/experiments.0a1b2c3d.json"), JSON.stringify({editions: {frwiktionary: {themes}}}));
  assert.match(String(ask("/experiments?wiki=frwiktionary").body), /og:title" content="French Wiktionary, cut open"[^]+group of languages/);
  assert.equal(ask("/experiments/tree/frwiktionary.png").headers["Content-Type"], "image/png");
});
