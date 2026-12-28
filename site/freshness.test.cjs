"use strict";

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {DAY_MS, evaluateFreshness, successfulRuns} = require("./freshness.cjs");

const lifecycle = {
  wikis: {
    nlwiki: {publication: "published", refresh: "scheduled", freshness_sla_days: 10},
    frwiki: {publication: "published", refresh: "paused", freshness_sla_days: 10},
  },
};

function success(overrides = {}) {
  return {
    schemaVersion: 2,
    state: "succeeded",
    exitCode: 0,
    runId: "run-current",
    startedAt: "2026-08-21T02:00:00Z",
    finishedAt: "2026-08-21T03:00:00Z",
    selectedSnapshot: "2026-07",
    memoryPeakBytes: 2 * 1024 ** 3,
    memoryLimitBytes: 6 * 1024 ** 3,
    diskFreeBytes: 100 * 1024 ** 3,
    publication: {
      selectedSnapshots: {nlwiki: "2026-07"},
      cutoffDates: {nlwiki: "2026-08"},
      metrics: {patrol: {rows: 100}},
      patrolSources: {nlwiki: {patrol_events: 1000, rights_events: 10}},
      browserData: {generation: "a".repeat(64), partitions: 9, rows: 1000, bytes: 1000, largestPartitionBytes: 500},
    },
    ...overrides,
  };
}

test("a recent, advancing, resource-safe publication is healthy", () => {
  const record = success();
  const result = evaluateFreshness({last: record, history: [record], lifecycle, now: Date.parse("2026-08-22T03:00:00Z")});
  assert.equal(result.status, "healthy");
  assert.deepEqual(result.alerts, []);
  assert.equal(result.summary.publishedSnapshots.nlwiki, "2026-07");
  assert.equal(result.summary.lastPublicationRunId, "run-current");
  assert.equal(successfulRuns(record, [record, {...record, state: "failed", exitCode: 1}]).length, 1);
});

test("a failed or malformed deep scrub is a publication-blocking alert", () => {
  const record = success();
  const failed = evaluateFreshness({
    last: record,
    history: [record],
    lifecycle,
    scrubStatus: {
      schema_version: 1,
      state: "failed",
      run_id: "scrub-20260826",
      updated_at_unix: 1_787_700_000,
      report_sha256: null,
      error: "semantic mismatch",
    },
    now: Date.parse("2026-08-22T03:00:00Z"),
  });
  assert.equal(failed.status, "critical");
  assert.equal(failed.alerts[0].code, "artifact_scrub_failed");
  assert.equal(failed.summary.artifactScrub.run_id, "scrub-20260826");

  const malformed = evaluateFreshness({
    last: record,
    history: [record],
    lifecycle,
    scrubStatus: {invalid: true},
    now: Date.parse("2026-08-22T03:00:00Z"),
  });
  assert.equal(malformed.alerts[0].code, "artifact_scrub_status_invalid");
});

test("same-snapshot fingerprint drift is a publication-blocking alert", () => {
  const record = success();
  const result = evaluateFreshness({
    last: record,
    history: [record],
    lifecycle,
    fingerprintDriftStatus: {
      schema_version: 1,
      checked_at_unix: 1_787_700_000,
      publication_run_id: "publish-1",
      status: "drift_detected",
      drift: ["nlwiki/monthly fingerprint changed"],
    },
    now: Date.parse("2026-08-22T03:00:00Z"),
  });
  assert.equal(result.status, "critical");
  assert.equal(result.alerts[0].code, "fingerprint_drift_detected");
  assert.equal(result.summary.fingerprintCheck.status, "drift_detected");
});

test("a snapshot transition is visible but does not masquerade as value drift", () => {
  const record = success();
  const result = evaluateFreshness({
    last: record,
    history: [record],
    lifecycle,
    fingerprintDriftStatus: {
      schema_version: 1,
      checked_at_unix: 1_787_700_000,
      publication_run_id: "publish-2",
      status: "snapshot_changed",
      drift: ["snapshot selection changed"],
    },
    now: Date.parse("2026-08-22T03:00:00Z"),
  });
  assert.equal(result.status, "warning");
  assert.equal(result.alerts[0].code, "fingerprint_check_deferred");
});

