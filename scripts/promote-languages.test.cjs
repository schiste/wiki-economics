"use strict";

const assert = require("node:assert/strict");
const {spawnSync} = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

/** Run the script with a stand-in for the request command that refuses "badwiki". */
function promote(t, input) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "promote-languages-"));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const request = path.join(root, "request.sh");
  const log = path.join(root, "log");
  fs.writeFileSync(log, "");
  fs.writeFileSync(request, `#!/bin/sh\necho "$*" >> "${log}"\n[ "$2" != badwiki ]\n`, {mode: 0o755});
  const env = {...process.env, WIKI_ECON_ADMIN_REQUEST: request};
  const {status} = spawnSync("bash", [path.join(__dirname, "promote-languages.sh")], {input, env});
  return {status, sent: fs.readFileSync(log, "utf8").split("\n").filter(Boolean)};
}

test("promotes one at a time and stops at the first failure", (t) => {
  assert.deepEqual(promote(t, "frwikiquote run=r-1 gdp=4\n\nbadwiki run=r-2\nkkwiki run=r-3"), {
    status: 1,
    sent: ["promote frwikiquote run=r-1 gdp=4 wait", "promote badwiki run=r-2 wait"],
  });
  assert.equal(promote(t, "kkwiki run=r-3").status, 0);
});

test("sends nothing when a line is wrong or the list is empty", (t) => {
  for (const input of ["kkwiki run=r-3\nfrwiki", "kkwiki run=r-3 gdp=0", ""]) {
    assert.deepEqual(promote(t, input), {status: 2, sent: []}, input);
  }
});
