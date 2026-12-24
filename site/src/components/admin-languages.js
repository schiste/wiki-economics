import {explainFailure} from "./admin-failures.js";
import {editionName} from "./edition-name.js";
import {monthName} from "./admin-words.js";

const RUNNING = new Set(["starting", "running", "cancelling"]);

/** Every job under way or waiting, whichever worker owns it. */
export function currentWork(status) {
  const operations = status.adminOperations ?? {};
  const requested = [...(operations.running ?? []), ...(operations.queued ?? [])];
  const direct = status.job?.running && !requested.some(entry => entry.runId === status.job.runId) ? [status.job] : [];
  const byOperator = [...requested, ...direct].map(entry => ({...entry, canStop: entry.state !== "cancelling"}));
  const claimed = new Set(byOperator.map(entry => entry.wiki).filter(Boolean));
  const byFleet = (status.fleet?.work ?? [])
    .filter(entry => ["running", "queued", "waiting_upstream"].includes(entry.state) && !claimed.has(entry.wiki))
    .map(entry => ({...entry, action: "run", requestId: entry.taskId, canStop: false}));
  return [...byOperator, ...byFleet].map(entry => ({
    id: entry.requestId ?? entry.runId ?? `${entry.action}:${entry.wiki}`,
    requestId: entry.requestId ?? null,
    wiki: entry.wiki ?? entry.cohortProgress?.currentWiki ?? null,
    action: entry.action ?? "run",
    state: entry.state === "stalled" ? "stuck" : entry.state === "waiting_upstream" ? "wikimedia"
      : RUNNING.has(entry.state) ? "running" : "queued",
    detail: entry.progress?.detail ?? entry.stageLabel ?? null,
    percent: entry.progress?.percent ?? null,
    since: entry.startedAt ?? entry.requestedAt ?? entry.updatedAt ?? null,
    log: [entry.log ?? status.wikiJobs?.[entry.wiki]?.log ?? []].flat().join("").slice(-6000),
    canStop: entry.canStop,
  }));
}

/** What to offer after a failure. The server decides which retries are safe. */
function retries(wiki, truth, version) {
  const labels = {run: "Try again", "quarantine-retry": "Try again", "patrol-rebuild": "Rebuild patrol data",
    "fleet-recover": "Restart it", "artifact-scrub": "Verify published files", "publication-recovery-audit": "Check publishing health"};
  return (truth.allowedActions ?? []).map(({id, label, taskId, confirmation}) => ({
    action: id,
    label: labels[id] ?? label,
    options: ["fleet-recover", "artifact-scrub", "publication-recovery-audit"].includes(id) ? {} : {wiki, ...version, ...(taskId ? {taskId} : {})},
    ...(confirmation ? {confirm: {text: confirmation}} : {}),
  }));
}

