"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MINUTE = 60_000;
const kept = new Map();

function fileVersion(file) {
  try {
    const {mtimeMs, size, ino} = fs.statSync(file);
    return `${mtimeMs} ${size} ${ino}`;
  } catch {
    return "none";
  }
}

/**
 * A language's state until one of its records changes, or for 10 to 20 minutes.
 * Working it out reads about twenty files. The spread keeps the languages from
 * all being due in the same request.
 */
function* languageTruth({wiki, outputDir, dataDir, lifecycle, gate, scrub, qualifications}, compute) {
  const version = JSON.stringify([
    dataDir, lifecycle?.wikis?.[wiki], qualifications?.[wiki], gate?.run_id, gate?.generated_at_unix, scrub?.run_id, scrub?.updated_at_unix,
    ...["_candidate-status", "_ready-index"].map((folder) => fileVersion(path.join(outputDir, folder, `${wiki}.json`))),
  ]);
  const key = `${outputDir} ${wiki}`;
  const known = kept.get(key);
  if (known?.version === version && known.until > Date.now()) return known.value;
  const value = compute();
  kept.set(key, {version, value, until: Date.now() + (10 + 10 * Math.random()) * MINUTE});
  yield;
  return value;
}

module.exports = {languageTruth};
