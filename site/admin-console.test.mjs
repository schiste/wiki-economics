import assert from "node:assert/strict";
import test from "node:test";

import {
  createAdaptivePoll,
  createCommandRunner,
  deriveProjectPipelineStages,
  hasActiveAdminWork,
  createReceiptSession,
  reconcileOperationReceipts,
  summarizePublicationBlockers,
  upsertOperationReceipt
} from "./src/components/admin-console.js";

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
    size: () => values.size
  };
}

test("operation receipts persist, survive reload, and reconcile with server truth", () => {
  const storage = memoryStorage();
  const session = createReceiptSession(storage);
  const local = {enabled: false};
  session.select(local);
  const queued = upsertOperationReceipt([], {
    id: "request:admin-1",
    requestId: "admin-1",
    action: "qualify",
    wiki: "dewiki",
    state: "queued",
    title: "Qualification queued",
    recordedAt: "2026-09-06T10:00:00Z",
    updatedAt: "2026-09-06T10:00:00Z"
  });
  assert.equal(session.save(queued), true);
  assert.deepEqual(createReceiptSession(storage).select(local), queued);

  const completed = reconcileOperationReceipts(queued, {
    adminOperations: {
      running: [],
      queued: [],
      recent: [{
        requestId: "admin-1",
        action: "qualify",
        wiki: "dewiki",
        state: "succeeded",
        requestedAt: "2026-09-06T10:00:00Z",
        finishedAt: "2026-09-06T10:42:00Z",
        updatedAt: "2026-09-06T10:42:00Z",
        stageLabel: "Candidate ready"
      }]
    }
  });
  assert.equal(completed.length, 1);
  assert.equal(completed[0].state, "succeeded");
  assert.equal(completed[0].recordedAt, "2026-09-06T10:00:00Z");
  assert.equal(completed[0].detail, "Candidate ready");
});

test("malformed storage is ignored and unavailable storage does not break operations", () => {
  const session = createReceiptSession({getItem: () => "not json", removeItem() {}, setItem() { throw new Error("quota"); }});
  assert.deepEqual(session.select({enabled: false}), []);
  assert.equal(session.save([]), false);
});