test("durable successful-run evidence survives a history window of failures", () => {
  const durable = success({runId: "publish-durable", finishedAt: "2026-08-21T03:00:00Z"});
  const failures = Array.from({length: 104}, (_, index) => ({
    runId: `failed-${index}`,
    state: "failed",
    exitCode: 1,
    finishedAt: `2026-08-${String((index % 9) + 22).padStart(2, "0")}T03:00:00Z`,
  }));
  const result = evaluateFreshness({
    last: failures.at(-1),
    history: failures,
    lastSuccessful: durable,
    lifecycle,
    now: Date.parse("2026-08-22T03:00:00Z"),
  });
  assert.equal(result.summary.lastSuccessfulRunId, "publish-durable");
  assert.equal(result.summary.lastPublicationRunId, "publish-durable");
  assert.ok(!result.alerts.some((alert) => alert.code === "refresh_success_missing"));
});

test("a later site-only success retains the latest validated publication", () => {
  const publication = success({runId: "publish-1"});
  const siteOnly = success({
    runId: "site-2",
    startedAt: "2026-08-22T01:00:00Z",
    finishedAt: "2026-08-22T01:02:00Z",
    memoryPeakBytes: 100 * 1024 ** 2,
    memoryLimitBytes: 2 * 1024 ** 3,
    publication: null,
  });
  const result = evaluateFreshness({
    last: siteOnly,
    history: [publication, siteOnly],
    lifecycle,
    now: Date.parse("2026-08-22T03:00:00Z"),
  });
  assert.equal(result.status, "healthy");
  assert.deepEqual(result.alerts, []);
  assert.equal(result.summary.currentRunId, "site-2");
  assert.equal(result.summary.lastSuccessfulRunId, "site-2");
  assert.equal(result.summary.lastPublicationRunId, "publish-1");
  assert.equal(result.summary.lastPublicationAt, publication.finishedAt);
  assert.deepEqual(result.summary.publishedSnapshots, {nlwiki: "2026-07"});
});

test("semantic publication and resource regressions become actionable alerts", () => {
  const previous = success({
    runId: "run-previous",
    finishedAt: "2026-07-01T03:00:00Z",
    selectedSnapshot: "2026-06",
    publication: {...success().publication, selectedSnapshots: {nlwiki: "2026-06"}, cutoffDates: {nlwiki: "2026-08"}},
  });
  const current = success({
    memoryPeakBytes: 5 * 1024 ** 3,
    diskFreeBytes: 10 * 1024 ** 3,
    publication: {
      selectedSnapshots: {nlwiki: "2026-07"},
      cutoffDates: {nlwiki: "2026-08"},
      metrics: {patrol: {rows: 0}},
      patrolSources: {nlwiki: {patrol_events: 0, rights_events: 0}},
    },
  });
  const result = evaluateFreshness({last: current, history: [previous, current], lifecycle, now: Date.parse("2026-09-12T03:00:00Z")});
  assert.equal(result.status, "critical");
  const codes = new Set(result.alerts.map((alert) => alert.code));
  for (const code of ["refresh_success_old", "output_cutoff_stalled", "patrol_output_zero", "patrol_source_zero", "memory_pressure", "disk_headroom_low"]) {
    assert.ok(codes.has(code), `missing ${code}`);
  }
});

test("a closed edition with a small log raises no data alerts", () => {
  const publication = (snapshot, logItems) => ({
    selectedSnapshots: {aawiki: snapshot},
    cutoffDates: {aawiki: "2026-02"},
    patrolSources: {aawiki: {patrol_events: 0, rights_events: 0, generation: {total_log_items: logItems}}},
  });
  const codes = logItems => evaluateFreshness({
    last: success({publication: publication("2026-07", logItems)}),
    history: [success({runId: "run-previous", finishedAt: "2026-07-01T03:00:00Z", selectedSnapshot: "2026-06", publication: publication("2026-06", logItems)})],
    lifecycle: {...lifecycle, wikis: {aawiki: Object.values(lifecycle.wikis)[0]}},
    now: Date.parse("2026-08-22T03:00:00Z"),
  }).alerts.map(alert => alert.code);
  assert.ok(!codes(5_000).includes("output_cutoff_stalled"));
  assert.ok(!codes(5_000).includes("patrol_source_zero"));
  assert.ok(codes(100_000).includes("patrol_source_zero"));
});