/** One language in plain words, with the single most useful next step. */
export function languageStatus(wiki, status, work = currentWork(status)) {
  const truth = status.operationalTruth?.wikis?.[wiki] ?? {};
  const lifecycle = truth.lifecycle ?? status.wikiLifecycle?.wikis?.[wiki] ?? status.wikiStates?.[wiki] ?? {};
  const {published = null, ready = null, latestAvailable = null} = truth.snapshots ?? {};
  const fleet = (status.fleet?.work ?? []).find(entry => entry.wiki === wiki);
  const blocker = (status.operationalTruth?.pipeline?.blockerGroups ?? []).find(group => group.affectedWikis?.includes(wiki));
  const candidate = truth.candidate ?? {};
  const job = work.find(entry => entry.wiki === wiki);
  const isPublic = lifecycle.publication === "published";
  const testing = lifecycle.publication === "hidden" && lifecycle.refresh === "qualification";
  const newest = status.wikiLifecycle?.wikis?.[wiki]?.fleet_resource_class === "isolated" && latestAvailable ? {version: latestAvailable} : {};
  const seen = published ? `Readers still see ${monthName(published)}.` : "Nothing is public yet.";
  const describe = (tone, label, detail, next = []) => ({
    wiki, name: editionName(wiki), tone, label, detail, next, isPublic, testing,
    month: published, updates: isPublic ? {scheduled: "Automatic", paused: "Paused"}[lifecycle.refresh] ?? "Manual" : "Off",
  });

  if (job?.state === "stuck") return describe("bad", "Stuck", `The job stopped responding. ${seen}`,
    [{action: "recover-admin", label: "Restart it", options: {}}]);
  if (job?.state === "running" || (!job && RUNNING.has(candidate.state))) {
    return describe("work", testing ? "Being tested" : "Updating", job?.detail ?? candidate.stageLabel ?? "Work has started.");
  }
  if (job?.state === "wikimedia") return describe("wait", "Waiting for Wikimedia", `Wikimedia has not finished the files this needs. It continues by itself. ${seen}`);
  if (job) return describe("wait", "In line", `It starts when a worker is free. ${seen}`);
  if (lifecycle.publication === "retired") return describe("off", "Retired", "This language is no longer updated.");
  if (testing && truth.qualification?.structurallyValid) {
    return describe("act", "Ready for your approval", `The test on ${monthName(truth.qualification.snapshot)} data passed.`,
      [{action: "promote-qualification", label: "Review and approve", options: {wiki}}]);
  }
  if (candidate.state === "failed" || ["quarantined", "stalled"].includes(fleet?.state)) {
    const reason = explainFailure(candidate.remediationCode ?? blocker?.code,
      candidate.errorSummary ?? blocker?.summary ?? fleet?.error ?? "The last update stopped.", candidate.remediation ?? blocker?.remediation);
    return describe("bad", testing ? "Test failed" : "Update failed", isPublic ? `${reason} ${seen}` : reason, retries(wiki, truth, newest));
  }
  if (testing) return describe("act", "Not tested yet", "A test downloads the history and calculates everything without publishing it.",
    [{action: "qualify", label: "Run the test", options: {wiki}}]);
  if (ready && (!published || ready > published)) {
    return describe("act", "New data ready", `${monthName(ready)} is calculated and waiting to be published.`);
  }
  if (isPublic && truth.metrics?.published && !truth.metrics.published.complete) {
    return describe("bad", "Data missing", published ? "Some published statistics are missing. Update this language to replace them."
      : "Approved, but no data has been published yet.", [{action: "run", label: "Update now", options: {wiki, ...newest}}]);
  }
  if (latestAvailable && published && latestAvailable > published) {
    return describe("wait", "Update available", lifecycle.refresh === "scheduled"
      ? `${monthName(latestAvailable)} will be processed automatically.`
      : `${monthName(latestAvailable)} is available from Wikimedia.`,
    lifecycle.refresh === "paused" ? [] : [{action: "run", label: "Update now", options: {wiki, ...newest}}]);
  }
  for (const [field, label, name] of [["themes", "Themes behind", "theme rings"], ["registrations", "New accounts behind", "new-account figures"]]) {
    const month = truth[field];
    if (isPublic && published && month !== undefined && month !== published) {
      return describe("wait", label, `${month ? `The ${name} still show ${monthName(month)}` : `The ${name} are missing`}. Everything else is up to date. The next monthly update tries again, or use "Rebuild everything" under Advanced.`);
    }
  }
  return describe(isPublic ? "ok" : "off", isPublic ? "Up to date" : "Not public", isPublic ? "No action needed." : "This language is registered but inactive.");
}

export function listLanguages(status, work = currentWork(status)) {
  const wikis = new Set([
    ...Object.keys(status.wikiLifecycle?.wikis ?? {}),
    ...Object.keys(status.wikiStates ?? {}),
    ...Object.keys(status.operationalTruth?.wikis ?? {}),
  ]);
  const order = ["bad", "act", "work", "wait", "ok", "off"];
  return [...wikis].map(wiki => languageStatus(wiki, status, work))
    .sort((a, b) => order.indexOf(a.tone) - order.indexOf(b.tone) || a.name.localeCompare(b.name));
}
