"use strict";
// Worker thread that reads Wikimedia dumps, one file at a time.
const {spawn} = require("node:child_process");
const {once} = require("node:events");
const {parentPort, workerData} = require("node:worker_threads");
const {editReader, topicReader} = require("./article-theme-readers.cjs");

const NEWLINE = 10;

async function eachLine(stream, visit) {
  let pieces = [];
  for await (const chunk of stream) {
    let end = chunk.indexOf(NEWLINE);
    if (end < 0) { pieces.push(chunk); continue; }
    let start = 0;
    if (pieces.length) {
      const line = Buffer.concat([...pieces, chunk.subarray(0, end)]);
      visit(line, 0, line.length);
      start = end + 1;
      end = chunk.indexOf(NEWLINE, start);
    }
    for (; end >= 0; end = chunk.indexOf(NEWLINE, start)) {
      visit(chunk, start, end);
      start = end + 1;
    }
    pieces = start < chunk.length ? [chunk.subarray(start)] : [];
  }
  if (pieces.length) throw new Error("Dump ends in the middle of a line");
}

async function scan(file, reader) {
  const child = spawn("bzip2", ["-dc", file], {stdio: ["ignore", "pipe", "inherit"]});
  const closed = once(child, "close");
  await eachLine(child.stdout, reader.visit);
  const [code] = await closed;
  if (code !== 0) throw new Error("Could not read " + file);
  return reader.result();
}

if (workerData?.themeScan) {
  const make = workerData.themeScan === "topics" ? topicReader : editReader;
  parentPort.on("message", file => scan(file, make(workerData)).then(result => parentPort.postMessage(result)));
}
module.exports = {eachLine};
