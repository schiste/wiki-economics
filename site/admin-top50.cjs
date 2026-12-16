"use strict";

const ACTIVE_OPERATION_STATES = new Set(["queued", "dispatched", "running", "stalled", "cancelling"]);
const REVIEW_STATES = new Set(["qualification-review", "capacity-review"]);
const BLOCKED_STATES = new Set(["failed", "invalid-qualification", "unsupported", "inactive"]);

function wikiForEdition(code) {
  if (typeof code !== "string" || !/^[a-z]+(?:-[a-z]+)*$/.test(code)) return null;
  return `${code.replaceAll("-", "_")}wiki`;
}

function latestQualificationOperation(operations, wiki) {
  return [
    ...(operations?.running || []),
    ...(operations?.queued || []),
    ...(operations?.recent || []),
  ]
    .filter((entry) => entry?.wiki === wiki && entry.action === "qualify")
    .sort((left, right) => Date.parse(right.updatedAt || right.requestedAt || 0)
      - Date.parse(left.updatedAt || left.requestedAt || 0))[0] || null;
}

function qualificationCandidatesForWiki(qualifications, wiki) {
  const candidates = Array.isArray(qualifications)
    ? qualifications.filter((candidate) => candidate?.wiki === wiki)
    : qualifications?.[wiki] || [];
  return [...candidates].sort((left, right) =>
    Number(right?.qualifiedAtUnix || 0) - Number(left?.qualifiedAtUnix || 0)
    || String(right?.snapshot || "").localeCompare(String(left?.snapshot || ""))
    || String(right?.runId || "").localeCompare(String(left?.runId || "")));
}

function top50OnboardingStatus({
  editions,
  lifecycle,
  qualifications,
  operations,
  capacityPolicy,
  executionMode = "direct",
}) {
  const activeOperations = [
    ...(operations?.running || []),
    ...(operations?.queued || []),
  ];
  const busy = activeOperations.length > 0;
  const campaignActive = activeOperations.some((operation) => operation?.top50Campaign === true);
  const entries = (Array.isArray(editions) ? editions : []).map((edition) => {
    const wiki = wikiForEdition(edition?.code);
    const lifecycleState = wiki ? lifecycle?.wikis?.[wiki] || null : null;
    const active = activeOperations.find((operation) => operation?.wiki === wiki) || null;
    const latestOperation = wiki ? latestQualificationOperation(operations, wiki) : null;
    const qualification = wiki ? qualificationCandidatesForWiki(qualifications, wiki)[0] || null : null;
    const publicationEligible = capacityPolicy?.wikis?.[wiki]?.publication_eligible === true;
    let state = wiki ? "unregistered" : "unsupported";

    if (active) {
      state = ACTIVE_OPERATION_STATES.has(active.state) ? active.state : "running";
    } else if (lifecycleState?.publication === "published") {
      state = lifecycleState.refresh === "scheduled" ? "published-scheduled" : "published-manual";
    } else if (lifecycleState?.publication === "retired") {
      state = "retired";
    } else if (qualification) {
      state = !qualification.structurallyValid
        ? "invalid-qualification"
        : publicationEligible ? "qualification-review" : "capacity-review";
    } else if (latestOperation?.state === "failed") {
      state = "failed";
    } else if (lifecycleState?.publication === "hidden" && lifecycleState?.refresh === "qualification") {
      state = "ready";
    } else if (lifecycleState) {
      state = "inactive";
    }

    return {
      rank: edition?.rank ?? null,
      code: edition?.code || "",
      name: edition?.name || edition?.code || "Unknown edition",
      wiki,
      state,
      publication: lifecycleState?.publication || null,
      refresh: lifecycleState?.refresh || null,
      publicationEligible,
      qualification: qualification ? {
        snapshot: qualification.snapshot || null,
        runId: qualification.runId || null,
        source: qualification.source || null,
        qualifiedAtUnix: qualification.qualifiedAtUnix || null,
        artifactCount: qualification.artifactCount || 0,
        structurallyValid: qualification.structurallyValid === true,
        error: qualification.error || null,
      } : null,
      latestOperation: latestOperation ? {
        requestId: latestOperation.requestId || null,
        state: latestOperation.state || null,
        stage: latestOperation.stage || null,
        progress: latestOperation.progress || null,
        snapshot: latestOperation.selectedSnapshot || latestOperation.version || null,
        errorSummary: latestOperation.errorSummary || null,
        remediation: latestOperation.remediation || null,
        updatedAt: latestOperation.updatedAt || latestOperation.requestedAt || null,
      } : null,
    };
  });

  const firstActionable = entries.find((entry) =>
    ["unregistered", "ready", ...BLOCKED_STATES].includes(entry.state));
  const next = firstActionable && !BLOCKED_STATES.has(firstActionable.state)
    ? {
        wiki: firstActionable.wiki,
        rank: firstActionable.rank,
        kind: firstActionable.state === "unregistered" ? "register" : "qualify",
      }
    : null;
  const count = (predicate) => entries.filter(predicate).length;

  return {
    total: entries.length,
    published: count((entry) => entry.state === "published-scheduled" || entry.state === "published-manual"),
    active: count((entry) => ACTIVE_OPERATION_STATES.has(entry.state)),
    awaitingReview: count((entry) => REVIEW_STATES.has(entry.state)),
    awaitingCapacity: count((entry) => entry.state === "capacity-review"),
    awaitingQualificationReview: count((entry) => entry.state === "qualification-review"),
    ready: count((entry) => entry.state === "ready"),
    unregistered: count((entry) => entry.state === "unregistered"),
    blocked: count((entry) => BLOCKED_STATES.has(entry.state)),
    executionMode,
    busy,
    campaignActive,
    next,
    canAdvance: executionMode === "queue" && !busy && next !== null,
    entries,
  };
}

module.exports = {top50OnboardingStatus, wikiForEdition};