test("live records detect stalled heartbeats, stages, and unpublished selections", () => {
  const previous = success();
  const running = {
    state: "running",
    runId: "run-next",
    selectedSnapshot: "2026-08",
    currentStage: "fetch",
    currentWiki: "nlwiki",
    heartbeatAt: "2026-08-22T02:00:00Z",
    stages: [{stage: "fetch", wiki: "nlwiki", state: "running", startedAt: "2026-08-22T01:00:00Z"}],
  };
  const result = evaluateFreshness({
    last: running,
    history: [previous],
    lifecycle,
    now: Date.parse("2026-08-22T03:00:00Z"),
    thresholds: {heartbeatStaleMs: 5 * 60 * 1000, stageLimitsMs: {fetch: 30 * 60 * 1000}},
  });
  assert.equal(result.status, "critical");
  assert.deepEqual(new Set(result.alerts.map((alert) => alert.code)), new Set([
    "heartbeat_stalled", "stage_runtime_exceeded", "selected_dump_unpublished",
  ]));
});

test("memory between 75 and 80 percent is a warning", () => {
  const record = success({memoryPeakBytes: 4.6 * 1024 ** 3});
  const result = evaluateFreshness({last: record, history: [], lifecycle, now: Date.parse(record.finishedAt) + DAY_MS});
  assert.equal(result.status, "warning");
  assert.equal(result.alerts[0].code, "memory_pressure");
  assert.equal(result.alerts[0].severity, "warning");
});

test("incremental publication has a three-minute SLO", () => {
  const record = success({
    stageDurationsMs: {publication_prepare: 180_001},
    publication: {
      ...success().publication,
      changePlan: {
        changed: [{wiki: "nlwiki", family: "monthly"}],
        reused: [{wiki: "nlwiki", family: "page_week"}],
      },
    },
  });
  const result = evaluateFreshness({
    last: record,
    history: [record],
    lifecycle,
    now: Date.parse(record.finishedAt) + DAY_MS,
  });
  assert.equal(result.alerts[0].code, "incremental_publication_slow");
  assert.equal(result.alerts[0].changedFamilies, 1);
});

test("a later authenticated no-op resolves a transient publication duration alert", () => {
  const publication = success({
    runId: "publish-slow",
    stageDurationsMs: {publication_prepare: 180_001},
    publication: {
      ...success().publication,
      changePlan: {
        changed: [{wiki: "nlwiki", family: "monthly"}],
        reused: [{wiki: "nlwiki", family: "page_week"}],
      },
    },
  });
  const noOp = success({
    runId: "publish-no-op",
    startedAt: "2026-08-21T03:01:00Z",
    finishedAt: "2026-08-21T03:01:05Z",
    noOp: true,
    publication: null,
  });
  const result = evaluateFreshness({
    last: noOp,
    history: [publication, noOp],
    lifecycle,
    now: Date.parse("2026-08-22T03:00:00Z"),
  });
  assert.equal(result.status, "healthy");
  assert.ok(!result.alerts.some((alert) => alert.code === "incremental_publication_slow"));
  assert.equal(result.summary.lastPublicationRunId, "publish-slow");
});

test("a later site-only success preserves publication no-op evidence", () => {
  const publication = success({
    runId: "publish-slow",
    stageDurationsMs: {publication_prepare: 180_001},
    publication: {
      ...success().publication,
      changePlan: {
        changed: [{wiki: "nlwiki", family: "monthly"}],
        reused: [{wiki: "nlwiki", family: "page_week"}],
      },
    },
  });
  const noOp = success({
    runId: "publish-no-op",
    startedAt: "2026-08-21T03:01:00Z",
    finishedAt: "2026-08-21T03:01:05Z",
    noOp: true,
    publication: null,
  });
  const siteOnly = success({
    runId: "site-only",
    startedAt: "2026-08-21T04:00:00Z",
    finishedAt: "2026-08-21T04:02:00Z",
    publication: null,
  });
  const result = evaluateFreshness({
    last: siteOnly,
    history: [publication, noOp, siteOnly],
    lifecycle,
    now: Date.parse("2026-08-22T03:00:00Z"),
  });
  assert.equal(result.status, "healthy");
  assert.ok(!result.alerts.some((alert) => alert.code === "incremental_publication_slow"));
  assert.equal(result.summary.lastSuccessfulRunId, "site-only");
  assert.equal(result.summary.lastPublicationRunId, "publish-slow");
});

