"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {top50OnboardingStatus, wikiForEdition} = require("./admin-top50.cjs");

const editions = [
  {rank: 1, code: "en", name: "English"},
  {rank: 2, code: "ceb", name: "Cebuano"},
  {rank: 3, code: "de", name: "German"},
];

function status(overrides = {}) {
  return top50OnboardingStatus({
    editions,
    lifecycle: {wikis: {
      enwiki: {publication: "published", refresh: "scheduled"},
      cebwiki: {publication: "hidden", refresh: "qualification"},
      dewiki: {publication: "hidden", refresh: "qualification"},
    }},
    qualifications: [],
    operations: {queued: [], running: [], recent: []},
    capacityPolicy: {wikis: {}},
    executionMode: "queue",
    ...overrides,
  });
}

test("top-50 onboarding derives processing and capacity review from qualifications", () => {
  const result = status({
    qualifications: [{
      wiki: "cebwiki",
      snapshot: "2026-11",
      runId: "qualify-cebwiki",
      qualifiedAtUnix: 10,
      artifactCount: 9,
      structurallyValid: true,
    }],
    capacityPolicy: {wikis: {cebwiki: {publication_eligible: false}}},
  });

  assert.equal(result.total, 3);
  assert.equal(result.published, 1);
  assert.equal(result.awaitingCapacity, 1);
  assert.equal(result.entries[1].state, "capacity-review");
  assert.equal(result.entries[1].qualification.snapshot, "2026-11");
  assert.deepEqual(result.next, {wiki: "dewiki", rank: 3, kind: "qualify"});
  assert.equal(result.canAdvance, true);
});

test("top-50 onboarding stops at failures and invalid receipts", () => {
  const failed = status({
    operations: {queued: [], running: [], recent: [{
      wiki: "cebwiki",
      action: "qualify",
      state: "failed",
      updatedAt: "2026-12-01T00:00:00Z",
    }]},
  });
  assert.equal(failed.next, null);
  assert.equal(failed.blocked, 1);
  assert.equal(failed.entries[1].state, "failed");

  const invalid = status({
    qualifications: [{wiki: "cebwiki", snapshot: "2026-11", runId: "bad", structurallyValid: false}],
  });
  assert.equal(invalid.next, null);
  assert.equal(invalid.entries[1].state, "invalid-qualification");
});

test("top-50 onboarding recognizes campaign queue activity and requires the durable queue", () => {
  const result = status({
    operations: {queued: [{wiki: "cebwiki", action: "qualify", state: "queued", top50Campaign: true}], running: [], recent: []},
  });
  assert.equal(result.busy, true);
  assert.equal(result.campaignActive, true);
  assert.equal(result.canAdvance, false);

  const direct = status({executionMode: "direct"});
  assert.equal(direct.canAdvance, false);
});

test("edition codes map to importer database names without accepting malformed codes", () => {
  assert.equal(wikiForEdition("zh-min-nan"), "zh_min_nanwiki");
  assert.equal(wikiForEdition("ceb"), "cebwiki");
  assert.equal(wikiForEdition("../en"), null);
});
