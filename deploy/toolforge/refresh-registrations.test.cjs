"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {refresh} = require("./refresh-registrations.cjs");

function fixture(t) {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "registration-"));
  t.after(() => fs.rmSync(output, {recursive:true, force:true}));
  const gate = path.join(output, "publication-gate.json");
  const publish = proofs => fs.writeFileSync(gate, JSON.stringify({wiki_proofs:proofs}));
  const snapshot = "2026-11";
  publish({frwiki:{snapshot}});
  const calls = [];
  const run = (cmd, args) => {
    calls.push(cmd);
    if (cmd === "extract") fs.writeFileSync(args.at(-1), JSON.stringify({wiki:args[5], snapshot, rows:[{}]}));
  };
  return {options:{output,data:output,binary:"extract",run}, publish, calls, snapshot};
}

test("refresh only the published month, retry a failed site switch without rescanning", t => {
  const {options, calls} = fixture(t);
  assert.throws(() => refresh({...options,run(cmd,args) {
    if (cmd !== "extract") throw new Error("site busy");
    options.run(cmd,args);
  }}), /site busy/);
  refresh(options);
  refresh(options);
  assert.deepEqual(calls, ["extract","deploy/toolforge/run-with-lock.sh"]);
});

test("failure rotates work, a changed generation cannot replace the report", t => {
  const {options, publish, snapshot} = fixture(t);
  publish({afwiki:{snapshot},frwiki:{snapshot}});
  assert.throws(() => refresh({...options,run(){throw new Error("download failed");}}), /download failed/);
  refresh({...options,run(cmd,args) {
    assert.equal(args[5],"frwiki");
    options.run(cmd,args);
    publish({frwiki:{snapshot:"2026-12"}});
  }});
  assert.equal(fs.existsSync(path.join(options.output,"_staging/account-creations/frwiki.json")),false);
  publish({"../badwiki":{snapshot}});
  assert.throws(() => refresh(options), /Invalid published/);
});