test("one adaptive poll serializes refreshes and changes cadence with workload and visibility", async () => {
  const timers = [];
  let active = true;
  let visible = true;
  let inFlight = 0;
  let maximumInFlight = 0;
  let release;
  const poller = createAdaptivePoll({
    poll: () => {
      inFlight += 1;
      maximumInFlight = Math.max(maximumInFlight, inFlight);
      return new Promise((resolve) => {
        release = () => {
          inFlight -= 1;
          resolve();
        };
      });
    },
    isActive: () => active,
    isVisible: () => visible,
    setTimer: (callback, delay) => {
      const timer = {callback, delay, cleared: false};
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
    intervals: {active: 1000, idle: 5000, hidden: 30000, errorMaximum: 60000}
  });

  const first = poller.start();
  await Promise.resolve();
  const duplicate = poller.refresh();
  assert.equal(first, duplicate);
  assert.equal(inFlight, 1);
  release();
  await first;
  assert.equal(maximumInFlight, 1);
  assert.equal(timers.at(-1).delay, 0, "an explicit refresh during a request runs immediately afterward");

  active = false;
  assert.equal(poller.state().nextDelay, 5000);
  visible = false;
  assert.equal(poller.state().nextDelay, 30000);
  poller.stop();
});

test("active-work classification covers direct, queued, and fleet execution", () => {
  assert.equal(hasActiveAdminWork({adminOperations: {counts: {queued: 1}}}), true);
  assert.equal(hasActiveAdminWork({fleet: {counts: {running: 1}}}), true);
  assert.equal(hasActiveAdminWork({job: {running: true}}), true);
  assert.equal(hasActiveAdminWork({adminOperations: {counts: {queued: 0, running: 0}}}), false);
});

test("stage ledger keeps an older healthy publication separate from a blocked update", () => {
  const stages = deriveProjectPipelineStages({
    lifecycle: {publication: "published", refresh: "scheduled"},
    candidate: {
      state: "failed",
      selectedSnapshot: "2026-08",
      failingStage: "source_window",
      retryable: false,
      remediation: "Qualify the Large profile first.",
      stages: [
        {stage: "snapshot_validate", state: "succeeded", durationMs: 91},
        {stage: "candidate_discovery", state: "succeeded", durationMs: 12},
        {stage: "source_window", state: "failed", durationMs: 13},
      ],
    },
    truth: {
      snapshots: {candidate: "2026-08", published: "2026-07"},
      metrics: {candidate: {complete: false}, published: {complete: true}},
    },
    manifestWiki: {raw: {files: 0}, parquet: {done: 0, total: 0}, patrol: {}},
  });

  assert.deepEqual(stages.map((stage) => [stage.id, stage.status]), [
    ["snapshot", "complete"],
    ["source", "blocked"],
    ["ingest", "waiting"],
    ["metrics", "waiting"],
    ["patrol_source", "waiting"],
    ["patrol_metrics", "waiting"],
    ["validation", "waiting"],
    ["publication", "waiting"],
  ]);
  assert.equal(stages[1].actionAllowed, false);
  assert.match(stages[1].blockedReason, /Qualify the Large profile/);
  assert.equal(stages[7].publishedSnapshot, "2026-07");
});

test("stage ledger makes promotion the next safe action for a validated private qualification", () => {
  const stages = deriveProjectPipelineStages({
    lifecycle: {publication: "hidden", refresh: "qualification"},
    candidate: {
      state: "succeeded",
      selectedSnapshot: "2026-08",
      stages: [
        {stage: "source_window", state: "succeeded", durationMs: 100},
        {stage: "compute", state: "succeeded", durationMs: 200},
        {stage: "patrol_fetch", state: "succeeded", durationMs: 30},
        {stage: "patrol_compute", state: "succeeded", durationMs: 40},
        {stage: "qualification_validate", state: "succeeded", durationMs: 5},
      ],
    },
    truth: {
      snapshots: {qualification: "2026-08", published: null},
      qualification: {structurallyValid: true},
      metrics: {candidate: {complete: true}, published: {complete: false}},
    },
    manifestWiki: {snapshot: {ready: true}, ingest: {ready: true}, patrol: {source_ready: 1, metric_ready: 1}},
  });

  assert.equal(stages.slice(0, 7).every((stage) => stage.status === "complete"), true);
  assert.equal(stages[7].status, "ready");
  assert.equal(stages[7].actionAllowed, true);
  assert.equal(stages[7].blockedReason, null);
});

test("publication blocker summary groups repeated schema mismatches", () => {
  const summary = summarizePublicationBlockers([
    "gdp candidates have incompatible merge schemas or algorithm versions between afwiki and frwiki",
    "inequality candidates have incompatible merge schemas or algorithm versions between afwiki and frwiki",
    "publication recovery audit is not clean",
  ]);
  assert.equal(summary.length, 2);
  assert.deepEqual(summary[0].metrics, ["gdp", "inequality"]);
  assert.match(summary[0].detail, /2 statistics were calculated with different versions/);
  assert.equal(summary[1].detail, "publication recovery audit is not clean");
});

test("ten simultaneous submissions send one command and release the lock after rejection", async () => {
  let calls = 0;
  let reject;
  const run = createCommandRunner(() => {
    calls++;
    return new Promise((_, fail) => { reject = fail; });
  });
  const first = run("fetch", "nlwiki");
  const duplicates = Array.from({length: 9}, () => run("fetch", {wiki: "nlwiki"}));
  assert.equal(calls, 1);
  assert.deepEqual(await Promise.all(duplicates), Array(9).fill(null));
  reject(new Error("offline"));
  await assert.rejects(first, /offline/);
  const retry = run("fetch", "nlwiki");
  assert.equal(calls, 2);
  reject(new Error("offline"));
  await assert.rejects(retry, /offline/);
});

test("a stopped request cannot change a restarted poll", async () => {
  const requests = [];
  const timers = [];
  const poller = createAdaptivePoll({
    poll: signal => new Promise(resolve => requests.push({signal, resolve})),
    setTimer: callback => timers.push(callback), clearTimer: () => {},
  });
  const first = poller.start();
  await Promise.resolve();
  poller.stop();
  assert.ok(requests[0].signal.aborted);
  const second = poller.start();
  await Promise.resolve();
  requests[0].resolve();
  await first;
  assert.equal(timers.length, 0);
  assert.ok(poller.state().pending);
  requests[1].resolve();
  await second;
  assert.equal(timers.length, 1);
  poller.stop();
  timers[0]();
  assert.equal(poller.state().running, false);
});

test("receipt ownership changes discard prior data and logout purges storage immediately", () => {
  const storage = memoryStorage({"wiki-economics.admin.operation-receipts.v1": "[]"});
  const user = username => ({enabled: true, authenticated: true, user: {username}});
  const session = createReceiptSession(storage);
  assert.equal(session.save([]), false);
  assert.deepEqual(session.select(user("A")), []);
  assert.equal(storage.size(), 0);
  const receipts = upsertOperationReceipt([], {id: "a", state: "queued"});
  assert.ok(session.save(receipts));
  assert.deepEqual(createReceiptSession(storage).select(user("A")), receipts);
  const revision = session.revision();
  assert.deepEqual(session.select(user("B")), []);
  assert.notEqual(session.revision(), revision);
  assert.equal(storage.size(), 0);
  assert.ok(session.save(receipts));
  assert.deepEqual(session.clear(), []);
  assert.equal(storage.size(), 0);
  assert.equal(session.save(receipts), false);
});
