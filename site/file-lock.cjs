"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");

/** Take away a lock whose owner stopped. If another process renewed it meanwhile, give it back. */
function removeStale(lock, owner) {
  const aside = `${lock}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.renameSync(lock, aside);
    if (fs.readFileSync(aside, "utf8") !== owner) fs.linkSync(aside, lock);
  } catch (error) {
    if (!["ENOENT", "EEXIST"].includes(error.code)) throw error;
  } finally {
    fs.rmSync(aside, {force: true});
  }
}

/** Run one short change of a shared file while no other process changes it. */
function withFileLock(file, change, {waitMs = 30_000, staleMs = 60_000, pauseMs = 50} = {}) {
  const lock = `${file}.lock`;
  const owner = crypto.randomUUID();
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(lock, owner, {flag: "wx", mode: 0o600});
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    try {
      const held = fs.readFileSync(lock, "utf8");
      if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) removeStale(lock, held);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (Date.now() > deadline) throw new Error(`Another process is still changing ${file}; try again`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseMs);
  }
  try {
    return change();
  } finally {
    fs.rmSync(lock, {force: true});
  }
}

module.exports = {withFileLock};
