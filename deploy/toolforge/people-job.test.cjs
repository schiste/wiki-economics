"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {test} = require("node:test");
const {main} = require("./people-job.cjs");
const {dumpDate, newestVersion, plan} = require("./people-plan.cjs");
const wikis = require("../../site/src/wikimedia-editions.json");

const DAY = 24 * 60 * 60 * 1000;

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "people-job-"));
  context.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const write = (name, text = "", mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true});
    fs.writeFileSync(path.join(root, name), text, {mode});
    return path.join(root, name);
  };
  const historyDir = path.join(root, "dumps/other/mediawiki_history");
  /** Publish the dumps of an edition, with its log finished or not. */
  const dumps = (wiki, version, {parts = 1, log = "done"} = {}) => {
    for (let part = 0; part < parts; part += 1) write(`dumps/other/mediawiki_history/${version}/${wiki}/${version}.${wiki}.${part}.tsv.bz2`);
    write(`dumps/${wiki}/${dumpDate(version)}/dumpstatus.json`, JSON.stringify({jobs: {usergroupstable: {status: "done"}, xmlpagelogsdump: {status: log}}}));
  };
  const settle = (version, age = DAY) => fs.utimesSync(path.join(historyDir, version), new Date(), new Date(Date.now() - age));
  return {root, write, historyDir, dumps, settle, logsDir: path.join(root, "dumps")};
}

test("an edition is counted once all its dumps are complete", (context) => {
  const {root, write, historyDir, logsDir, dumps, settle} = fixture(context);
  dumps("enwiki", "2026-12", {parts: 3});
  dumps("lvwiki", "2026-12");
  dumps("etwiki", "2026-12");
  dumps("svwiki", "2026-12", {log: "in-progress"});
  dumps("dawiki", "2026-12");
  write("counted/etwiki.bin");
  write("counted/dawiki.bin");
  write("counted/dawiki.roles.json");
  const found = plan({wikis: ["enwiki", "lvwiki", "etwiki", "svwiki", "dawiki", "aawiki"], version: "2026-12", historyDir, logsDir, counted: path.join(root, "counted")});
  assert.deepEqual(found, {large: ["enwiki"], small: ["lvwiki", "etwiki"], waiting: ["svwiki", "aawiki"]});

  assert.equal(dumpDate("2026-12"), "20270101");
  fs.mkdirSync(path.join(historyDir, "2026-11"));
  settle("2026-11");
  assert.equal(newestVersion(historyDir), "2026-11", "the newest one may still be copied");
  settle("2026-12");
  assert.equal(newestVersion(historyDir), "2026-12");
});

test("the tables follow the last count, and then older accounts go", (context) => {
  const {root, write, dumps, settle, logsDir} = fixture(context);
  for (const wiki of wikis) dumps(wiki, "2026-12", {parts: wiki === "enwiki" ? 2 : 1, log: wiki === "zuwiki" ? "waiting" : "done"});
  settle("2026-12");
  write("data/people/2026-11/lvwiki.bin");
  const calls = path.join(root, "calls");
  // Stands in for the program: notes its step and leaves the files that this step makes.
  const binary = write("program", `#!/usr/bin/env node
const fs = require("node:fs"), args = process.argv.slice(2), step = args[5], end = args.indexOf("--version");
const data = args[1] + "/people/2026-12/", output = args[3];
fs.appendFileSync(${JSON.stringify(calls)}, step + " " + (end - 6) + "\\n");
if (process.env.FAIL) process.exit(3);
fs.mkdirSync(data, {recursive: true});
if (step === "count") for (const wiki of args.slice(6, end)) for (const name of [".bin", ".roles.json"]) fs.writeFileSync(data + wiki + name, "");
else { const folder = output + (step === "tables" ? "/_people" : "/_roles"); fs.mkdirSync(folder, {recursive: true}); fs.writeFileSync(folder + "/all.json", '{"snapshot":"2026-12"}'); }
`, 0o755);
  const env = {WIKI_ECON_BIN: binary, WIKI_ECON_DATA_DIR: path.join(root, "data"), WIKI_ECON_OUTPUT_DIR: path.join(root, "output"), WIKI_ECON_PUBLIC_DUMPS_DIR: logsDir};
  const run = () => {
    fs.writeFileSync(calls, "");
    main(env);
    return fs.readFileSync(calls, "utf8").trim().split("\n");
  };
  const log = context.mock.method(console, "log", () => {});
  assert.deepEqual(run(), [`count ${wikis.length - 2}`, "count 1"]);
  assert.match(log.mock.calls.at(-1).arguments[0], /^1 editions .* such as zuwiki/);
  assert.ok(fs.existsSync(path.join(root, "data/people/2026-11")), "still needed while one edition is missing");
  dumps("zuwiki", "2026-12");
  assert.deepEqual(run(), ["count 1", "tables 0", "roles 0"]);
  assert.deepEqual(fs.readdirSync(path.join(root, "data/people")), ["2026-12"]);
  assert.deepEqual(run(), [""], "nothing is left to do");

  fs.rmSync(path.join(root, "output"), {recursive: true});
  process.env.FAIL = "1";
  context.after(() => delete process.env.FAIL);
  assert.throws(run, /people tables {2}failed: 3/);
});
