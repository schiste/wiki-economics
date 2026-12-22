"use strict";

const lifecycle = require("../config/wiki-lifecycle.json");

const UNQUALIFIED = ["frwiki", "itwiki", "nlwiki", "ptwiki", "svwiki"];

function wikiTruth(wiki, {published = null, ready = null, entry, ...rest} = {}) {
  return {
    wiki, lifecycle: entry,
    snapshots: {latestAvailable: "2026-08", candidate: ready, ready, published, qualification: null, cutoff: published},
    candidate: null, qualification: null,
    ready: ready && {snapshot: ready, run_id: `ready-${wiki}`},
    activePublished: published && {snapshot: published, run_id: `public-${wiki}`},
    metrics: {candidate: {complete: false, missing: []}, published: {complete: true, missing: []}, details: [
      {id: "gdp", publishedReady: true, publishedRows: 1204, minimumDate: "2001-05", maximumDate: published},
    ]},
    quality: {metrics: [], signals: [], anomalies: []}, issues: [], allowedActions: [], ...rest,
  };
}

/**
 * The status an operator sees on a normal busy day: one tested language to
 * approve, one language with new data, and five stopped by the same cause.
 */
function adminStatusFixture({operation = null, preflight = null} = {}) {
  const wikis = structuredClone(lifecycle.wikis);
  wikis.dewiki = {publication: "hidden", refresh: "qualification", fleet_resource_class: "medium_large"};
  const truth = Object.fromEntries(Object.entries(wikis).map(([wiki, entry]) =>
    [wiki, wikiTruth(wiki, {entry, published: entry.publication === "published" ? "2026-08" : null})]));
  truth.dewiki.qualification = {wiki: "dewiki", snapshot: "2026-08", runId: "qualified-dewiki", structurallyValid: true, artifactCount: 10};
  truth.jawiki = wikiTruth("jawiki", {entry: wikis.jawiki, published: "2026-07", ready: "2026-08"});
  const active = operation && ["queued", "running"].includes(operation.state);
  return {
    executionMode: "queue", auth: {enabled: false, authenticated: true}, lifecycleRevision: "a".repeat(64),
    wikiLifecycle: {...structuredClone(lifecycle), wikis}, supportedWikis: [...Object.keys(wikis), "hewiki"],
    adminOperations: {
      executionMode: "queue", counts: {queued: operation?.state === "queued" ? 1 : 0, running: operation?.state === "running" ? 1 : 0},
      queued: operation?.state === "queued" ? [operation] : [], running: operation?.state === "running" ? [operation] : [],
      recent: operation && !active ? [operation] : [],
    },
    adminRuns: {active: null, recent: []},
    fleet: {counts: {quarantined: 5}, quarantine: [], recentFailures: [],
      work: UNQUALIFIED.map(wiki => ({wiki, state: "quarantined", snapshot: "2026-08", taskId: `${wiki}-task`, error: "workload profile Large has not completed production qualification"}))},
    freshness: {status: "healthy", alerts: [], summary: {lastPublicationAt: "2026-09-01T10:00:00Z"}},
    operationalTruth: {
      public: {status: "healthy", alerts: [], scrub: {state: "valid"}, publication: {preflight}},
      pipeline: {status: "degraded", issues: [], blockerGroups: [{
        code: "workload_profile_unqualified", summary: "The selected workload profile has not passed production qualification for this workload.",
        remediation: "Run the profile qualification before retrying these projects.", retryable: false, affectedWikis: UNQUALIFIED, states: ["quarantined"],
      }]},
      infrastructure: {status: "available", issues: []}, wikis: truth,
    },
    top50Onboarding: {total: 50, published: 34, canAdvance: true},
    lifecycleAudit: {events: [{action: "promote-qualification", wiki: "cswiki", operator: "Operator", recordedAt: "2026-08-30T09:00:00Z", phase: "completed", eventSha256: "b".repeat(64)}], invalid: []},
  };
}

module.exports = {adminStatusFixture};
