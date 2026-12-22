import {operationState} from "./operation-state.js";

const RECEIPT_SCHEMA_VERSION = 1;
const DEFAULT_RECEIPT_KEY = "wiki-economics.admin.operation-receipts.v1";

const PROJECT_PIPELINE_STAGES = Object.freeze([
  {id: "snapshot", label: "Choose the month", receiptStages: ["snapshot_validate", "candidate_discovery"]},
  {id: "source", label: "Download the edit history", receiptStages: ["source_window"]},
  {id: "ingest", label: "Read the edit history", receiptStages: ["source_window"]},
  {id: "metrics", label: "Calculate statistics", receiptStages: ["compute"]},
  {id: "patrol_source", label: "Download the patrol log", receiptStages: ["patrol_preflight", "patrol_fetch"]},
  {id: "patrol_metrics", label: "Calculate patrol statistics", receiptStages: ["patrol_compute"]},
  {id: "validation", label: "Check the result", receiptStages: ["candidate_validate", "qualification_validate"]},
  {id: "publication", label: "Publish", receiptStages: []},
]);

function receiptFor(candidate, names) {
  const receipts = Array.isArray(candidate?.stages) ? candidate.stages : [];
  return [...receipts].reverse().find((receipt) => names.includes(receipt.stage)) || null;
}

function receiptSucceeded(receipt) {
  return receipt && (receipt.state === "succeeded" || receipt.reused || receipt.skipped);
}

function laterReceiptSucceeded(candidate, stageIndex) {
  return PROJECT_PIPELINE_STAGES.slice(stageIndex + 1, -1).some((stage) =>
    stage.receiptStages.some((name) => receiptSucceeded(receiptFor(candidate, [name]))));
}

/**
 * Convert immutable run receipts and publication evidence into one ordered
 * operator-facing stage ledger. Status is about the selected candidate run;
 * a healthy older public generation therefore never paints a failed update
 * green.
 */
