"use strict";

const {promisify} = require("node:util");
const {gzip} = require("node:zlib");

const compress = promisify(gzip);
// As much of a finished job's log as the admin page shows.
const FINISHED_LOG_CHARACTERS = 6000;

function finishedJob({logTail: _logTail, ...job}) {
  if (!Array.isArray(job.log)) return job;
  const log = job.log.join("");
  return {...job, log: log ? [log.slice(-FINISHED_LOG_CHARACTERS)] : []};
}

/** List every finished job once, with the end of its log. */
function compactStatus(status) {
  const identity = (job) => job.requestId || job.runId;
  const operations = status.adminOperations.recent.map(finishedJob);
  const listed = new Set(operations.map(identity));
  return {
    ...status,
    adminOperations: {...status.adminOperations, recent: operations},
    adminRuns: {
      ...status.adminRuns,
      recent: status.adminRuns.recent.filter((job) => !listed.has(identity(job))).map(finishedJob),
    },
  };
}

function acceptsGzip(header) {
  return String(header || "").split(",").some((entry) => {
    const [coding, ...parameters] = entry.trim().toLowerCase().split(/\s*;\s*/);
    return coding === "gzip" && !parameters.some((parameter) => /^q=0(?:\.0*)?$/.test(parameter));
  });
}

async function sendStatus(req, res, status) {
  const body = Buffer.from(JSON.stringify(compactStatus(status)));
  const compressed = acceptsGzip(req.headers["accept-encoding"]);
  const payload = compressed ? await compress(body) : body;
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Vary: "Accept-Encoding",
    ...(compressed ? {"Content-Encoding": "gzip"} : {}),
  });
  res.end(payload);
}

module.exports = {FINISHED_LOG_CHARACTERS, acceptsGzip, compactStatus, sendStatus};
