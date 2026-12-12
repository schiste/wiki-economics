"use strict";

// Published partitions are immutable. Keys include the release file identity.
// Serialize distinct decodes to bound the number of large buffers on the pod.
function createMetricCache(maxBytes, bytesPerRow) {
  const entries = new Map();
  const pending = new Map();
  let retained = 0;
  let previous = Promise.resolve();

  function get(key, decode) {
    const hit = entries.get(key);
    if (hit) {
      entries.delete(key);
      entries.set(key, hit);
      return Promise.resolve(hit.rows);
    }
    if (pending.has(key)) return pending.get(key);
    const task = previous.then(decode).then(rows => {
      const bytes = Math.max(1, rows.length) * bytesPerRow;
      if (bytes > maxBytes || !rows.length) return rows;
      while (retained + bytes > maxBytes) {
        const [oldest, victim] = entries.entries().next().value;
        retained -= victim.bytes;
        entries.delete(oldest);
      }
      entries.set(key, {rows, bytes});
      retained += bytes;
      return rows;
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    // Keep the queue live on failure and release the previous result. The
    // original promise carries the failure to every caller of this key.
    previous = task.then(() => undefined, () => undefined);
    return task;
  }
  return {get};
}

module.exports = {createMetricCache};
