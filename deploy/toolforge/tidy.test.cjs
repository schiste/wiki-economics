"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {tidy} = require("./tidy.cjs");

const DAY = 24 * 60 * 60 * 1000;

test("only old logs and abandoned temporary files go, and the language list is copied", (context) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tidy-"));
  context.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const now = Date.now();
  const write = (name, days, text = "x") => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
    fs.utimesSync(file, new Date(now - days * DAY), new Date(now - days * DAY));
  };
  const old = ["once.out", "output/logs/publication/a.log", "output/logs/prepare/nlwiki/b.log", "output/.publication.restore.run.1.tmp"];
  const kept = ["wiki-econ-publish-ready.sh", "output/gdp.parquet", "output/logs/readme.md", "data/staging/account-creations/nlwiki/2026-11.json"];
  for (const name of [...old, ...kept]) write(name, 61);
  write("recent.out", 59);
  write("output/.publication.restore.run.2.tmp", 1);
  const abandoned = "data/staging/account-creations/enwiki/.2026-11.18.tmp";
  write(`${abandoned}/part.gz`, 8);
  fs.utimesSync(path.join(home, abandoned), new Date(now - 8 * DAY), new Date(now - 8 * DAY));
  write("config/wiki-lifecycle.json", 0, '{"wikis":{}}');

  assert.deepEqual(tidy(home, now), {jobLogs: 1, runLogs: 2, temporary: 2, backedUp: true});
  for (const name of [...old, abandoned]) assert.ok(!fs.existsSync(path.join(home, name)), name);
  for (const name of [...kept, "recent.out", "output/.publication.restore.run.2.tmp"]) assert.ok(fs.existsSync(path.join(home, name)), name);
  assert.equal(tidy(home, now + DAY).backedUp, false, "an unchanged list is not copied again");
  const backups = path.join(home, "backups/wiki-lifecycle");
  assert.equal(fs.readdirSync(backups).length, 1);
  for (let day = 2; day < 40; day += 1) {
    write("config/wiki-lifecycle.json", 0, `{"day":${day}}`);
    tidy(home, now + day * DAY);
  }
  assert.equal(fs.readdirSync(backups).length, 30);
});
