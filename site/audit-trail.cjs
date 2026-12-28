"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {AUDIT_SCHEMA_VERSION, canonicalJson, sha256} = require("./admin-lifecycle.cjs");

const RECHECKED = 50;
/** Verified events by file. An event is never edited, and its name holds its hash. */
const verified = new Map();

function verify(file) {
  const document = JSON.parse(fs.readFileSync(file, "utf8"));
  const {eventSha256, ...payload} = document;
  if (document.schemaVersion !== AUDIT_SCHEMA_VERSION
    || !/^[a-f0-9]{64}$/.test(eventSha256 || "")
    || sha256(canonicalJson(payload)) !== eventSha256
    || !file.endsWith(`-${eventSha256}.json`)) {
    throw new Error("audit hash or schema mismatch");
  }
  return document;
}

/** The newest events and every invalid file. Pauses after each file it reads. */
function* auditSteps(auditDir, limit) {
  let names = [];
  try {
    names = fs.readdirSync(auditDir).filter((name) => name.endsWith(".json")).sort().reverse();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  // Check the events that were verified longest ago again, a few at a time.
  for (const file of [...verified.keys()].slice(0, RECHECKED)) verified.delete(file);
  const events = [];
  const invalid = [];
  for (const name of names) {
    const file = path.join(auditDir, name);
    try {
      const known = verified.get(file);
      const event = known ?? verify(file);
      if (events.length < limit) events.push(event);
      if (known) continue;
      verified.set(file, event);
      yield;
    } catch (error) {
      invalid.push({file: name, error: error.message});
    }
  }
  events.sort((left, right) => Date.parse(right.recordedAt || 0) - Date.parse(left.recordedAt || 0));
  return {events: events.slice(0, limit), invalid};
}

module.exports = {auditSteps};