export function deriveProjectPipelineStages({candidate = null, truth = {}, manifestWiki = {}, lifecycle = null,
  operationActive = false, publicationPreflight = null} = {}) {
  const selectedSnapshot = candidate?.selectedSnapshot || candidate?.snapshot || truth.snapshots?.candidate
    || truth.snapshots?.qualification || truth.snapshots?.published || null;
  const publishedSnapshot = truth.snapshots?.published || null;
  const manifestSnapshot = manifestWiki.snapshot?.version || manifestWiki.raw?.version || null;
  const manifestMatchesSelection = !selectedSnapshot || !manifestSnapshot || manifestSnapshot === selectedSnapshot;
  const qualificationReady = Boolean(truth.qualification?.structurallyValid);
  const readyMatches = Boolean(selectedSnapshot && truth.ready?.snapshot === selectedSnapshot);
  const failedStage = candidate?.failingStage || (candidate?.state === "failed" ? candidate?.stage : null);
  const activeStage = operationActive ? (candidate?.currentStage || candidate?.stage || null) : null;
  const blockedRetry = candidate?.retryable === false;
  const sourceReceipt = receiptFor(candidate, ["source_window"]);
  const sourceComplete = receiptSucceeded(sourceReceipt)
    || laterReceiptSucceeded(candidate, 1)
    || Boolean(manifestMatchesSelection && (manifestWiki.snapshot?.ready || manifestWiki.ingest?.ready));
  const rawSourceAvailable = manifestMatchesSelection && Number(manifestWiki.raw?.files || 0) > 0;
  const parquetTotal = Number(manifestWiki.parquet?.total || 0);
  const ingestComplete = sourceComplete
    || Boolean(manifestMatchesSelection && manifestWiki.ingest?.ready)
    || (manifestMatchesSelection && parquetTotal > 0 && Number(manifestWiki.parquet?.done || 0) >= parquetTotal);
  const candidateMetricComplete = truth.metrics?.candidate?.complete === true;
  const publishedMetricComplete = truth.metrics?.published?.complete === true;
  const metricsComplete = receiptSucceeded(receiptFor(candidate, ["compute"]))
    || laterReceiptSucceeded(candidate, 3)
    || candidateMetricComplete
    || (!candidate && publishedMetricComplete);
  const patrolSourceComplete = receiptSucceeded(receiptFor(candidate, ["patrol_fetch"]))
    || laterReceiptSucceeded(candidate, 4)
    || Boolean(manifestMatchesSelection && manifestWiki.patrol?.source_ready);
  const patrolMetricsComplete = receiptSucceeded(receiptFor(candidate, ["patrol_compute"]))
    || laterReceiptSucceeded(candidate, 5)
    || Boolean(manifestMatchesSelection && manifestWiki.patrol?.metric_ready);
  const validationComplete = receiptSucceeded(receiptFor(candidate, ["candidate_validate", "qualification_validate"]))
    || readyMatches || qualificationReady;
  const targetIsPublic = Boolean(selectedSnapshot && publishedSnapshot === selectedSnapshot
    && lifecycle?.publication === "published" && publishedMetricComplete);
  const hiddenQualification = lifecycle?.publication === "hidden" && lifecycle?.refresh === "qualification";

  const completed = {
    snapshot: receiptSucceeded(receiptFor(candidate, ["snapshot_validate"])) || Boolean(selectedSnapshot),
    source: sourceComplete || rawSourceAvailable || qualificationReady,
    ingest: ingestComplete || qualificationReady,
    metrics: metricsComplete || qualificationReady,
    patrol_source: patrolSourceComplete || qualificationReady,
    patrol_metrics: patrolMetricsComplete || qualificationReady,
    validation: validationComplete || qualificationReady,
    publication: targetIsPublic,
  };
  const dependency = {
    snapshot: true,
    source: completed.snapshot,
    ingest: completed.source,
    metrics: completed.ingest,
    patrol_source: completed.snapshot,
    patrol_metrics: completed.patrol_source && completed.metrics,
    validation: completed.metrics && completed.patrol_metrics,
    publication: completed.validation,
  };
  const failedStageIds = new Set();
  for (const stage of PROJECT_PIPELINE_STAGES) {
    if (stage.receiptStages.includes(failedStage)) failedStageIds.add(stage.id);
  }
  // source_window is a transaction covering transfer and ingest. If it failed
  // before a metric-input generation existed, only fetch is the failed stage;
  // ingest accurately remains waiting on it.
  if (failedStage === "source_window" && !ingestComplete) failedStageIds.delete("ingest");

  let upstreamBlocked = false;
  return PROJECT_PIPELINE_STAGES.map((stage) => {
    const receipt = receiptFor(candidate, stage.receiptStages);
    const active = stage.receiptStages.includes(activeStage);
    let status;
    if (stage.id === "publication" && hiddenQualification) status = qualificationReady ? "ready" : "waiting";
    else if (active) status = "running";
    else if (failedStageIds.has(stage.id)) status = "blocked";
    else if (completed[stage.id]) status = "complete";
    else if (stage.id === "publication" && publicationPreflight && !publicationPreflight.eligible) status = "blocked";
    else if (upstreamBlocked || !dependency[stage.id]) status = "waiting";
    else status = "ready";

    if (status === "blocked") upstreamBlocked = true;
    const actionAllowed = !operationActive;
    let blockedReason = null;
    if (operationActive) blockedReason = "Wait for the current job to finish.";
    else if (blockedRetry && (status === "blocked" || upstreamBlocked)) {
      blockedReason = candidate?.remediation || "Fix the recorded failure first.";
    } else if (!dependency[stage.id] && status !== "not_applicable") {
      const previous = PROJECT_PIPELINE_STAGES[Math.max(0, PROJECT_PIPELINE_STAGES.findIndex((item) => item.id === stage.id) - 1)];
      blockedReason = `Needs “${previous.label.toLowerCase()}” first.`;
    }
    return {
      ...stage,
      status,
      receipt,
      selectedSnapshot,
      publishedSnapshot,
      actionAllowed: Boolean(actionAllowed && !blockedReason),
      blockedReason,
    };
  });
}

export function summarizePublicationBlockers(blockers = []) {
  const incompatible = [];
  const remaining = [];
  for (const blocker of blockers) {
    const match = String(blocker).match(/^(.+?) candidates have incompatible merge schemas or algorithm versions between (.+)$/);
    if (match) incompatible.push({metric: match[1], boundary: match[2]});
    else remaining.push(String(blocker));
  }
  const summaries = [];
  if (incompatible.length) {
    const boundaries = [...new Set(incompatible.map((item) => item.boundary))];
    summaries.push({
      code: "incompatible_metric_versions",
      title: "Some results come from an older version",
      detail: `${incompatible.length} statistic${incompatible.length === 1 ? " was" : "s were"} calculated with different versions (${boundaries.join("; ")}). Rebuild the older results so they can be combined.`,
      metrics: incompatible.map((item) => item.metric),
    });
  }
  summaries.push(...remaining.map((detail) => ({code: "publication_blocker", title: "A publishing requirement failed", detail, metrics: []})));
  return summaries;
}