test("a non-publisher no-op does not resolve a publication duration alert", () => {
  const publication = success({
    runId: "publish-slow",
    stageDurationsMs: {publication_prepare: 180_001},
    publication: {
      ...success().publication,
      changePlan: {
        changed: [{wiki: "nlwiki", family: "monthly"}],
        reused: [{wiki: "nlwiki", family: "page_week"}],
      },
    },
  });
  const preparationNoOp = success({
    runId: "prepare-no-op",
    startedAt: "2026-08-21T03:01:00Z",
    finishedAt: "2026-08-21T03:01:05Z",
    noOp: true,
    publication: null,
  });
  const result = evaluateFreshness({
    last: preparationNoOp,
    history: [publication, preparationNoOp],
    lifecycle,
    now: Date.parse("2026-08-22T03:00:00Z"),
  });
  assert.ok(result.alerts.some((alert) => alert.code === "incremental_publication_slow"));
});

test("full baseline publication is not classified as incremental", () => {
  const record = success({
    stageDurationsMs: {publication_prepare: 1_109_480},
    publication: {
      ...success().publication,
      changePlan: {
        changed: [
          {wiki: "nlwiki", family: "monthly"},
          {wiki: "nlwiki", family: "page_week"},
        ],
        reused: [],
      },
    },
  });
  const result = evaluateFreshness({
    last: record,
    history: [record],
    lifecycle,
    now: Date.parse(record.finishedAt) + DAY_MS,
  });
  assert.ok(!result.alerts.some((alert) => alert.code === "incremental_publication_slow"));
});

test("browser publication size evidence is fail-closed and budgeted", () => {
  const missing = success({publication: {...success().publication, browserData: null}});
  let result = evaluateFreshness({last: missing, history: [], lifecycle, now: Date.parse(missing.finishedAt) + DAY_MS});
  assert.ok(result.alerts.some((alert) => alert.code === "browser_artifact_evidence_missing"));

  const oversized = success({publication: {...success().publication,
    browserData: {bytes: 201, largestPartitionBytes: 101}}});
  result = evaluateFreshness({last: oversized, history: [], lifecycle,
    now: Date.parse(oversized.finishedAt) + DAY_MS,
    thresholds: {maximumBrowserBytes: 200, maximumBrowserPartitionBytes: 100}});
  assert.deepEqual(new Set(result.alerts.map((alert) => alert.code)), new Set([
    "browser_artifact_total_exceeded", "browser_artifact_partition_exceeded",
  ]));
});

test("partial releases preserve overdue and missing edition alerts", () => {
  const last = success();
  last.publication.selectedSnapshots.nlwiki = "2026-06";
  last.publication.snapshotPublishedAt = {nlwiki: "2026-07-01T00:00:00Z"};
  const scheduled = lifecycle.wikis.nlwiki;
  const result = evaluateFreshness({
    last, now: Date.parse("2026-08-22T03:00:00Z"),
    lifecycle: {wikis: {nlwiki: scheduled, dewiki: scheduled}},
  });
  assert.ok(result.alerts.some(a => a.wiki === "nlwiki" && a.code === "refresh_success_old"));
  assert.ok(result.alerts.some(a => a.wiki === "dewiki" && a.code === "refresh_success_missing"));
});

test("monthly grace follows the next release across years and leap February", () => {
  for (const [snapshot, due] of [["2026-11", "2027-01-11"], ["2023-12", "2024-02-11"], ["2024-01", "2024-03-11"]]) {
    const record = success({finishedAt: snapshot + "-28T00:00:00Z"});
    record.publication.selectedSnapshots.nlwiki = snapshot;
    const stale = now => evaluateFreshness({last: record, lifecycle, now}).alerts.some(a => a.code === "refresh_success_old");
    assert.equal(stale(Date.parse(due) - 1), false);
    assert.equal(stale(Date.parse(due)), true);
    record.finishedAt = due + "T00:00:00Z";
    assert.equal(stale(Date.parse(due) + 1), true);
  }
});

test("a scheduler that stopped is reported before the data is late", () => {
  const record = success();
  const now = Date.parse("2026-08-22T03:00:00Z");
  const codes = (schedulerCheck) => evaluateFreshness({last: record, history: [record], lifecycle, now, schedulerCheck}).alerts.map(({code}) => code);
  assert.deepEqual(codes({finished_at_unix: (now - 3 * DAY_MS) / 1000}), []);
  assert.deepEqual(codes({finished_at_unix: (now - 5 * DAY_MS) / 1000}), ["scheduler_stopped"]);
  assert.deepEqual(codes({}), ["scheduler_stopped"], "an unreadable date is not a healthy one");
});
