"use strict";

/** Do `work` for every item, `limit` at a time. The first failure stops the rest. */
async function severalAtOnce(items, limit, work) {
  const waiting = items.values();
  let failed = false;
  await Promise.all(Array.from({length: limit}, async () => {
    for (const item of waiting) {
      if (failed) return;
      await work(item).catch(error => {
        failed = true;
        throw error;
      });
    }
  }));
}

module.exports = {severalAtOnce};
