"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {DAY_MS, record, signature, unchanged} = require("./publication-check.cjs");

test("a publication is skipped only while nothing it reads has changed", (context) => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "publication-check-"));
  context.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(outputDir, name)), {recursive: true});
    fs.writeFileSync(path.join(outputDir, name), text);
    return path.join(outputDir, name);
  };
  const lifecycleFile = write("lifecycle.json", "{}");
  write("_ready-index/nlwiki.json", "1");
  const now = (env = {}) => signature({outputDir, lifecycleFile, siteDist: path.join(outputDir, "site"), env});
  const file = path.join(outputDir, ".publication-check.json");
  const before = now();

  assert.equal(unchanged(file, before), false, "the first run is a full one");
  assert.equal(record(file, before, write("selection.json", '{"state":"selected"}')), false);
  assert.equal(unchanged(file, before), false, "a run that published something is followed by a full one");
  assert.equal(record(file, before, write("selection.json", '{"state":"no_op"}'), 1000), true);
  assert.equal(unchanged(file, now(), 2000), true);
  assert.equal(unchanged(file, now(), 1000 + DAY_MS), false, "at least one full run a day");
  assert.notEqual(now({WIKI_ECON_SITE_SOURCE_COMMIT: "new"}), before, "a deployment counts as a change");
  write("_ready-index/frwiki.json", "1");
  assert.equal(unchanged(file, now(), 2000), false, "a new result counts as a change");
});
