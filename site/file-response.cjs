"use strict";
const fs = require("node:fs");
const {pipeline} = require("node:stream");
const {promisify} = require("node:util");
const {gzip} = require("node:zlib");

const compress = promisify(gzip);
const COMPRESSIBLE_TYPE = /^(?:text\/|application\/json|image\/svg\+xml)/;
// Larger files are streamed. The summaries of all editions together stay below.
const COMPRESSED_FILE_LIMIT = 16 * 1024 * 1024;
const COMPRESSED_CACHE_LIMIT = 32 * 1024 * 1024;

function streamFile(file, response, range, logger = console) {
  pipeline(fs.createReadStream(file, range), response, error => {
    if (error && error.code !== "ERR_STREAM_PREMATURE_CLOSE" && error.code !== "ECONNRESET") {
      logger.error?.("File response interrupted", {code: error.code});
    }
  });
}

function acceptsGzip(header) {
  return String(header || "").split(",").some((entry) => {
    const [coding, ...parameters] = entry.trim().toLowerCase().split(/\s*;\s*/);
    return coding === "gzip" && !parameters.some((parameter) => /^q=0(?:\.0*)?$/.test(parameter));
  });
}

/** Compressed files by entity tag; the least recently used ones go first. */
function createCompressedFiles(limit = COMPRESSED_CACHE_LIMIT) {
  const files = new Map();
  const underway = new Map();
  let bytes = 0;
  let previous = Promise.resolve();

  function keep(entityTag, body) {
    if (files.has(entityTag) || body.length > limit) return;
    files.set(entityTag, body);
    bytes += body.length;
    for (const [oldest, {length}] of files) {
      if (bytes <= limit) break;
      files.delete(oldest);
      bytes -= length;
    }
  }

  return async function compressedFile(file, entityTag) {
    const known = files.get(entityTag);
    if (known) {
      files.delete(entityTag);
      files.set(entityTag, known);
      return known;
    }
    // Requests for one file share the work, and files take turns, so that
    // memory holds one uncompressed file at most.
    if (!underway.has(entityTag)) {
      const turn = previous.then(async () => {
        const body = await compress(await fs.promises.readFile(file));
        keep(entityTag, body);
        return body;
      }).finally(() => underway.delete(entityTag));
      previous = turn.catch(() => {});
      underway.set(entityTag, turn);
    }
    return underway.get(entityTag);
  };
}

const compressedFile = createCompressedFiles();

/** Send a whole file, compressed when its type and the browser allow it. */
async function sendFile(req, res, file, headers, logger = console) {
  const {size} = fs.statSync(file);
  const zipped = COMPRESSIBLE_TYPE.test(headers["Content-Type"]) && size <= COMPRESSED_FILE_LIMIT &&
    acceptsGzip(req.headers["accept-encoding"]);
  if (!zipped) {
    res.writeHead(200, {...headers, "Content-Length": size});
    if (req.method === "HEAD") res.end();
    else streamFile(file, res, undefined, logger);
    return;
  }
  let body;
  try {
    body = await compressedFile(file, headers.ETag);
  } catch (error) {
    logger.error?.("File response failed", {code: error.code});
    res.writeHead(500, {"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store"});
    res.end("The file could not be read.");
    return;
  }
  res.writeHead(200, {
    ...headers,
    "Content-Length": body.length,
    "Content-Encoding": "gzip",
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

module.exports = {acceptsGzip, createCompressedFiles, sendFile, streamFile};
