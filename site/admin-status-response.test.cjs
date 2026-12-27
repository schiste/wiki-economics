"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {gunzipSync} = require("node:zlib");
const {acceptsGzip} = require("./file-response.cjs");
const {FINISHED_LOG_CHARACTERS, compactStatus, sendStatus} = require("./admin-status-response.cjs");

const long = "x".repeat(200000) + "the end";
const status = () => ({
  adminOperations: {
    running: [{requestId: "live", log: [long]}],
    recent: [{requestId: "a", runId: "run-a", state: "failed", log: [long], logTail: long}],
  },
  adminRuns: {
    active: null,
    recent: [{requestId: "a", runId: "run-a", state: "failed", log: [long], logTail: long}, {runId: "b", log: ["one\n", "two"]}, {runId: "c"}],
  },
});

test("a finished job is listed once with only the end of its log", () => {
  const compact = compactStatus(status());
  const [job] = compact.adminOperations.recent;
  assert.equal(job.log[0].length, FINISHED_LOG_CHARACTERS);
  assert.ok(job.log[0].endsWith("the end"));
  assert.equal("logTail" in job, false);
  assert.equal(job.state, "failed");
  assert.deepEqual(compact.adminRuns.recent, [{runId: "b", log: ["one\ntwo"]}, {runId: "c"}]);
  assert.equal(compact.adminOperations.running[0].log[0], long, "running jobs keep their log");
});

test("the status is compressed only for clients that accept it", async () => {
  const send = async (accept) => {
    const sent = {};
    await sendStatus({headers: {"accept-encoding": accept}}, {
      writeHead: (code, headers) => Object.assign(sent, {code, headers}),
      end: (body) => { sent.body = body; },
    }, status());
    return sent;
  };
  const plain = await send(undefined);
  const small = await send("br, gzip;q=0.8");
  assert.equal(plain.headers["Content-Encoding"], undefined);
  assert.equal(small.headers["Content-Encoding"], "gzip");
  assert.equal(small.headers["Cache-Control"], "no-store");
  assert.deepEqual(JSON.parse(gunzipSync(small.body)), JSON.parse(plain.body));
  assert.equal(acceptsGzip("gzip;q=0"), false);
});
