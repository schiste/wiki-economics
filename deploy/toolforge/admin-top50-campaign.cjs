"use strict";

const crypto = require("node:crypto");
const path = require("node:path");

function createTop50CampaignQueue({
  top50Ranking,
  capacityPolicy,
  lifecyclePath,
  outputDir,
  qualificationRoot,
  registryRevision,
  readLifecycle,
  qualificationCandidates,
  top50OnboardingStatus,
  atomicWriteJson,
  sortedRequests,
}) {
  const fs = require("node:fs");

  function jsonFiles(directory) {
    try {
      return fs.readdirSync(directory).filter((name) => name.endsWith(".json"));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  function queueNextTop50Qualification(request, dirs, currentRunningPath) {
    if (request?.top50Campaign !== true || request.action !== "qualify") return null;
    const otherRunning = jsonFiles(dirs.running).some((name) => path.join(dirs.running, name) !== currentRunningPath);
    const queued = jsonFiles(dirs.queued).length > 0;
    const dispatched = ["small", "medium_large"]
      .some((resourceClass) => jsonFiles(path.join(dirs.dispatched, resourceClass)).length > 0);
    if (otherRunning || queued || dispatched) return null;

    const lifecycle = readLifecycle(lifecyclePath);
    const recent = sortedRequests(dirs.history).map(({request: entry}) => entry);
    const status = top50OnboardingStatus({
      editions: top50Ranking.editions,
      lifecycle,
      qualifications: qualificationCandidates(outputDir, 10, qualificationRoot),
      operations: {queued: [], running: [], recent},
      capacityPolicy,
      executionMode: "queue",
    });
    if (status.next?.kind !== "qualify") return null;

    const wiki = status.next.wiki;
    const requestId = `top50-${wiki}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    const next = {
      schemaVersion: 1,
      requestId,
      runId: requestId,
      action: "qualify",
      wiki,
      version: null,
      taskId: null,
      qualificationRunId: null,
      qualificationSource: null,
      qualificationReceiptSha256: null,
      candidateRunId: null,
      lifecycleMutation: null,
      lifecycleRevision: registryRevision(lifecycle),
      lifecyclePath,
      requestedBy: request.requestedBy || "local-operator",
      requestedAt: now,
      updatedAt: now,
      state: "queued",
      cancelRequested: false,
      top50Campaign: true,
      logPath: path.join(dirs.logs, `${requestId}.log`),
    };
    atomicWriteJson(path.join(dirs.queued, `${requestId}.json`), next);
    return next;
  }

  return {queueNextTop50Qualification};
}

module.exports = {createTop50CampaignQueue};