function operationTime(operation) {
  return Date.parse(operation?.finishedAt || operation?.updatedAt || operation?.startedAt || operation?.requestedAt || 0);
}

function operationScope(operation) {
  const action = operation?.action || "operation";
  const family = new Set(["publication-preflight", "rebuild-compatibility-cohort", "publish"]).has(action)
    ? "publication-recovery"
    : action;
  return `${family}:${operation?.wiki || "global"}`;
}

export function unresolvedOperationFailure(recent = []) {
  const terminal = [...recent].sort((left, right) => operationTime(right) - operationTime(left));
  return terminal.find((candidate) => {
    if (!new Set(["failed", "interrupted", "stalled", "quarantined"]).has(candidate?.state)) return false;
    if (candidate.supersededByRequestId || candidate.resolvedByRequestId) return false;
    const failedAt = operationTime(candidate);
    return !terminal.some((later) => operationTime(later) > failedAt
      && operationScope(later) === operationScope(candidate)
      && new Set(["succeeded", "superseded"]).has(later?.state));
  }) || null;
}

function validReceipt(receipt) {
  return receipt && receipt.schemaVersion === RECEIPT_SCHEMA_VERSION
    && typeof receipt.id === "string" && receipt.id.length > 0
    && typeof receipt.recordedAt === "string"
    && typeof receipt.state === "string";
}

const SESSION_RECEIPT_KEY = "wiki-economics.admin.operation-receipts.v2";

export function createReceiptSession(storage = null) {
  let owner = null;
  let revision = 0;
  function clear() {
    owner = null;
    revision++;
    try {
      const target = storage ?? globalThis.localStorage;
      target?.removeItem(SESSION_RECEIPT_KEY);
      target?.removeItem(DEFAULT_RECEIPT_KEY);
    } catch {
      // Storage is optional. In-memory state still resets on logout.
    }
    return [];
  }
  function select(auth) {
    const next = auth?.enabled === false ? "local"
      : auth?.authenticated && auth.user?.username ? "user:" + auth.user.username : null;
    if (!next) return clear();
    if (owner === next) return undefined;
    if (owner !== null) clear();
    owner = next;
    revision++;
    try {
      const target = storage ?? globalThis.localStorage;
      // Legacy arrays have no identity, so they cannot be migrated safely.
      target?.removeItem(DEFAULT_RECEIPT_KEY);
      const raw = target?.getItem(SESSION_RECEIPT_KEY);
      if (!raw) return [];
      const value = JSON.parse(raw);
      if (value?.schemaVersion === 2 && value.owner === owner && Array.isArray(value.receipts)) {
        return value.receipts.filter(validReceipt).slice(0, 40);
      }
      target.removeItem(SESSION_RECEIPT_KEY);
    } catch {
      return [];
    }
    return [];
  }
  function save(receipts) {
    if (!owner) return false;
    try {
      const target = storage ?? globalThis.localStorage;
      if (!target) return false;
      target.setItem(SESSION_RECEIPT_KEY, JSON.stringify({schemaVersion: 2, owner, receipts: receipts.slice(0, 40)}));
      return true;
    } catch {
      return false;
    }
  }
  return {select, save, clear, revision: () => revision};
}

export function upsertOperationReceipt(receipts, receipt, {now = () => new Date().toISOString(), limit = 40} = {}) {
  const normalized = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    id: receipt.id,
    requestId: receipt.requestId || null,
    action: receipt.action || "operation",
    wiki: receipt.wiki || null,
    state: receipt.state,
    title: receipt.title || "Operator action",
    detail: receipt.detail || null,
    recordedAt: receipt.recordedAt || now(),
    updatedAt: receipt.updatedAt || now()
  };
  if (!validReceipt(normalized)) throw new Error("operation receipt requires an id and state");
  const existing = receipts.find((candidate) => candidate.id === normalized.id);
  const combined = existing ? {...existing, ...normalized, recordedAt: existing.recordedAt} : normalized;
  return [combined, ...receipts.filter((candidate) => candidate.id !== normalized.id)]
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    .slice(0, limit);
}

