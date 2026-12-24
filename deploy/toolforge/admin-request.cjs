#!/usr/bin/env node
"use strict";

// Submit an admin request from a shell on Toolforge, without a browser.
//
// The request goes through the admin page's own handler, in this process and
// without opening a port. It therefore gets the same checks, the same queue and
// the same audit record. Anyone who can run this already is the tool account.
// Start it with scripts/admin-request.sh.

const fs = require("node:fs");
const path = require("node:path");
const {Readable, Writable} = require("node:stream");
const {qualificationCandidates, readLifecycle, registryRevision} = require("../../site/admin-lifecycle.cjs");

const USAGE = `Usage: admin-request.cjs COMMAND [ARGUMENTS] [wait]
  onboard WIKI                          register a new language, hidden, and test it
  test WIKI                             test a hidden language again
  promote WIKI run=RUN [METRIC=ROWS..]  publish one tested run and schedule updates
  prepare WIKI MONTH                    prepare a live language for one month
  retry WIKI TASK                       retry one failed scheduled task
  cancel REQUEST                        cancel one request
  status                                show requests that are waiting or running`;

/** Turn command words into the action and parameters that the admin page sends. */
function adminCall([command, subject, ...rest], env) {
  const options = Object.fromEntries(rest.filter((word) => word.includes("=")).map((word) => word.split("=", 2)));
  const [value] = rest.filter((word) => !word.includes("="));
  if (command === "status" && !subject) return {action: "status"};
  if (!subject) throw new Error(USAGE);
  switch (command) {
    case "onboard": return {action: "onboard-wiki", params: {wiki: subject, mode: "qualification"}};
    case "test": return {action: "qualify", params: {wiki: subject}};
    case "cancel": return {action: "cancel", params: {requestId: subject}};
    case "prepare":
      if (!value) throw new Error(USAGE);
      return {action: "run", params: {wiki: subject, version: value}};
    case "retry":
      if (!value) throw new Error(USAGE);
      return {action: "quarantine-retry", params: {wiki: subject, taskId: value}};
    case "promote": {
      const {run, ...minimums} = options;
      const tested = (qualificationCandidates(env.WIKI_ECON_OUTPUT_DIR, 10, env.WIKI_ECON_QUALIFICATION_ROOT)[subject] || [])
        .find((entry) => entry.runId === run);
      if (!tested) throw new Error(`${subject} has no finished test run ${run || "(give run=RUN)"}`);
      return {
        action: "promote-qualification",
        params: {
          wiki: subject,
          version: tested.snapshot,
          qualificationRunId: tested.runId,
          lifecycleRevision: registryRevision(readLifecycle(env.WIKI_ECON_WIKI_LIFECYCLE_FILE)),
          refresh: "scheduled",
          freshnessSlaDays: 14,
          ...(Object.keys(minimums).length
            ? {minimumRowsByDataset: Object.fromEntries(Object.entries(minimums).map(([key, rows]) => [key, Number(rows)]))}
            : {}),
        },
      };
    }
    default: throw new Error(USAGE);
  }
}

/** Run one request through the admin page's handler and return its answer. */
async function send(server, {action, params}) {
  const request = Readable.from(params ? [JSON.stringify(params)] : []);
  Object.assign(request, {method: params ? "POST" : "GET", url: `/api/${action}`, headers: {host: "127.0.0.1"}});
  const chunks = [];
  const response = new Writable({write(chunk, _encoding, done) { chunks.push(chunk); done(); }});
  Object.assign(response, {
    statusCode: 200,
    setHeader() {},
    getHeader() {},
    writeHead(statusCode) { this.statusCode = statusCode; return this; },
  });
  const finished = new Promise((resolve) => response.once("finish", resolve));
  await server.handleRequest(request, response);
  await finished;
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (response.statusCode >= 400) throw new Error(body.error || `The request was refused (${response.statusCode})`);
  return body;
}

/** Wait until a request is in the history and return its final record. */
async function finalRecord(directory, requestId, pauseMs) {
  for (;;) {
    const file = fs.existsSync(directory)
      && fs.readdirSync(directory).find((name) => name.endsWith(`${requestId}.json`));
    if (file) return JSON.parse(fs.readFileSync(path.join(directory, file), "utf8"));
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
}

async function main(argv, env) {
  const wait = argv.at(-1) === "wait";
  const call = adminCall(wait ? argv.slice(0, -1) : argv, env);
  // Local mode is for this process only; the web server keeps its login.
  Object.assign(env, {
    WIKI_ECON_ENV: "local",
    WIKI_ECON_ADMIN_ENABLED: "1",
    WIKI_ECON_ADMIN_AUTH_MODE: "none",
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  });
  const answer = await send(require("../../site/admin-server.cjs"), call);
  if (call.action === "status") {
    const {queued, running} = answer.adminOperations;
    for (const {state, requestId} of [...running, ...queued]) console.log(`${state} ${requestId}`);
    if (!running.length && !queued.length) console.log("Nothing is waiting or running.");
    return 0;
  }
  const requestId = answer.requestId || answer.operation.requestId;
  console.log(`accepted ${requestId}`);
  if (!wait) return 0;
  const operations = env.WIKI_ECON_ADMIN_OPERATION_DIR || path.join(env.WIKI_ECON_OUTPUT_DIR, "_admin", "operations");
  const pauseMs = Number(env.WIKI_ECON_ADMIN_REQUEST_POLL_MS || 20_000);
  const record = await finalRecord(path.join(operations, "history"), requestId, pauseMs);
  console.log(`${record.state} ${requestId} ${record.errorSummary || record.error || ""}`.trim());
  return record.state === "succeeded" ? 0 : 1;
}

main(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (error) => { console.error(error.message); process.exit(1); },
);
