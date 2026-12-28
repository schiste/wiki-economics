"use strict";

/** Run a generator that pauses between small pieces of work, all at once. */
function atOnce(steps) {
  for (;;) {
    const {done, value} = steps.next();
    if (done) return value;
  }
}

/** Run it while other requests are answered during its pauses. */
async function inTurns(steps) {
  for (;;) {
    const {done, value} = steps.next();
    if (done) return value;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

module.exports = {atOnce, inTurns};