function operationReceiptsFromStatus(status) {
  const operations = status?.adminOperations;
  if (!operations) return [];
  return [
    ...(operations.running || []),
    ...(operations.queued || []),
    ...(operations.recent || [])
  ].filter((operation) => operation.requestId).map((operation) => ({
    id: `request:${operation.requestId}`,
    requestId: operation.requestId,
    action: operation.action,
    wiki: operation.wiki || null,
    state: operationState(operation),
    title: `${(operation.action || "operation").replaceAll("-", " ").replace(/^./, (character) => character.toUpperCase())}${operation.wiki ? ` · ${operation.wiki}` : ""}`,
    detail: operation.errorSummary || operation.error || operation.stageLabel || operation.stage || null,
    recordedAt: operation.requestedAt || operation.startedAt || operation.updatedAt,
    updatedAt: operation.updatedAt || operation.finishedAt || operation.startedAt
  }));
}

export function reconcileOperationReceipts(receipts, status, options = {}) {
  return operationReceiptsFromStatus(status).reduce(
    (current, receipt) => upsertOperationReceipt(current, receipt, options),
    receipts
  );
}

export function hasActiveAdminWork(status) {
  return Boolean(status?.job?.running
    || Number(status?.adminOperations?.counts?.running || 0) > 0
    || Number(status?.adminOperations?.counts?.queued || 0) > 0
    || Number(status?.fleet?.counts?.running || 0) > 0);
}

export function createAdaptivePoll({poll, isActive = () => false,
  isVisible = () => globalThis.document?.visibilityState !== "hidden",
  setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout,
  intervals = {active: 1000, idle: 5000, hidden: 30000, errorMaximum: 60000},
  onError = error => console.error("Status poll failed", error)}) {
  let state = {phase: "stopped"};
  let failures = 0;

  function delay() {
    if (!isVisible()) return intervals.hidden;
    if (failures) return Math.min(intervals.idle * (2 ** failures), intervals.errorMaximum);
    return isActive() ? intervals.active : intervals.idle;
  }

  function begin() {
    const controller = new AbortController();
    const request = {phase: "polling", controller, rerun: false};
    state = request;
    request.promise = Promise.resolve().then(() => {
      if (state === request) return poll(controller.signal);
    }).then(result => {
      if (state === request) failures = 0;
      return result;
    }).catch(error => {
      if (state === request) {
        failures += 1;
        onError(error);
      }
      return null;
    }).finally(() => {
      if (state !== request) return;
      const waiting = {phase: "waiting"};
      state = waiting;
      waiting.timer = setTimer(() => {
        if (state === waiting) void begin();
      }, request.rerun ? 0 : delay());
    });
    return request.promise;
  }

  function refresh() {
    switch (state.phase) {
      case "stopped": return Promise.resolve(null);
      case "polling":
        state.rerun = true;
        return state.promise;
      case "waiting":
        clearTimer(state.timer);
        return begin();
      default: throw new Error("Unknown polling state");
    }
  }

  function start() {
    return state.phase === "stopped" ? begin() : state.promise ?? Promise.resolve(null);
  }

  function stop() {
    const previous = state;
    state = {phase: "stopped"};
    if (previous.phase === "polling") previous.controller.abort();
    if (previous.phase === "waiting") clearTimer(previous.timer);
  }

  return {start, stop, refresh, state: () => ({running: state.phase !== "stopped",
    pending: state.phase === "polling", failures, nextDelay: delay()})};
}

// Install the lock synchronously, including for callers in the same event turn.
export function createCommandRunner(send) {
  const active = new Set();
  return async (action, options = null) => {
    const normalized = typeof options === "string" ? {wiki: options} : options ?? {};
    const key = JSON.stringify([action, Object.entries(normalized).sort(([a], [b]) => a.localeCompare(b))]);
    if (active.has(key)) return null;
    active.add(key);
    try {
      return await send(action, normalized);
    } finally {
      active.delete(key);
    }
  };
}

const countFormatter = new Intl.NumberFormat();

export function formatCount(value) {
  const count = Number(value);
  return Number.isFinite(count) ? countFormatter.format(count) : "—";
}
