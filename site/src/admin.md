---
title: Admin
toc: false
---

# Language data control room

<p class="admin-page-intro">Add a Wikipedia language, track its data processing, approve its validated edition, and publish it.</p>

```js
import {
  createAdaptivePoll,
  createCommandRunner,
  createAdminViewNavigation,
  deriveOperatorSituation,
  deriveProjectPipelineStages,
  hasActiveAdminWork,
  createReceiptSession,
  formatCount,
  reconcileOperationReceipts,
  summarizePipelineIssues,
  summarizePublicationBlockers,
  summarizeOperatorStatus,
  upsertOperationReceipt
} from "./components/admin-console.js"
import {operationState, operationSucceeded} from "./components/operation-state.js"
```

```js
const initialManifest = await FileAttachment("data/manifest.json").json()

function emptyWikiStatus(name) {
  return {
    name,
    tracked: false,
    raw: {version: null, files: 0, size: "0 B", details: []},
    parquet: {done: 0, total: 0, in_progress: 0, missing: [], size: "0 B"},
    patrol: {xml: 0, events: 0, rights: 0, groups: 0, source_ready: 0, metric_ready: 0},
    metrics: [],
    dashboard: [],
    status: "needs_fetch"
  }
}
```

```js
const API = globalThis.__wikiEconAdminApiBase || "http://127.0.0.1:3001/api"
const apiAvailable = Mutable(false)
const jobStatus = Mutable(null)
const authState = Mutable({enabled: false, authenticated: true, loginUrl: null, logoutUrl: null, user: null})
const liveManifest = Mutable(initialManifest)
const selectedWikiState = Mutable(null)
const initialRunId = typeof location !== "undefined" ? new URL(location.href).searchParams.get("run") : null
const selectedRunState = Mutable(initialRunId)
const operationReceiptState = Mutable([])
const receiptSession = createReceiptSession()
function clearOperatorSession() {
  operationReceiptState.value = receiptSession.clear()
  jobStatus.value = null
  apiAvailable.value = false
  selectedRunState.value = null
  selectedWikiState.value = null
  liveManifest.value = initialManifest
  adminUiState.notice = null
  adminUiState.lastKnownRunner = null
}
function signOut() {
  statusPoller?.stop()
  clearOperatorSession()
}
function setSelectedWiki(value, userInitiated = true) {
  if (userInitiated) adminUiState.selectedWikiUser = true
  selectedWikiState.value = value
}
function setSelectedRun(value) {
  selectedRunState.value = value || null
  if (typeof history !== "undefined" && typeof location !== "undefined") {
    const url = new URL(location.href)
    if (value) url.searchParams.set("run", value)
    else url.searchParams.delete("run")
    history.replaceState(null, "", url)
  }
}
const adminUiState = globalThis.__wikiEconAdminState ??= {
  showRunningLog: false,
  showJobLog: false,
  onboardingWiki: null,
  snapshotVersion: "",
  lastKnownRunner: null,
  onboardingMode: "qualification",
  onboardingResourceClass: "medium_large",
  notice: null,
  receiptSequence: 0
}
adminUiState.selectedWikiUser ??= false
let statusPoller = null
const SNAPSHOT_VERSION_RE = /^\d{4}-\d{2}$/
const languageNames = typeof Intl !== "undefined" && Intl.DisplayNames
  ? new Intl.DisplayNames(["en"], {type: "language"})
  : null

function cliFlags(manifest = initialManifest || {}) {
  const dataDir = manifest?.data_dir || "data"
  const outputDir = manifest?.output_dir || "output"
  return `--data-dir ${dataDir} --output-dir ${outputDir}`
}

// The server reports its actual runner (compiled binary on Toolforge via
// WIKI_ECON_BIN, `cargo run --release --` in local dev) via the /status
// payload, but that hint is shown precisely when the API is unreachable —
// so we cache the last successfully-observed runner label client-side and
// fall back to the cargo default only if we've never heard from the server.
function runnerCommand() {
  return adminUiState.lastKnownRunner?.label || "cargo run --release --"
}

function normalizeSnapshotVersion(value) {
  const trimmed = typeof value === "string" ? value.trim() : ""
  return trimmed || null
}

function validSnapshotVersion(value) {
  const normalized = normalizeSnapshotVersion(value)
  return normalized && SNAPSHOT_VERSION_RE.test(normalized) ? normalized : null
}

function wikipediaProjectLabel(wiki) {
  if (!wiki) return "Unknown project"
  const code = wiki.endsWith("wiki") ? wiki.slice(0, -4) : wiki
  // Intl.DisplayNames.of throws RangeError on inputs that aren't valid
  // BCP-47 tags (e.g. "simple", "bat_smg", "zh_classical", "nrm"); also
  // returns the input unchanged if it doesn't recognize the tag. Try the
  // raw code first, then a hyphen-normalized variant for codes that use
  // MediaWiki's underscore convention. Fall through to the bare wiki name
  // on any failure so the picker label can never crash.
  const variants = [code, code.replace(/_/g, "-")]
  for (const candidate of variants) {
    let language = null
    try { language = languageNames?.of(candidate) ?? null } catch { language = null }
    if (language && language.toLowerCase() !== candidate.toLowerCase()) {
      return `${language} Wikipedia (${wiki})`
    }
  }
  return `${wiki} (Wikipedia)`
}

function wikipediaProjectSearchText(wiki) {
  return `${wiki} ${wikipediaProjectLabel(wiki)}`.toLowerCase()
}

function preferredSnapshotVersion() {
  // A version is a strict operator pin, never a calendar-derived default.
  // Leaving it blank delegates selection to Rust's completed-dump resolver.
  return validSnapshotVersion(adminUiState.snapshotVersion) ?? null
}

function setLogButtonLabel(button, expanded) {
  const expandLabel = button.dataset.expandLabel || "Show output"
  const collapseLabel = button.dataset.collapseLabel || "Hide output"
  const lines = button.dataset.lines || "0"
  button.textContent = `${expanded ? collapseLabel : expandLabel} (${lines} lines)`
}

function toggleLogSection(event, key) {
  const button = event.currentTarget
  adminUiState[key] = !adminUiState[key]
  const expanded = adminUiState[key]
  const section = button.closest(".admin-log-section")
  const output = section?.querySelector(".admin-job-log")
  if (output) output.hidden = !expanded
  setLogButtonLabel(button, expanded)
}

async function copyTextToClipboard(text, button, successLabel = "Copied") {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const textarea = document.createElement("textarea")
    textarea.value = text
    textarea.setAttribute("readonly", "")
    textarea.style.position = "absolute"
    textarea.style.left = "-9999px"
    document.body.appendChild(textarea)
    textarea.select()
    document.execCommand("copy")
    textarea.remove()
  }

  if (!button) return
  const originalLabel = button.dataset.originalLabel || ""
  button.dataset.originalLabel = originalLabel || button.innerHTML
  button.innerHTML = successLabel
  clearTimeout(button._copyResetTimer)
  button._copyResetTimer = setTimeout(() => {
    button.innerHTML = button.dataset.originalLabel || originalLabel
  }, 1500)
}

function copyIconButton(getText, label = "Copy output") {
  return html`<button
    class="admin-icon-btn admin-copy-btn"
    title=${label}
    aria-label=${label}
    onclick=${(event) => copyTextToClipboard(getText(), event.currentTarget)}
  >
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M5 2.5A1.5 1.5 0 0 1 6.5 1h5A1.5 1.5 0 0 1 13 2.5v7A1.5 1.5 0 0 1 11.5 11h-5A1.5 1.5 0 0 1 5 9.5z"></path>
      <path d="M3.5 5A1.5 1.5 0 0 0 2 6.5v6A1.5 1.5 0 0 0 3.5 14h5A1.5 1.5 0 0 0 10 12.5V12H6.5A2.5 2.5 0 0 1 4 9.5V5z"></path>
    </svg>
  </button>`
}

// diskHeadroom/rawCleanup come from admin-server.cjs's trackStageFromChunk,
// which sniffs them out of the Rust CLI's fetch/ingest log lines (there's
// no structured event channel) — either can be absent (older job, or the
// stage hasn't happened yet), so render nothing rather than a false badge.
function pipelineBadges(diskHeadroom, rawCleanup) {
  const badges = []
  if (diskHeadroom) {
    badges.push(html`<span class="admin-badge ${diskHeadroom.ok ? "ok" : "fail"}" title=${diskHeadroom.message || ""}>
      ${diskHeadroom.ok ? "Disk headroom OK" : "Disk headroom check failed"}
    </span>`)
  }
  if (rawCleanup?.done) {
    badges.push(html`<span class="admin-badge ok" title=${rawCleanup.message || ""}>Raw dump cleaned up</span>`)
  }
  return badges.length ? html`<div class="admin-pipeline-badges">${badges}</div>` : ""
}

function adminConnectionHelp() {
  const auth = authState.value || {}
  if (auth.enabled && auth.authenticated === false) {
    const loginUrl = auth.loginUrl || "/admin/login"
    return html`<span style="color:#c62828">authentication required</span> — <a href=${loginUrl}>sign in</a>`
  }
  return html`<span style="color:#c62828">API offline</span> — run <code>scripts/dev.sh</code> or <code>WIKI_ECON_ADMIN_ENABLED=1 node site/admin-server.cjs</code>`
}

function adminConnectionWarning() {
  const auth = authState.value || {}
  if (auth.enabled && auth.authenticated === false) {
    const loginUrl = auth.loginUrl || "/admin/login"
    return html`<div class="warning">Admin authentication required. <a href=${loginUrl}>Sign in</a> to continue.</div>`
  }
  return html`<div class="warning">Start the dev/operator admin server to enable commands: <code>scripts/dev.sh</code> or <code>WIKI_ECON_ADMIN_ENABLED=1 node site/admin-server.cjs</code></div>`
}

function recordOperationReceipt(receipt) {
  const now = new Date().toISOString()
  const id = receipt.id || `local:${Date.now()}:${adminUiState.receiptSequence++}`
  const next = upsertOperationReceipt(operationReceiptState.value, {
    ...receipt,
    id,
    updatedAt: receipt.updatedAt || now,
    recordedAt: receipt.recordedAt || now
  })
  operationReceiptState.value = next
  receiptSession.save(next)
  return id
}

function syncOperationReceipts(status) {
  const next = reconcileOperationReceipts(operationReceiptState.value, status)
  if (JSON.stringify(next) !== JSON.stringify(operationReceiptState.value)) {
    operationReceiptState.value = next
    receiptSession.save(next)
  }
}

async function checkApi(signal) {
  try {
    const r = await fetch(`${API}/status`, {credentials: "same-origin", signal})
    if (r.status === 401 && !signal.aborted) clearOperatorSession()
    const data = await r.json()
    if (signal.aborted) return
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid status response")
    if (r.status === 401) {
      apiAvailable.value = false
      jobStatus.value = data
      authState.value = data?.auth || {enabled: true, authenticated: false, loginUrl: "/admin/login", logoutUrl: null, user: null}
      return
    }
    if (r.ok) {
      apiAvailable.value = true
      jobStatus.value = data
      authState.value = data?.auth || {enabled: false, authenticated: true, loginUrl: null, logoutUrl: null, user: null}
      const restored = receiptSession.select(authState.value)
      if (restored !== undefined) operationReceiptState.value = restored
      if (data.manifest?.wikis) {
        liveManifest.value = data.manifest
      }
      if (data.runner?.label) {
        adminUiState.lastKnownRunner = data.runner
      }
      syncOperationReceipts(data)
    } else {
      apiAvailable.value = false
      jobStatus.value = data
    }
  } catch (error) {
    if (signal.aborted) return
    apiAvailable.value = false
    jobStatus.value = null
    throw error
  }
}

const runCommand = createCommandRunner(async (action, options) => {
  const revision = receiptSession.revision()
  try {
    const requestedVersion = normalizeSnapshotVersion(options.version)
    if (requestedVersion && !SNAPSHOT_VERSION_RE.test(requestedVersion)) {
      recordOperationReceipt({
        action,
        wiki: options.wiki,
        state: "failed",
        title: `${actionLabel(action)} was not started`,
        detail: "Invalid snapshot version. Use YYYY-MM."
      })
      return null
    }
    const body = JSON.stringify({
      ...(options.wiki ? {wiki: options.wiki} : {}),
      ...(requestedVersion ? {version: requestedVersion} : {}),
      ...(options.requestId ? {requestId: options.requestId} : {}),
      ...(options.taskId ? {taskId: options.taskId} : {}),
      ...(options.mode ? {mode: options.mode} : {}),
      ...(options.resourceClass ? {resourceClass: options.resourceClass} : {}),
      ...(options.operation ? {operation: options.operation} : {}),
      ...(options.refresh ? {refresh: options.refresh} : {}),
      ...(options.freshnessSlaDays != null ? {freshnessSlaDays: options.freshnessSlaDays} : {}),
      ...(options.lifecycleRevision ? {lifecycleRevision: options.lifecycleRevision} : {}),
      ...(options.qualificationRunId ? {qualificationRunId: options.qualificationRunId} : {}),
      ...(options.candidateRunId ? {candidateRunId: options.candidateRunId} : {}),
      ...(options.acknowledgeBlockedRetry ? {acknowledgeBlockedRetry: true} : {})
    })
    const r = await fetch(`${API}/${action}`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body,
      credentials: "same-origin"
    })
    if (revision !== receiptSession.revision()) return null
    if (r.status === 401) clearOperatorSession()
    const data = await r.json()
    if (r.status === 401) {
      authState.value = data?.auth || {enabled: true, authenticated: false, loginUrl: "/admin/login", logoutUrl: null, user: null}
      recordOperationReceipt({
        action,
        wiki: options.wiki,
        state: "failed",
        title: `${actionLabel(action)} was not started`,
        detail: "Admin authentication is required. Sign in again to continue."
      })
      return null
    }
    if (revision !== receiptSession.revision()) return null
    if (!r.ok || data.error) {
      recordOperationReceipt({
        action,
        wiki: options.wiki,
        state: "failed",
        title: `${actionLabel(action)} was not started`,
        detail: data.error || "Admin request failed (HTTP " + r.status + ")"
      })
      return null
    }
    adminUiState.notice = data.queued
      ? `${actionLabel(action)} queued as ${data.requestId}`
      : `${actionLabel(action)} accepted`
    recordOperationReceipt({
      id: data.requestId ? `request:${data.requestId}` : undefined,
      requestId: data.requestId,
      action,
      wiki: options.wiki,
      state: data.queued ? "queued" : "accepted",
      title: `${actionLabel(action)} ${data.queued ? "queued" : "accepted"}`,
      detail: data.requestId ? `Request ${data.requestId}` : "The admin server accepted the operation."
    })
    adminUiState.showRunningLog = false
    adminUiState.showJobLog = false
    await statusPoller?.refresh()
    return data
  } catch (e) {
    if (revision !== receiptSession.revision()) return null
    recordOperationReceipt({
      action,
      wiki: options.wiki,
      state: "failed",
      title: `${actionLabel(action)} was not started`,
      detail: "Admin server not reachable. Run scripts/dev.sh or start the Toolforge admin service."
    })
    return null
  }
})

async function registerWiki(wiki, mode, resourceClass, {start = false, version = null} = {}) {
  const result = await runCommand(start ? "onboard-wiki" : "register-wiki", {
    wiki, mode, resourceClass, version, lifecycleRevision: jobStatus.value?.lifecycleRevision || null
  })
  if (!result?.registered) return
  setSelectedWiki(wiki)
  if (start && !result.queued && result.nextAction) {
    await runCommand(result.nextAction, {wiki, version})
  }
}

function actionLabel(action) {
  switch (action) {
    case "fetch": return "prepare history sources"
    case "patrol-fetch": return "fetch patrol"
    case "ingest": return "ingest"
    case "compute": return "compute"
    case "patrol-compute": return "refresh patrol"
    case "patrol-rebuild": return "refetch and rebuild patrol"
    case "merge": return "merge data"
    case "publish": return "publish candidates"
    case "site": return "rebuild site"
    case "fleet-recover": return "recover fleet"
    case "quarantine-retry": return "retry quarantined task"
    case "publication-recovery-audit": return "audit publication recovery"
    case "publication-preflight": return "run publication preflight"
    case "artifact-scrub": return "scrub published artifacts"
    case "recover-admin": return "recover operator queue"
    case "qualify": return "qualify project"
    case "onboard-top50": return "start top-50 onboarding"
    case "register-wiki": return "add project"
    case "onboard-wiki": return "add and start project"
    case "update-lifecycle": return "update lifecycle policy"
    case "promote-qualification": return "promote qualification"
    case "retire-candidate": return "retire candidate"
    case "rebuild-candidate": return "rebuild candidate"
    case "rebuild-compatibility-cohort": return "rebuild compatibility cohort"
    case "cleanup": return "cleanup"
    case "cancel": return "cancel"
    case "run": return "prepare update"
    default: return action
  }
}

function actionTooltip(action) {
  switch (action) {
    case "fetch":
      return "Download, validate, ingest, and release one history source at a time; committed sources are reused after interruption."
    case "patrol-fetch":
      return "Download or refresh the patrol logging sources needed to compute patrol metrics."
    case "ingest":
      return "Convert the available raw history dumps into parquet partitions, skipping already completed sources."
    case "compute":
      return "Compute the core economic metrics from the ingested parquet data for this wiki."
    case "patrol-compute":
      return "Check upstream readiness, fetch any missing patrol sources, then resume patrol computation from existing month shards."
    case "patrol-rebuild":
      return "Check upstream readiness, fetch any missing patrol sources, then rebuild only this wiki's patrol metrics."
    case "merge":
      return "Regenerate merged publication data without rebuilding the website."
    case "publish":
      return "Select valid ready candidates, validate the publication, and atomically switch the live generation."
    case "site":
      return "Rebuild and validate only the website against the currently published data."
    case "fleet-recover":
      return "Reclaim stale fleet leases and requeue recoverable work without touching healthy tasks."
    case "quarantine-retry":
      return "Requeue one exact authenticated fleet task after its failure cause has been corrected."
    case "publication-recovery-audit":
      return "Audit interrupted publication transactions without changing production state."
    case "publication-preflight":
      return "Authenticate ready candidates and show the exact wiki-by-family change plan without publishing."
    case "artifact-scrub":
      return "Sequentially rehash and semantically verify every published artifact."
    case "recover-admin":
      return "Requeue an operator operation only after its dedicated worker heartbeat has been stale for ten minutes."
    case "qualify":
      return "Run fetch, ingest, compute, patrol, and validation as a publication-invisible qualification."
    case "register-wiki":
      return "Persist this project in the lifecycle registry before any data is downloaded."
    case "update-lifecycle":
      return "Atomically change scheduling, resource class, freshness SLA, or per-wiki dataset row floors and record the operator action."
    case "promote-qualification":
      return "Copy one exact validated qualification into a managed candidate, then update lifecycle policy only after that succeeds."
    case "retire-candidate":
      return "Retire one exact unpublished ready candidate. The active publication and rollback generation are protected."
    case "rebuild-candidate":
      return "Build a new immutable candidate for the exact snapshot without modifying the existing candidate or live publication."
    case "rebuild-compatibility-cohort":
      return "Rebuild only the older candidate cohort identified by the current publication preflight, sequentially on the bounded medium worker."
    case "cleanup":
      return "Remove temporary files and invalid ingest markers for this wiki."
    case "cancel":
      return "Stop the currently running pipeline job."
    case "run":
      return "Prepare and validate a new immutable candidate for this wiki without publishing it directly."
    default:
      return ""
  }
}

function actionTooltipWithApi(action, enabled = true) {
  const base = actionTooltip(action)
  return enabled ? base : `${base} Admin API offline.`
}

statusPoller = createAdaptivePoll({
  poll: checkApi,
  isActive: () => hasActiveAdminWork(jobStatus.value),
  onError: error => console.error("Admin status unavailable", error)
})
void statusPoller.start()
// Stop the sole adaptive status loop on hot reload.
invalidation.then(() => {
  statusPoller?.stop()
})
```

```js
const apiStatus = apiAvailable
const job = jobStatus
const auth = authState
const currentManifest = liveManifest || initialManifest || {generated_at: "unknown", wikis: {}, merged: []}
const currentWikis = currentManifest.wikis || {}
const lifecycleStates = job?.wikiStates || currentManifest.lifecycle?.wikis || {}
const lifecycleDatasetContracts = job?.wikiLifecycle?.publication_contract?.datasets || {}
const lifecycleRevision = job?.lifecycleRevision || null
const lifecycleAudit = job?.lifecycleAudit || {events: [], invalid: []}
const qualifications = job?.qualifications || {}
const top50Onboarding = job?.top50Onboarding || null
const refreshWikis = job?.refreshWikis || Object.entries(lifecycleStates).filter(([, state]) => state.refresh === "scheduled").map(([wiki]) => wiki)
const publishedWikis = job?.publishedWikis || Object.entries(lifecycleStates).filter(([, state]) => state.publication === "published").map(([wiki]) => wiki)
const wikiJobMap = job?.wikiJobs || {}
const wikiJobHistory = job?.wikiJobHistory || {}
const globalJob = job?.globalJob || null
const fleet = job?.fleet || {counts: {}, work: [], quarantine: [], recentFailures: []}
const fleetByWiki = new Map((fleet.work || []).map((entry) => [entry.wiki, entry]))
const adminOperations = job?.adminOperations || {executionMode: "direct", counts: {}, queued: [], running: [], recent: []}
const operatorOperations = [
  ...(adminOperations.running || []),
  ...(adminOperations.queued || []),
  ...(adminOperations.recent || [])
]
const operatorOperationByWiki = new Map()
for (const operation of operatorOperations) {
  if (operation.wiki && !operatorOperationByWiki.has(operation.wiki)) operatorOperationByWiki.set(operation.wiki, operation)
}
const adminRuns = job?.adminRuns || {active: null, recent: []}
const freshness = job?.freshness || {status: "unknown", alerts: [], summary: {}}
const snapshotPlans = job?.snapshotPlans || []
const latestPlanByWiki = new Map()
for (const plan of snapshotPlans) {
  const current = latestPlanByWiki.get(plan.wiki)
  if (!current || plan.snapshot > current.snapshot) latestPlanByWiki.set(plan.wiki, plan)
}
const operationalTruth = job?.operationalTruth || {
  public: {status: freshness.status || "unknown", alerts: freshness.alerts || [], scrub: {state: "missing"}},
  pipeline: {status: "unknown", issues: []},
  infrastructure: {status: "unknown", issues: [], activeRequests: []},
  wikis: {}
}
const operationalWikiTruth = operationalTruth.wikis || {}
const supportedWikis = Array.from(new Set(job?.supportedWikis || [])).sort((a, b) => a.localeCompare(b))
const operatorSummary = summarizeOperatorStatus(job || {})
const operatorSituation = deriveOperatorSituation(job || {})
```

<p class="filter-desc">Last scanned: ${currentManifest.generated_at}${apiStatus ? html` · <span style="color:#2e7d32">API connected</span>` : html` · ${adminConnectionHelp()}`}</p>

```js
const adminViewController = createAdminViewNavigation()
invalidation.then(() => adminViewController.dispose())
display(adminViewController.element)
```

<div data-admin-view="runs">

```js
const operationReceipts = operationReceiptState
const visibleOperationReceipts = operationReceipts.slice(0, 8)

function receiptTone(state) {
  if (["failed", "interrupted", "quarantined", "stalled"].includes(state)) return "danger"
  if (["running", "cancelling"].includes(state)) return "active"
  if (["queued", "waiting_upstream", "accepted"].includes(state)) return "waiting"
  if (state === "succeeded") return "success"
  return "neutral"
}

function receiptStateLabel(state) {
  return state ? state.replaceAll("_", " ").replace(/^./, (character) => character.toUpperCase()) : "Unknown"
}

function receiptTime(value) {
  if (!value) return "time unknown"
  const delta = Date.now() - Date.parse(value)
  if (!Number.isFinite(delta)) return value
  if (Math.abs(delta) < 60_000) return "just now"
  if (Math.abs(delta) < 3_600_000) return `${Math.floor(Math.abs(delta) / 60_000)}m ago`
  return `${Math.floor(Math.abs(delta) / 3_600_000)}h ago`
}

function clearResolvedOperationReceipts() {
  const retained = operationReceiptState.value.filter((receipt) =>
    !["succeeded", "failed", "cancelled", "accepted"].includes(receipt.state))
  operationReceiptState.value = retained
  receiptSession.save(retained)
}

display(visibleOperationReceipts.length ? html`<section class="admin-operation-receipts" aria-labelledby="operation-receipts-title">
  <header>
    <div>
      <h2 id="operation-receipts-title">Operation receipts</h2>
      <span>Durable outcomes from this browser and authenticated server records.</span>
    </div>
    <button class="admin-btn small" onclick=${clearResolvedOperationReceipts}>Clear resolved</button>
  </header>
  <div class="admin-operation-receipt-list" role="log" aria-live="polite" aria-relevant="additions text">
    ${visibleOperationReceipts.map((receipt) => html`<article class=${`admin-operation-receipt ${receiptTone(receipt.state)}`}>
      <span class="admin-operation-receipt-state">${receiptStateLabel(receipt.state)}</span>
      <div><strong>${receipt.title}</strong>${receipt.detail ? html`<span>${receipt.detail}</span>` : ""}</div>
      <time datetime=${receipt.updatedAt}>${receiptTime(receipt.updatedAt)}</time>
    </article>`)}
  </div>
</section>` : html`<div class="admin-operation-receipts empty" role="status" aria-live="polite">
  <strong>No operator action receipts yet.</strong>
  <span>Queued, completed, and failed actions will remain here across page reloads.</span>
</div>`)
```

</div>

<!-- ── Job output panel ───────────────────────────────────── -->

<div data-admin-view="runs">

```js
const trackedWikiEntries = Object.entries(currentWikis)
const trackedWikiNames = trackedWikiEntries.map(([name]) => name)
```

```js
const effectiveJob = job?.job || null
const runningWiki = effectiveJob?.running ? effectiveJob.wiki ?? null : null
const allWikiNames = Array.from(new Set([
  ...trackedWikiNames,
  ...Object.keys(lifecycleStates),
  ...Object.keys(wikiJobMap),
  ...Object.keys(wikiJobHistory),
  ...Object.keys(qualifications),
  ...Object.keys(operationalWikiTruth),
  ...(fleet.work || []).map((entry) => entry.wiki),
  ...operatorOperations.map((entry) => entry.wiki),
  ...snapshotPlans.map((entry) => entry.wiki),
  ...(runningWiki ? [runningWiki] : [])
])).filter(Boolean)
const inlineRunningJob = effectiveJob?.running && runningWiki ? effectiveJob : null
const topLevelJob = effectiveJob && !effectiveJob.wiki ? effectiveJob : globalJob
function normalizeWikiStatus(name, value = {}) {
  const fallback = emptyWikiStatus(name)
  return {
    ...fallback,
    ...value,
    tracked: true,
    raw: {...fallback.raw, ...(value.raw || {})},
    parquet: {...fallback.parquet, ...(value.parquet || {})},
    patrol: {...fallback.patrol, ...(value.patrol || {})},
    metrics: Array.isArray(value.metrics) ? value.metrics : [],
    dashboard: Array.isArray(value.dashboard) ? value.dashboard : []
  }
}
const wikiMap = new Map(trackedWikiEntries.map(([name, value]) => [name, normalizeWikiStatus(name, value)]))
for (const name of allWikiNames) {
  if (!wikiMap.has(name)) wikiMap.set(name, emptyWikiStatus(name))
}

function latestWikiJob(name) {
  if (name === runningWiki && inlineRunningJob) return inlineRunningJob
  const candidates = [
    operatorOperationByWiki.get(name),
    wikiJobMap[name],
    wikiJobHistory[name]?.[0],
    operationalWikiTruth[name]?.candidate
  ].filter(Boolean)
  return candidates.sort((left, right) => Date.parse(operationTimestamp(right) || 0) - Date.parse(operationTimestamp(left) || 0))[0] || null
}

function operationalState(name, wiki) {
  const direct = latestWikiJob(name)
  const fleetWork = fleetByWiki.get(name)
  const truth = operationalWikiTruth[name]
  const lifecycle = lifecycleStates[name]
  if (direct?.running || direct?.state === "running" || direct?.state === "cancelling") return direct.state || "running"
  if (direct?.state === "queued") return "queued"
  if (direct?.state === "waiting_upstream") return "waiting_upstream"
  if (fleetWork?.state) return fleetWork.state
  if (direct?.interrupted) return "interrupted"
  if (direct?.cancelled) return "cancelled"
  if (direct && (direct.state === "failed" || (direct.exitCode != null && !operationSucceeded(direct)))) return "failed"
  if (lifecycle?.publication === "hidden" && lifecycle?.refresh === "qualification"
      && truth?.qualification?.structurallyValid) return "qualified"
  if (!wiki.tracked && latestPlanByWiki.has(name)) return "planned"
  return wiki.status || "needs_fetch"
}

const operationalPriority = {
  stalled: 0,
  quarantined: 1,
  interrupted: 2,
  failed: 3,
  waiting_upstream: 4,
  running: 5,
  cancelling: 6,
  queued: 7,
  planned: 7,
  needs_fetch: 10,
  needs_patrol_fetch: 11,
  needs_ingest: 12,
  needs_compute: 13,
  needs_patrol_compute: 14,
  needs_merge: 15,
  cancelled: 16,
  qualified: 29,
  complete: 30
}

const wikiEntries = Array.from(wikiMap.entries()).sort(([leftName, left], [rightName, right]) => {
  const leftState = operationalState(leftName, left)
  const rightState = operationalState(rightName, right)
  return (operationalPriority[leftState] ?? 20) - (operationalPriority[rightState] ?? 20)
    || leftName.localeCompare(rightName)
})
const wikiNames = wikiEntries.map(([name]) => name)
const activeOperatorWiki = adminOperations.running?.[0]?.wiki || adminOperations.queued?.[0]?.wiki || null
const selectedWikiCandidate = (adminUiState.selectedWikiUser && wikiNames.includes(selectedWikiState) ? selectedWikiState : null)
  || runningWiki
  || activeOperatorWiki
  || wikiNames[0]
  || "—"
if (selectedWikiCandidate !== "—" && selectedWikiCandidate !== selectedWikiState) {
  setSelectedWiki(selectedWikiCandidate, false)
}
const selectedWiki = selectedWikiCandidate.trim().toLowerCase()
const hasSelectedWiki = selectedWiki !== "—"
```

</div>

```js
const attentionStates = new Set(["stalled", "quarantined", "interrupted", "failed"])
const blockerGroupCount = operationalTruth.pipeline?.blockerGroups?.length || 0
const pipelineIssueSummaries = summarizePipelineIssues(
  operationalTruth.pipeline?.issues || [],
  operationalTruth.pipeline?.blockerGroups || []
)
const activeRunKeys = new Set([
  ...(inlineRunningJob ? [`run:${inlineRunningJob.runId || inlineRunningJob.wiki || "direct"}`] : []),
  ...(fleet.work || []).filter((entry) => entry.state === "running").map((entry) => `fleet:${entry.taskId || entry.wiki}`),
  ...(adminOperations.running || []).map((entry) => `run:${entry.runId || entry.requestId}`),
])
const activeCount = activeRunKeys.size
const activeWork = [
  ...(adminOperations.running || []).map((entry) => ({...entry, source: "operator"})),
  ...(fleet.work || []).filter((entry) => entry.state === "running").map((entry) => ({...entry, source: "fleet"})),
]

function openSituationOperation(operation = operatorSituation.operation) {
  if (!operation) return
  setSelectedRun(operation.runId || operation.requestId || operation.taskId || null)
  showAdminArea("runs", "admin-view-runs")
}

function requestCompatibilityRepair(retry = false) {
  const verb = retry ? "Retry" : "Repair"
  const token = retry ? "retry compatibility" : "repair compatibility"
  openTypedApproval({
    title: `${verb} candidate compatibility`,
    summary: `${verb} the incompatible candidate cohort with the current deployed binary. Wikimedia source identities are refreshed before patrol work, and completed candidate work is retained if another project fails.`,
    token,
    facts: [
      ["Public site", "No immediate public change"],
      ["Execution", "One project at a time; later projects continue after an individual failure"],
      ["Reuse", "Validated history, metrics, and completed candidates are retained"],
    ],
    submitLabel: `${verb} compatibility repair`,
    successTitle: `${verb} registered`,
    onApprove: () => runCommand("rebuild-compatibility-cohort"),
  })
}

function showAdminArea(viewName, targetId = null, focusSelector = null) {
  adminViewController.select(viewName)
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const target = targetId ? document.getElementById(targetId) : null
    target?.scrollIntoView({behavior: "smooth", block: "start"})
    const focusTarget = focusSelector ? document.querySelector(focusSelector) : null
    focusTarget?.focus({preventScroll: true})
  }))
}

function inspectProject(name) {
  setSelectedWiki(name)
  showAdminArea("wikis", "admin-view-wikis")
}

function reviewRowFloors(name) {
  const lifecycle = document.getElementById(`admin-lifecycle-${name}`)
  const floors = lifecycle?.querySelector(".admin-lifecycle-row-floors")
  if (!lifecycle || !floors) return inspectProject(name)
  floors.open = true
  lifecycle.scrollIntoView({behavior: "smooth", block: "center"})
  floors.querySelector("input")?.focus({preventScroll: true})
}

function openTypedApproval({
  title,
  summary,
  token,
  facts = [],
  submitLabel = "Register approval",
  successTitle = "Approval registered",
  onApprove
}) {
  const previous = adminUiState.approvalDialog
  if (previous?.isConnected) {
    if (previous.open && typeof previous.close === "function") previous.close()
    else previous.remove()
  }

  const dialog = html`<dialog class="admin-approval-dialog" aria-labelledby="admin-approval-title">
    <form class="admin-approval-sheet">
      <header>
        <div>
          <span>Operator approval</span>
          <h2 id="admin-approval-title">${title}</h2>
        </div>
        <span class="admin-approval-lock" aria-label="Authenticated approval">Authenticated</span>
      </header>
      <p class="admin-approval-summary">${summary}</p>
      ${facts.length ? html`<dl class="admin-approval-facts">
        ${facts.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}
      </dl>` : ""}
      <label class="admin-approval-token">
        <span>Type <code>${token}</code> to authorize this exact operation.</span>
        <input type="text" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label=${`Type ${token} to authorize`}>
      </label>
      <div class="admin-approval-status pending" role="status" aria-live="polite">
        <i aria-hidden="true"></i>
        <div><strong>Not submitted</strong><span>The approval is registered only after the server returns a request receipt.</span></div>
      </div>
      <footer>
        <button type="button" class="admin-btn admin-approval-cancel">Cancel</button>
        <button type="submit" class="admin-btn primary admin-approval-submit" disabled>${submitLabel}</button>
      </footer>
    </form>
  </dialog>`
  const form = dialog.querySelector("form")
  const input = dialog.querySelector("input")
  const cancelButton = dialog.querySelector(".admin-approval-cancel")
  const submitButton = dialog.querySelector(".admin-approval-submit")
  const status = dialog.querySelector(".admin-approval-status")
  let submitting = false

  function setStatus(tone, heading, detail) {
    status.className = `admin-approval-status ${tone}`
    status.querySelector("strong").textContent = heading
    status.querySelector("span").textContent = detail
  }

  function closeDialog() {
    if (dialog.open && typeof dialog.close === "function") dialog.close()
    else dialog.remove()
  }

  input.addEventListener("input", () => {
    submitButton.disabled = submitting || input.value !== token
  })
  cancelButton.addEventListener("click", closeDialog)
  dialog.addEventListener("cancel", (event) => {
    if (submitting) event.preventDefault()
  })
  dialog.addEventListener("close", () => {
    if (adminUiState.approvalDialog === dialog) adminUiState.approvalDialog = null
    dialog.remove()
  }, {once: true})
  form.addEventListener("submit", async (event) => {
    event.preventDefault()
    if (submitting || input.value !== token) return
    submitting = true
    input.disabled = true
    cancelButton.disabled = true
    submitButton.disabled = true
    submitButton.textContent = "Registering approval…"
    setStatus("submitting", "Registering approval", "Waiting for the authenticated admin server to return a durable request receipt.")

    const result = await onApprove()
    if (!result) {
      submitting = false
      input.disabled = false
      cancelButton.disabled = false
      submitButton.disabled = input.value !== token
      submitButton.textContent = "Try again"
      setStatus("failed", "Approval not registered", "The server did not return a receipt. Review the operation receipt for the reason, then try again.")
      input.focus()
      return
    }

    const requestId = result.requestId || null
    setStatus(
      "success",
      successTitle,
      requestId
        ? `Request ${requestId} is ${result.queued ? "queued for a worker" : "accepted by the admin server"}.`
        : "The admin server accepted the operation."
    )
    cancelButton.disabled = false
    cancelButton.textContent = "Close"
    submitButton.disabled = false
    submitButton.textContent = "View in Runs & logs"
    submitButton.onclick = () => {
      closeDialog()
      showAdminArea("runs", "admin-view-runs")
    }
  })

  document.body.append(dialog)
  adminUiState.approvalDialog = dialog
  if (typeof dialog.showModal === "function") dialog.showModal()
  else dialog.setAttribute("open", "")
  requestAnimationFrame(() => input.focus())
  return dialog
}

function activeOperatorOperationForWiki(name) {
  const operation = operatorOperationByWiki.get(name)
  return operation && ["queued", "waiting_upstream", "running", "cancelling"].includes(operation.state)
    ? operation
    : null
}

function promoteQualification(name, qualification, options = {}) {
  const lifecycle = lifecycleStates[name]
  if (!qualification?.structurallyValid || !lifecycleRevision || !lifecycle) {
    recordOperationReceipt({
      state: "failed",
      action: "promote-qualification",
      title: `${name} was not promoted`,
      detail: "A valid qualification receipt and current lifecycle revision are required. Refresh the page before retrying."
    })
    return
  }
  const refresh = options.refresh || "scheduled"
  const resourceClass = options.resourceClass || lifecycle.fleet_resource_class || qualification.resourceClass || "medium_large"
  const freshnessSlaDays = Number(options.freshnessSlaDays || lifecycle.freshness_sla_days || 14)
  const floorEntries = Object.entries(options.minimumRowsByDataset || {})
  const floorSummary = floorEntries.length
    ? floorEntries.map(([dataset, rows]) => `${dataset}: ${rows == null ? "dataset default" : formatCount(rows)}`).join(", ")
    : "Use dataset defaults"
  const currentBlockers = operationalTruth.public?.publication?.preflight?.blockers?.length || 0
  const publicationNote = currentBlockers
    ? ` The current fleet publication has ${currentBlockers} preflight blocker${currentBlockers === 1 ? "" : "s"}; promotion is still safe, but dewiki will remain private until those blockers are corrected and publication succeeds.`
    : " Promotion prepares the exact candidate; the public site changes only after a passing fleet-wide publication."
  const token = `promote ${name}`
  openTypedApproval({
    title: `Approve ${wikipediaProjectLabel(name)}`,
    summary: `Approve this exact qualification and create a managed candidate.${publicationNote}`,
    token,
    facts: [
      ["Qualification", qualification.runId],
      ["Snapshot", qualification.snapshot],
      ["Evidence location", qualification.source === "isolated" ? "Isolated Toolforge run" : "Production output"],
      ["Future updates", refresh === "scheduled" ? "Scheduled" : "Manual"],
      ["Worker class", resourceClass.replaceAll("_", " / ")],
      ["Freshness SLA", `${freshnessSlaDays} days`],
      ["Per-wiki row floors", floorSummary],
      ["Public effect", "No immediate public change"]
    ],
    successTitle: `${name} approval registered`,
    onApprove: () => runCommand("promote-qualification", {
      wiki: name,
      version: qualification.snapshot,
      qualificationRunId: qualification.runId,
      lifecycleRevision,
      refresh,
      resourceClass,
      freshnessSlaDays,
      ...(floorEntries.length ? {minimumRowsByDataset: options.minimumRowsByDataset} : {})
    })
  })
}

display(html`<div class="admin-command-header">
  <div class="admin-command-health ${operatorSituation.state}">
    <span class="admin-command-kicker">Right now</span>
    <strong>${operatorSituation.headline}</strong>
    <span>${operatorSituation.detail}</span>
    <small>${operatorSituation.nextAction}</small>
  </div>
  <dl class="admin-command-facts">
    <div><dt>Public data</dt><dd class=${operationalTruth.public?.status === "healthy" ? "ok" : operationalTruth.public?.status === "critical" ? "bad" : ""}>${operationalTruth.public?.status || "unknown"}</dd></div>
    <div><dt>Update pipeline</dt><dd class=${operationalTruth.pipeline?.status === "healthy" ? "ok" : operationalTruth.pipeline?.status === "degraded" ? "bad" : ""}>${operationalTruth.pipeline?.status || "unknown"}</dd></div>
    <div><dt>Infrastructure</dt><dd class=${operationalTruth.infrastructure?.status === "available" ? "ok" : ""}>${operationalTruth.infrastructure?.status || "unknown"}</dd></div>
    <div><dt>Last operator result</dt><dd class=${operatorSituation.state === "failed" || operatorSituation.state === "critical" ? "bad" : operatorSituation.state === "running" ? "active" : ""}>${operatorSituation.operation ? receiptStateLabel(operatorSituation.operation.state) : "No unresolved run"}</dd></div>
  </dl>
  <div class="admin-command-session">
    <span>${auth?.user?.name || auth?.user?.email || (auth?.enabled ? "Sign-in required" : "Local operator")}</span>
    ${auth?.enabled && auth?.authenticated === false
      ? html`<a class="admin-sign-in-link" href=${auth.loginUrl || "/admin/login"}>Sign in</a>`
      : auth?.logoutUrl ? html`<a href=${auth.logoutUrl} onclick=${signOut}>Sign out</a>` : ""}
  </div>
  <div class="admin-command-actions" aria-label="Primary operator actions">
    ${auth?.enabled && auth?.authenticated === false
      ? html`<a class="admin-btn primary" href=${auth.loginUrl || "/admin/login"}>Sign in to add a language</a>`
      : operatorSituation.state === "failed" && operatorSituation.operation?.action === "rebuild-compatibility-cohort"
      ? html`<button class="admin-btn primary" ?disabled=${!apiStatus} onclick=${() => requestCompatibilityRepair(true)}>Retry compatibility repair</button>`
      : operatorSituation.operation
        ? html`<button class="admin-btn primary" onclick=${() => openSituationOperation()}>${operatorSituation.state === "running" ? "Watch current run" : "Open current operation"}</button>`
        : ["critical", "blocked", "attention"].includes(operatorSituation.state)
          ? html`<button class="admin-btn primary" onclick=${() => showAdminArea("overview", "admin-decisions")}>Review required decision</button>`
          : html`<button class="admin-btn primary" onclick=${() => showAdminArea("wikis", "admin-start-work", ".admin-wiki-combobox")}>Add a language edition</button>`}
    <button class="admin-btn" onclick=${() => showAdminArea("runs", "admin-view-runs")}>See all runs and logs${activeCount ? ` (${activeCount})` : ""}</button>
    <button class="admin-btn" onclick=${() => showAdminArea("overview", "admin-decisions")}>Review decisions${operatorSummary.decisionCount ? ` (${operatorSummary.decisionCount})` : ""}</button>
  </div>
</div>`)
```

<div id="admin-control-room" class="chart-section admin-control-room" data-admin-view="overview">

```js
const rolloutQualificationCount = operatorSummary.qualificationReady.length
display(html`<section id="admin-language-rollout" class="admin-rollout-guide" aria-labelledby="admin-language-rollout-title">
  <header>
    <div><span>Language rollout</span><h2 id="admin-language-rollout-title">Add and publish a language edition</h2></div>
    <p>New editions stay hidden until a completed qualification is approved and a verified candidate is published.</p>
  </header>
  <ol class="admin-rollout-steps" aria-label="Language edition rollout steps">
    <li>
      <span class="admin-rollout-number" aria-hidden="true">1</span>
      <div><strong>Add a language</strong><span>Choose a Wikipedia and start its tracked data workflow. It is safe to leave running.</span></div>
      <button class="admin-btn primary" onclick=${() => showAdminArea("wikis", "admin-start-work", ".admin-wiki-combobox")}>Choose language</button>
    </li>
    <li>
      <span class="admin-rollout-number" aria-hidden="true">2</span>
      <div><strong>Review completed work</strong><span>${rolloutQualificationCount ? `${rolloutQualificationCount} qualification${rolloutQualificationCount === 1 ? " is" : "s are"} ready for approval.` : "Completed qualifications will appear here for exact-snapshot review."}</span></div>
      <button class="admin-btn" onclick=${() => showAdminArea("overview", "admin-decisions")}>${rolloutQualificationCount ? `Review ${rolloutQualificationCount} ready` : "Review qualifications"}</button>
    </li>
    <li>
      <span class="admin-rollout-number" aria-hidden="true">3</span>
      <div><strong>Verify and publish</strong><span>Run a fresh preflight. Publishing unlocks only when the verified candidate set passes every gate.</span></div>
      <button class="admin-btn" onclick=${() => showAdminArea("overview", "admin-publication-workbench")}>Open publish controls</button>
    </li>
  </ol>
</section>`)
```

## Work and decisions

```js
display(html`<div class="admin-control-grid">
  <section class="admin-now-panel" aria-labelledby="admin-now-title">
    <header><div><span>Current work</span><h3 id="admin-now-title">${activeWork.length ? `${activeWork.length} running now` : operatorSituation.headline}</h3></div><button class="admin-text-action" onclick=${() => showAdminArea("runs", "admin-view-runs")}>Open run history</button></header>
    ${activeWork.length ? html`<div class="admin-now-list">${activeWork.slice(0, 4).map((work) => html`<button onclick=${() => {
      if (work.wiki) setSelectedWiki(work.wiki)
      setSelectedRun(work.runId || work.taskId || null)
      showAdminArea("runs", "admin-view-runs")
    }}><i></i><span><strong>${work.wiki ? wikipediaProjectLabel(work.wiki) : work.cohortProgress?.currentWiki ? wikipediaProjectLabel(work.cohortProgress.currentWiki) : "Global operation"}</strong><small>${work.cohortProgress?.total ? `${work.cohortProgress.currentIndex || 1} of ${work.cohortProgress.total} projects · ` : ""}${work.stageLabel || work.stage || "Starting"}${work.progress?.percent != null ? ` · ${work.progress.percent}%` : ""}</small></span></button>`)}</div>`
      : operatorSituation.state === "failed"
        ? html`<div class="admin-current-incident">
            <strong>${operatorSituation.headline}</strong>
            <span>${operatorSituation.detail}</span>
            <small><b>Do this next:</b> ${operatorSituation.nextAction}</small>
            <div>
              <button class="admin-btn" onclick=${() => openSituationOperation()}>Open diagnosis and log</button>
              ${operatorSituation.operation?.action === "rebuild-compatibility-cohort" ? html`<button class="admin-btn primary" ?disabled=${!apiStatus} onclick=${() => requestCompatibilityRepair(true)}>Retry compatibility repair</button>` : ""}
            </div>
          </div>`
        : ["critical", "blocked", "attention"].includes(operatorSituation.state)
          ? html`<div class="admin-current-incident attention">
              <strong>${operatorSituation.headline}</strong>
              <span>${operatorSituation.detail}</span>
              <small><b>Do this next:</b> ${operatorSituation.nextAction}</small>
              <div><button class="admin-btn primary" onclick=${() => showAdminArea("overview", "admin-decisions")}>Review required decision</button></div>
            </div>`
          : operatorSituation.state === "queued"
            ? html`<div class="admin-idle-explanation"><strong>${operatorSituation.headline}</strong><span>${operatorSituation.detail}</span><small>${operatorSituation.nextAction}</small></div>`
            : html`<div class="admin-idle-explanation"><strong>Idle is normal.</strong><span>${operatorSituation.detail}</span><small>${operatorSituation.nextAction}</small></div>`}
    ${operatorSummary.queuedCount || operatorSummary.waitingUpstreamCount ? html`<div class="admin-queue-note"><strong>${operatorSummary.queuedCount} queued</strong><span>${operatorSummary.waitingUpstreamCount ? ` · ${operatorSummary.waitingUpstreamCount} waiting for Wikimedia` : " · waiting for the next worker"}</span></div>` : ""}
    ${operatorSituation.state === "idle" ? html`<button class="admin-btn primary" onclick=${() => showAdminArea("wikis", "admin-start-work", ".admin-wiki-combobox")}>Add a language edition</button>` : ""}
  </section>
  <section id="admin-decisions" class="admin-decision-panel" aria-labelledby="admin-decisions-title">
    <header><div><span>Operator decisions</span><h3 id="admin-decisions-title">${operatorSummary.decisionCount ? `${operatorSummary.decisionCount} ${operatorSummary.decisionCount === 1 ? "decision" : "decisions"} waiting` : "No decision needed"}</h3></div></header>
    ${operatorSummary.qualificationReady.map((qualification) => {
      const activePromotion = activeOperatorOperationForWiki(qualification.wiki)
      return html`<article class="admin-decision-item ready">
      <i aria-hidden="true"></i>
      <div><strong>${wikipediaProjectLabel(qualification.wiki)} is ready for approval</strong><span>Processing is complete: snapshot ${qualification.snapshot || "unknown"} has ${qualification.artifactCount} validated artifacts. Approval creates a managed candidate; the site changes only after publication passes.</span></div>
      <div class="admin-decision-actions">
        <button class="admin-btn primary" ?disabled=${Boolean(activePromotion)} onclick=${() => inspectProject(qualification.wiki)}>${activePromotion ? operationLabel(activePromotion.state) : "Review exact qualification"}</button>
        <button class="admin-btn" onclick=${() => inspectProject(qualification.wiki)}>Inspect evidence</button>
      </div>
    </article>`})}
    ${operatorSummary.blockerGroups.map((blocker) => html`<article class="admin-decision-item blocked">
      <i aria-hidden="true"></i>
      <div><strong>One setup constraint affects ${blocker.affectedWikis?.length || 0} projects</strong><span>${blocker.summary} Public versions remain online; these are not ${blocker.affectedWikis?.length || 0} separate data failures.</span><small><b>Required next step:</b> ${blocker.remediation}</small></div>
      <button class="admin-btn" onclick=${() => showAdminArea("wikis", "admin-view-wikis")}>See affected projects</button>
    </article>`)}
    ${operatorSummary.decisionCount === 0 ? html`<div class="admin-empty-decision"><strong>No manual decision is blocking the pipeline.</strong><span>Failures that can safely retry are handled by the worker queue.</span></div>` : ""}
  </section>
</div>`)
```

</div>

<div data-admin-view="runs">

```js
topLevelJob
  ? html`<div class="admin-job-panel ${topLevelJob.running ? "running" : topLevelJob.cancelled ? "failed" : topLevelJob.exitCode === 0 ? "success" : "failed"}">
      <div class="admin-job-header">
        <strong>${topLevelJob.running ? "Running..." : topLevelJob.cancelled ? "Cancelled" : topLevelJob.exitCode === 0 ? "Completed" : "Failed"}</strong>
        <code>${topLevelJob.command || ""}</code>
      </div>
      ${topLevelJob.running && job.progress ? html`<div class="admin-progress">
        <div class="admin-progress-info">
          <span class="admin-progress-stage">${job.progress.stage || "starting"}</span>
          <span class="admin-progress-detail">${job.progress.detail}</span>
          <span class="admin-progress-pct">${job.progress.pct}%</span>
        </div>
        <div class="admin-progress-track">
          <div class="admin-progress-fill" style=${"width:" + job.progress.pct + "%"}></div>
        </div>
      </div>` : ""}
      ${topLevelJob.running
        ? pipelineBadges(job.progress?.diskHeadroom, job.progress?.rawCleanup)
        : pipelineBadges(topLevelJob.diskHeadroom, topLevelJob.rawCleanup)}
      ${topLevelJob.running
        ? html`<div class="admin-log-section">
            <div class="admin-log-bar">
              <button
                class="admin-log-toggle admin-log-button"
                data-expand-label="Show log output"
                data-collapse-label="Hide log output"
                data-lines=${String((topLevelJob.log || []).length)}
                onclick=${(event) => toggleLogSection(event, "showRunningLog")}
              >
                ${adminUiState.showRunningLog ? "Hide log output" : "Show log output"} (${(topLevelJob.log || []).length} lines)
              </button>
              ${copyIconButton(() => (topLevelJob.log || []).join(""), "Copy full log")}
            </div>
            <pre class="admin-job-log" ?hidden=${!adminUiState.showRunningLog}>${(topLevelJob.log || []).join("")}</pre>
          </div>`
        : html`<div class="admin-log-section">
            <div class="admin-log-bar">
              <button
                class="admin-log-toggle admin-log-button"
                data-expand-label="Show log output"
                data-collapse-label="Hide log output"
                data-lines=${String((topLevelJob.log || []).length)}
                onclick=${(event) => toggleLogSection(event, "showJobLog")}
              >
                ${adminUiState.showJobLog ? "Hide log output" : "Show log output"} (${(topLevelJob.log || []).length} lines)
              </button>
              ${copyIconButton(() => (topLevelJob.log || []).join(""), "Copy full log")}
            </div>
            <pre class="admin-job-log admin-job-log-full" ?hidden=${!adminUiState.showJobLog}>${(topLevelJob.log || []).join("")}</pre>
          </div>`
      }
    </div>`
  : html`<span></span>`
```

</div>

<div id="admin-view-runs" class="chart-section admin-activity-section" data-admin-view="runs">

## Activity

```js
function operationTimestamp(operation) {
  return operation.updatedAt || operation.finishedAt || operation.startedAt || null
}

function operationLabel(state) {
  return ({
    running: "Running",
    cancelling: "Cancelling",
    queued: "Queued",
    waiting_upstream: "Waiting upstream",
    stalled: "Stalled",
    quarantined: "Quarantined",
    qualified: "Qualification ready",
    succeeded: "Succeeded",
    superseded: "Resolved by later success",
    failed: "Failed",
    interrupted: "Interrupted",
    cancelled: "Cancelled"
  })[state] || state || "Unknown"
}

function operationTone(state) {
  if (["failed", "interrupted", "quarantined", "stalled"].includes(state)) return "danger"
  if (["running", "cancelling"].includes(state)) return "active"
  if (["queued", "waiting_upstream"].includes(state)) return "waiting"
  if (["succeeded", "qualified", "superseded"].includes(state)) return "success"
  return "neutral"
}

function relativeTime(value) {
  if (!value) return "time unknown"
  const delta = Date.now() - Date.parse(value)
  if (!Number.isFinite(delta)) return formatRefreshTimestamp(value)
  const absolute = Math.abs(delta)
  if (absolute < 60_000) return "just now"
  if (absolute < 3_600_000) return `${Math.floor(absolute / 60_000)}m ago`
  if (absolute < 86_400_000) return `${Math.floor(absolute / 3_600_000)}h ago`
  return `${Math.floor(absolute / 86_400_000)}d ago`
}

const activityRows = [
  ...(adminRuns.active ? [{...adminRuns.active, source: "operator"}] : []),
  ...(fleet.work || []).map((entry) => ({
    ...entry,
    action: "prepare",
    source: "fleet",
    stage: entry.state === "queued" ? "waiting for worker" : "candidate preparation"
  })),
  ...(adminRuns.recent || []).map((entry) => ({...entry, source: "operator"})),
  ...Object.values(qualifications).flatMap((entries) => entries
    .filter((entry) => entry.structurallyValid)
    .map((entry) => ({
      ...entry,
      state: "qualified",
      action: "qualify",
      source: "qualification receipt",
      selectedSnapshot: entry.snapshot,
      finishedAt: entry.qualifiedAtUnix ? new Date(entry.qualifiedAtUnix * 1000).toISOString() : null,
      updatedAt: entry.qualifiedAtUnix ? new Date(entry.qualifiedAtUnix * 1000).toISOString() : null,
      stage: "qualification accepted"
    }))),
  ...Object.values(operationalWikiTruth)
    .filter((entry) => entry?.candidate)
    .map((entry) => ({...entry.candidate, wiki: entry.wiki, source: "candidate receipt"}))
]
  .map((entry) => {
    const durable = entry.runId
      ? Object.values(operationalWikiTruth).find((truth) => truth?.candidate?.runId === entry.runId)?.candidate
      : null
    return durable ? {...entry, ...durable, log: entry.log || durable.log || []} : entry
  })
  .filter((entry, index, rows) => {
    const identity = entry.runId
      ? `run:${entry.runId}`
      : entry.taskId
        ? `task:${entry.taskId}`
        : `fallback:${entry.source}:${entry.wiki || "global"}:${operationTimestamp(entry) || "unknown"}:${entry.state || "unknown"}`
    return rows.findIndex((candidate) => {
      const candidateIdentity = candidate.runId
        ? `run:${candidate.runId}`
        : candidate.taskId
          ? `task:${candidate.taskId}`
          : `fallback:${candidate.source}:${candidate.wiki || "global"}:${operationTimestamp(candidate) || "unknown"}:${candidate.state || "unknown"}`
      return candidateIdentity === identity
    }) === index
  })
  .sort((left, right) => {
    const priority = {running: 0, cancelling: 1, queued: 2, waiting_upstream: 3, stalled: 4, quarantined: 5, interrupted: 6, failed: 7}
    return (priority[left.state] ?? 20) - (priority[right.state] ?? 20)
      || Date.parse(operationTimestamp(right) || 0) - Date.parse(operationTimestamp(left) || 0)
  })
  .slice(0, 30)
```

```js
display(activityRows.length
  ? html`<div class="admin-activity-ledger">
      ${activityRows.map((operation) => html`<button
        class="admin-activity-row ${operationTone(operation.state)}"
        onclick=${() => {
          if (operation.wiki) setSelectedWiki(operation.wiki)
          setSelectedRun(operation.runId || operation.taskId || null)
        }}
      >
        <span class="admin-activity-state">${operationLabel(operation.state)}</span>
        <span class="admin-activity-main">
          <strong>${operation.wiki || "Global publication"}</strong>
          <span>${operation.stage || operation.action || "pipeline"}${operation.snapshot ? ` · ${operation.snapshot}` : ""}</span>
        </span>
        <span class="admin-activity-source">${operation.source}</span>
        <time datetime=${operationTimestamp(operation) || ""}>${relativeTime(operationTimestamp(operation))}</time>
      </button>`)}
    </div>`
  : html`<div class="admin-empty-state"><strong>No recent operator activity.</strong><span>Scheduled and manual runs will appear here as soon as they are queued.</span></div>`)
```

```js
const selectedRunId = selectedRunState
const selectedRun = activityRows.find((entry) => (entry.runId || entry.taskId) === selectedRunId) || null
const selectedRunTruth = selectedRun?.wiki ? operationalWikiTruth[selectedRun.wiki] || null : null

function bytesLabel(value) {
  if (!Number.isFinite(Number(value))) return "—"
  const bytes = Number(value)
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${formatCount(bytes)} B`
}

function durationLabel(value) {
  if (!Number.isFinite(Number(value))) return "—"
  const seconds = Number(value) / 1000
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m ${Math.round(seconds % 60)}s`
}

function runStages(run) {
  if (Array.isArray(run?.stages) && run.stages.length) return run.stages
  return Object.entries(run?.stageDurationsMs || {}).map(([stage, durationMs]) => ({
    stage, durationMs, state: stage === run?.failingStage ? "failed" : "succeeded"
  }))
}

async function executeAllowedAction(action) {
  if (action.confirmation && !confirm(action.confirmation)) return
  await runCommand(action.id, {
    wiki: action.wiki || selectedRun?.wiki || null,
    taskId: action.taskId || selectedRun?.taskId || null,
    acknowledgeBlockedRetry: Boolean(action.acknowledgeBlockedRetry)
  })
}

function globalRetryFor(run) {
  if (run?.retryable !== true) return null
  if (run.action === "rebuild-compatibility-cohort") return {
    label: "Retry compatibility repair",
    execute: () => requestCompatibilityRepair(true)
  }
  return null
}
```

```js
selectedRun ? display(html`<section class="admin-run-sheet" aria-label="Run details">
  <header class="admin-run-sheet-header">
    <div>
      <span class="admin-run-sheet-state ${operationTone(selectedRun.state)}">${operationLabel(selectedRun.state)}</span>
      <h3>${selectedRun.wiki ? wikipediaProjectLabel(selectedRun.wiki) : "Global operation"}</h3>
      <code>${selectedRun.runId || selectedRun.taskId}</code>
    </div>
    <button class="admin-btn small" onclick=${() => setSelectedRun(null)}>Close details</button>
  </header>
  <div class="admin-run-facts">
    <div><span>Snapshot</span><strong>${selectedRun.selectedSnapshot || selectedRun.snapshot || "—"}</strong></div>
    <div><span>Elapsed</span><strong>${selectedRun.durationSecs != null ? durationLabel(selectedRun.durationSecs * 1000) : "—"}</strong></div>
    <div><span>Memory peak</span><strong>${bytesLabel(selectedRun.memoryPeakBytes)}</strong><small>${selectedRun.memoryLimitBytes ? ` of ${bytesLabel(selectedRun.memoryLimitBytes)}` : ""}</small></div>
    <div><span>Disk free</span><strong>${bytesLabel(selectedRun.disk?.freeBytes)}</strong></div>
    <div><span>CPU time</span><strong>${selectedRun.cpu?.usageUsec ? durationLabel(selectedRun.cpu.usageUsec / 1000) : "—"}</strong><small>${selectedRun.cpu?.throttledUsec ? ` throttled ${durationLabel(selectedRun.cpu.throttledUsec / 1000)}` : ""}</small></div>
    <div><span>Heartbeat</span><strong>${relativeTime(selectedRun.heartbeatAt || selectedRun.updatedAt)}</strong></div>
  </div>
  ${selectedRun.cohortProgress?.total ? html`<div class="admin-cohort-progress">
    <strong>${selectedRun.cohortProgress.currentIndex || selectedRun.cohortProgress.completed || 0} of ${selectedRun.cohortProgress.total} projects</strong>
    <span>${selectedRun.cohortProgress.currentWiki ? `Currently ${wikipediaProjectLabel(selectedRun.cohortProgress.currentWiki)}` : "Cohort position unavailable"}</span>
    <small>${selectedRun.cohortProgress.completed ? `${selectedRun.cohortProgress.completed} completed and retained: ${selectedRun.cohortProgress.completedWikis.join(", ")}` : "No member has completed yet."}</small>
  </div>` : ""}
  ${Array.isArray(selectedRun.attempts) && selectedRun.attempts.length > 1 ? html`<div class="admin-run-attempts">
    <strong>${selectedRun.attempts.length} attempts belong to this one logical operation</strong>
    <span>${selectedRun.upstreamWaitCount || 0} upstream waits; validated work was retained between attempts.</span>
    <ol>${selectedRun.attempts.map((attempt) => html`<li>
      <span class="admin-run-sheet-state ${operationTone(attempt.state)}">${operationLabel(attempt.state)}</span>
      <time>${formatRefreshTimestamp(attempt.startedAt || attempt.updatedAt)}</time>
      ${attempt.errorSummary ? html`<small>${attempt.errorSummary}</small>` : ""}
    </li>`)}</ol>
  </div>` : ""}
  <div class="admin-run-timeline">
    ${runStages(selectedRun).length ? runStages(selectedRun).map((stage) => html`<div class="admin-run-stage ${stage.state || "unknown"}">
      <i aria-hidden="true"></i>
      <div><strong>${stage.stage?.replaceAll("_", " ") || "stage"}</strong><span>${stage.reused ? "Reused" : stage.skipped ? "Skipped" : operationLabel(stage.state)}</span></div>
      <time>${durationLabel(stage.durationMs)}</time>
      ${stage.error ? html`<p>${stage.error}</p>` : ""}
    </div>`) : html`<div class="admin-empty-state"><strong>No stage receipt was recorded.</strong><span>The operation log remains available below.</span></div>`}
  </div>
  ${selectedRun.errorSummary || selectedRun.error ? html`<div class="admin-run-diagnosis">
    <span>Diagnosis</span>
    <strong>${selectedRun.errorSummary || selectedRun.error}</strong>
    <p>${selectedRun.remediation || "Review the recorded evidence before retrying."}</p>
    <div class="admin-dossier-actions">
      ${globalRetryFor(selectedRun)
        ? html`<button class="admin-btn primary" ?disabled=${!apiStatus} onclick=${globalRetryFor(selectedRun).execute}>${globalRetryFor(selectedRun).label}</button>`
        : (selectedRunTruth?.allowedActions || []).length
        ? selectedRunTruth.allowedActions.map((action) => html`<button class="admin-btn ${action.id === "quarantine-retry" ? "danger" : ""}" ?disabled=${!apiStatus} onclick=${() => executeAllowedAction(action)}>${action.label}</button>`)
        : html`<span class="admin-action-blocked">No automated action is safe for this diagnosis.</span>`}
    </div>
  </div>` : ""}
  ${selectedRun.provenance ? html`<details class="admin-run-provenance"><summary>Build provenance</summary><pre>${JSON.stringify(selectedRun.provenance, null, 2)}</pre></details>` : ""}
  ${(selectedRun.log || []).length ? html`<details class="admin-run-provenance"><summary>Operation log</summary><pre>${(selectedRun.log || []).join("")}</pre></details>` : ""}
</section>`) : display(html`<span></span>`)
```

</div>

<!-- ── Scheduled refresh panel ─────────────────────────────── -->

<div id="admin-view-overview" class="chart-section" data-admin-view="overview">

## Publication health

<div class="note">Fail-closed freshness evaluation from the durable publisher run record, artifact scrub, lifecycle SLAs, memory, disk, and browser-size evidence.</div>

```js
// `last` is the live run record. Starting/running records carry a heartbeat
// and current stage; terminal records also carry exit status, stage timings,
// provenance, resources, publication aggregates, and site generation.
// (no run has ever written a status file yet — e.g. fresh deploy, or local
// dev where WIKI_ECON_OUTPUT_DIR isn't the Toolforge NFS mount).
// `scheduleCron` is the WIKI_ECON_REFRESH_SCHEDULE string (display-only —
// there's no way to confirm it against Toolforge's actual cron
// registration from here) — may be null if unset.
//
// This is a judgment call: how much slack should there be between the
// schedule and "no successful run" before it's worth flagging loudly
// instead of just showing the raw last-run timestamp? A weekly schedule
// that's 2 days late might be nothing; 3 missed weeks in a row is very
// different from 1 run that happened to fail once.
//
// Return {status: "healthy"|"stale"|"failed"|"unknown", message}.
function classifyRefreshHealth(last, scheduleCron) {
  if (!last) return {status: "unknown", message: "No refresh has reported in yet."}
  if (["starting", "running"].includes(last.state)) {
    const heartbeatAge = Date.now() - new Date(last.heartbeatAt || last.startedAt).getTime()
    if (!Number.isFinite(heartbeatAge) || heartbeatAge > 5 * 60 * 1000) {
      return {status: "stale", message: `Run heartbeat is stale${last.currentStage ? ` at ${last.currentStage}` : ""}.`}
    }
    return {status: "healthy", message: `Running${last.currentStage ? `: ${last.currentStage}` : ""}.`}
  }
  if (!operationSucceeded(last)) {
    return {status: "failed", message: `Last run failed${last.failingStage ? ` at ${last.failingStage}` : ""}.`}
  }
  return {status: "healthy", message: "Last run succeeded."}
}

const refreshHealthColors = {
  healthy: "#2e7d32",
  stale: "#f57f17",
  failed: "#c62828",
  unknown: "var(--theme-foreground-muted)"
}

function formatRefreshTimestamp(iso) {
  if (!iso) return "—"
  try { return new Date(iso).toLocaleString() } catch { return iso }
}

function formatRefreshDuration(secs) {
  if (secs == null) return "—"
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return m > 0 ? `${m}m ${s}s` : `${s}s`
}

function formatRefreshBytes(bytes) {
  if (bytes == null) return "—"
  const gib = bytes / (1024 ** 3)
  return `${gib.toFixed(gib >= 10 ? 1 : 2)} GiB`
}

function formatTransferRate(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return null
  return `${(bytesPerSecond / (1024 ** 2)).toFixed(1)} MiB/s`
}

function collapsePublicationHistory(runs) {
  const latestSuccessAt = runs
    .filter((run) => operationSucceeded(run))
    .map((run) => Date.parse(run.finishedAt || run.startedAt || 0))
    .filter(Number.isFinite)
    .sort((left, right) => right - left)[0] || 0
  const groups = new Map()
  for (const run of runs) {
    const failed = !operationSucceeded(run)
    const finishedAt = Date.parse(run.finishedAt || run.startedAt || 0)
    const resolved = failed && Number.isFinite(finishedAt) && finishedAt < latestSuccessAt
    const signature = JSON.stringify([
      failed ? "failed" : "succeeded",
      resolved,
      run.failingStage || null,
      run.errorSummary || run.error || null
    ])
    if (!groups.has(signature)) groups.set(signature, {...run, attemptCount: 0, resolved})
    groups.get(signature).attemptCount += 1
  }
  return [...groups.values()].sort((left, right) =>
    Date.parse(right.finishedAt || right.startedAt || 0) - Date.parse(left.finishedAt || left.startedAt || 0))
}
```

```js
const scheduledRefresh = job?.scheduledRefresh || {schedule: null, last: null, history: []}
const refreshHealth = classifyRefreshHealth(scheduledRefresh.last, scheduledRefresh.schedule)
const refreshHistoryByRun = new Map()
for (const run of [
  ...(scheduledRefresh.history || []),
  scheduledRefresh.lastSuccessful,
  scheduledRefresh.lastSuccessfulPublication
].filter(Boolean)) {
  if (run.runId) refreshHistoryByRun.set(run.runId, run)
}
const refreshHistoryNewestFirst = [...refreshHistoryByRun.values()].sort((left, right) =>
  Date.parse(right.finishedAt || right.startedAt || 0) - Date.parse(left.finishedAt || left.startedAt || 0))
const groupedRefreshHistory = collapsePublicationHistory(refreshHistoryNewestFirst)
const blockerAlerts = (operationalTruth.pipeline?.blockerGroups || []).map((blocker) => ({
  domain: "Pipeline",
  code: blocker.code,
  severity: blocker.retryable ? "warning" : "critical",
  message: `${blocker.affectedWikis.length} projects (${blocker.affectedWikis.join(", ")}) are paused by one cause: ${blocker.summary} Next step: ${blocker.remediation}`
}))
const operationalAlerts = [
  ...(operationalTruth.public?.alerts || []).map((alert) => ({...alert, domain: "Public data"})),
  ...blockerAlerts,
  ...pipelineIssueSummaries.map((summary) => ({
    domain: summary.code === "data_quality_findings" ? "Data quality" : "Pipeline",
    code: summary.code,
    severity: summary.severity,
    message: `${summary.title}. ${summary.detail}`
  })),
  ...(operationalTruth.infrastructure?.issues || []).map((alert) => ({...alert, domain: "Infrastructure"}))
].sort((left, right) => (left.severity === "critical" ? 0 : 1) - (right.severity === "critical" ? 0 : 1))
const scrubFailureDetails = Array.isArray(operationalTruth.public?.scrub?.failure_details)
  ? operationalTruth.public.scrub.failure_details.filter(Boolean).slice(0, 32)
  : []
const publicationOps = operationalTruth.public?.publication || {}
const publicationPreflight = publicationOps.preflight || null
const publicationBlockerSummaries = summarizePublicationBlockers(publicationPreflight?.blockers || [])
const hasCompatibilityBlocker = publicationBlockerSummaries.some((blocker) => blocker.code === "incompatible_metric_versions")
const unresolvedProfileAdmission = (operationalTruth.pipeline?.blockerGroups || [])
  .find((blocker) => blocker.code === "workload_profile_unqualified")
const retryReadyProfiles = (operationalTruth.pipeline?.blockerGroups || [])
  .find((blocker) => blocker.code === "workload_profile_retry_ready")
const preflightCanPublish = Boolean(publicationPreflight?.eligible && publicationPreflight?.current)
const compatibilityRepairActive = operatorOperations.some((operation) =>
  operation.action === "rebuild-compatibility-cohort"
  && ["queued", "waiting_upstream", "running", "cancelling"].includes(operation.state))
const compatibilityRepairAllowed = Boolean(apiStatus && hasCompatibilityBlocker && !unresolvedProfileAdmission && !compatibilityRepairActive)
const recoveryHeadline = operationalTruth.public?.status === "healthy"
  ? "Public data is safe while the next generation is repaired"
  : "Protect the public generation before continuing"
const displayedChangePlan = publicationPreflight?.current
  ? {changed: publicationPreflight.changed || [], reused: publicationPreflight.reused || [], source: "Current preflight"}
  : publicationOps.currentChangePlan
    ? {...publicationOps.currentChangePlan, source: "Last publication"}
    : null
```

```js
display(html`<div id="admin-publication-workbench" class="admin-refresh-panel">
  <div class="admin-control-strip">
    <div class="admin-control-chip">
      <span class="admin-control-label">Public data</span>
      <strong style=${"color:" + (operationalTruth.public?.status === "healthy" ? "#2e7d32" : "#c62828")}>${operationalTruth.public?.status || "unknown"}</strong>
    </div>
    <div class="admin-control-chip">
      <span class="admin-control-label">Update pipeline</span>
      <strong style=${"color:" + (operationalTruth.pipeline?.status === "healthy" ? "#2e7d32" : operationalTruth.pipeline?.status === "working" ? "#1565c0" : operationalTruth.pipeline?.status === "attention" ? "#b26a00" : "#c62828")}>${operationalTruth.pipeline?.status || "unknown"}</strong>
    </div>
    <div class="admin-control-chip">
      <span class="admin-control-label">Infrastructure</span>
      <strong style=${"color:" + (operationalTruth.infrastructure?.status === "available" ? "#2e7d32" : operationalTruth.infrastructure?.status === "constrained" ? "#b26a00" : "#c62828")}>${operationalTruth.infrastructure?.status || "unknown"}</strong>
      <small>${operationalTruth.infrastructure?.namespaceMemoryLimitBytes ? `${formatRefreshBytes(operationalTruth.infrastructure.activeJobRequestedBytes + operationalTruth.infrastructure.residentServiceMemoryBytes)} / ${formatRefreshBytes(operationalTruth.infrastructure.namespaceMemoryLimitBytes)} memory · ${((operationalTruth.infrastructure.activeJobRequestedMillicores + operationalTruth.infrastructure.residentServiceCpuMillicores) / 1000).toFixed(2)} / ${(operationalTruth.infrastructure.namespaceCpuLimitMillicores / 1000).toFixed(2)} CPU requested` : "No capacity evidence"}</small>
    </div>
    <div class="admin-control-chip">
      <span class="admin-control-label">Last publication</span>
      <strong>${formatRefreshTimestamp(freshness.summary?.lastPublicationAt)}</strong>
    </div>
    <div class="admin-control-chip">
      <span class="admin-control-label">Artifact scrub</span>
      <strong>${operationalTruth.public?.scrub?.state === "missing" ? "Not run" : operationalTruth.public?.scrub?.state || "Unknown"}</strong>
    </div>
    <div class="admin-control-chip">
      <span class="admin-control-label">Peak memory</span>
      <strong>${formatRefreshBytes(scheduledRefresh.last?.memoryPeakBytes)} / ${formatRefreshBytes(scheduledRefresh.last?.memoryLimitBytes)}</strong>
    </div>
  </div>
  ${scrubFailureDetails.length ? html`<section class="admin-scrub-failure" role="alert">
    <header><strong>Artifact scrub failed — publication is blocked</strong><span>${scrubFailureDetails.length} artifact-level finding${scrubFailureDetails.length === 1 ? "" : "s"} require repair.</span></header>
    <ol>${scrubFailureDetails.map((detail) => html`<li><code>${detail}</code></li>`)}</ol>
    <p>Rebuild the named candidate artifact, run <strong>Scrub published artifacts</strong>, then rerun publication preflight. The current public generation remains unchanged.</p>
  </section>` : ""}
  <section class=${`admin-recovery-plan ${operationalTruth.public?.status === "healthy" ? "safe" : "unsafe"}`}>
    <header>
      <div><strong>${recoveryHeadline}</strong><span>${operationalTruth.public?.status === "healthy" ? "Repairs change candidates only. The live site stays on the last validated publication." : "Stop candidate work until public publication evidence is healthy."}</span></div>
      <span class="admin-recovery-state">${compatibilityRepairActive ? "Repair running" : preflightCanPublish ? "Ready to publish" : hasCompatibilityBlocker ? "Repair required" : "Verification required"}</span>
    </header>
    <ol>
      <li class=${operationalTruth.public?.status === "healthy" ? "done" : "blocked"}>
        <i aria-hidden="true"></i><div><strong>Keep the current publication online</strong><span>${operationalTruth.public?.status === "healthy" ? "Healthy. Candidate failures cannot replace it." : "Public evidence needs attention before recovery can continue."}</span></div>
      </li>
      <li class=${unresolvedProfileAdmission ? "blocked" : "done"}>
        <i aria-hidden="true"></i><div><strong>Admit the required workload profile</strong><span>${unresolvedProfileAdmission ? `${unresolvedProfileAdmission.affectedWikis.length} projects still require production qualification.` : retryReadyProfiles ? `Qualification is deployed for ${retryReadyProfiles.affectedWikis.length} recorded failures; they are safe to rebuild.` : "The selected profiles and bucket layouts are covered by production policy."}</span></div>
      </li>
      <li class=${hasCompatibilityBlocker ? compatibilityRepairActive ? "running" : unresolvedProfileAdmission ? "waiting" : "current" : "done"}>
        <i aria-hidden="true"></i><div><strong>Rebuild incompatible candidates with one binary</strong><span>${hasCompatibilityBlocker ? "The cohort includes every snapshot laggard and every wiki named by schema or algorithm incompatibility." : "Candidate metric identities agree."}</span></div>
        ${hasCompatibilityBlocker ? html`<button class="admin-btn primary" ?disabled=${!compatibilityRepairAllowed} title=${unresolvedProfileAdmission ? "Complete workload-profile qualification first." : compatibilityRepairActive ? "Compatibility repair is already running." : actionTooltipWithApi("rebuild-compatibility-cohort", apiStatus)} onclick=${() => requestCompatibilityRepair(false)}>${compatibilityRepairActive ? "Repair running" : "Repair candidate compatibility"}</button>` : ""}
      </li>
      <li class=${preflightCanPublish ? "done" : hasCompatibilityBlocker ? "waiting" : "current"}>
        <i aria-hidden="true"></i><div><strong>Verify the complete candidate set</strong><span>${preflightCanPublish ? `Current ${publicationPreflight.reportSource || "admin"} preflight passed.` : hasCompatibilityBlocker ? "Available after compatibility repair finishes." : "Run a fresh preflight against the current ready-index identities."}</span></div>
        ${!preflightCanPublish && !hasCompatibilityBlocker ? html`<button class="admin-btn primary" ?disabled=${!apiStatus} onclick=${() => runCommand("publication-preflight")}>Verify candidates</button>` : ""}
      </li>
      <li class=${preflightCanPublish ? "current" : "waiting"}>
        <i aria-hidden="true"></i><div><strong>Publish atomically</strong><span>${preflightCanPublish ? "All gates passed. Publication will switch the live generation atomically." : "Locked until a current preflight passes."}</span></div>
        ${preflightCanPublish ? html`<button class="admin-btn primary" ?disabled=${!apiStatus} onclick=${() => { if (confirm("Publish every validated ready candidate and atomically switch the live site?")) runCommand("publish") }}>Publish verified candidates</button>` : ""}
      </li>
    </ol>
  </section>
  ${operationalAlerts.length ? html`<details class="admin-incident-evidence"><summary>Operational evidence (${operationalAlerts.length} current findings)</summary><div class="admin-health-alerts">
    ${operationalAlerts.map((alert) => html`<div class=${alert.severity || "warning"}><strong>${alert.domain} · ${alert.code.replaceAll("_", " ")}</strong><span>${alert.message}</span></div>`)}
  </div></details>` : html`<div class="admin-health-clear">Published data, update pipeline, and configured infrastructure checks pass.</div>`}
  <div class="admin-publication-actions">
    <button class="admin-btn" ?disabled=${!apiStatus} title=${actionTooltipWithApi("publication-preflight", apiStatus)} onclick=${() => runCommand("publication-preflight")}>Run publication preflight</button>
    <button class="admin-btn primary" ?disabled=${!apiStatus || !preflightCanPublish} title=${preflightCanPublish ? actionTooltipWithApi("publish", apiStatus) : "Run a current, passing publication preflight first."} onclick=${() => {
      if (confirm("Publish every validated ready candidate and atomically switch the live site?")) runCommand("publish")
    }}>Publish ready candidates</button>
    <button class="admin-btn" ?disabled=${!apiStatus} title=${actionTooltipWithApi("site", apiStatus)} onclick=${() => {
      if (confirm("Rebuild and validate only the website against the current publication?")) runCommand("site")
    }}>Rebuild site only</button>
    <details class="admin-inline-advanced"><summary>Recovery and verification</summary><div class="admin-recovery-actions">
      <button class="admin-btn" ?disabled=${!apiStatus} title=${actionTooltipWithApi("publication-recovery-audit", apiStatus)} onclick=${() => runCommand("publication-recovery-audit")}>Audit publication recovery</button>
      <button class="admin-btn" ?disabled=${!apiStatus} title=${actionTooltipWithApi("fleet-recover", apiStatus)} onclick=${() => { if (confirm("Authenticate stale fleet leases and requeue recoverable work?")) runCommand("fleet-recover") }}>Recover stale fleet leases</button>
      <button class="admin-btn" ?disabled=${!apiStatus} title=${actionTooltipWithApi("artifact-scrub", apiStatus)} onclick=${() => { if (confirm("Sequentially rehash and semantically verify every published artifact?")) runCommand("artifact-scrub") }}>Scrub published artifacts</button>
      <button class="admin-btn" ?disabled=${!apiStatus} title=${actionTooltipWithApi("merge", apiStatus)} onclick=${() => runCommand("merge")}>Regenerate merged artifacts only</button>
    </div></details>
  </div>
  <section class="admin-preflight ${publicationPreflight?.eligible ? "eligible" : publicationPreflight ? "blocked" : "missing"}">
    <header><div><span>Publication preflight</span><strong>${publicationPreflight ? publicationPreflight.current ? publicationPreflight.eligible ? "Ready to publish" : "Blocked" : "Out of date" : "Not run"}</strong></div>${publicationPreflight ? html`<time>${relativeTime(new Date(publicationPreflight.generated_at_unix * 1000).toISOString())}</time>` : ""}</header>
    ${publicationBlockerSummaries.length ? html`<div class="admin-preflight-blockers">${publicationBlockerSummaries.map((blocker) => html`<article>
      <strong>${blocker.title}</strong><span>${blocker.detail}</span>
      ${blocker.metrics.length ? html`<small>${blocker.metrics.join(", ")}</small>` : ""}
    </article>`)}</div>${hasCompatibilityBlocker ? html`<p>The recovery plan above owns this repair so prerequisites and progress stay visible.</p>` : ""}` : publicationPreflight?.eligible ? html`<p>Ready candidates, recovery state, scrub state, and current publication evidence passed.</p>` : html`<p>Run preflight to authenticate the candidate set and unlock publication.</p>`}
    ${displayedChangePlan ? html`<details open><summary>${displayedChangePlan.source} change plan · ${displayedChangePlan.changed?.length || 0} changed · ${displayedChangePlan.reused?.length || 0} reused</summary>
      <div class="admin-change-plan">
        <div><strong>Will rebuild</strong>${displayedChangePlan.changed?.length ? html`<ul>${displayedChangePlan.changed.map((item) => html`<li><code>${item.wiki}</code><span>${item.family}</span></li>`)}</ul>` : html`<p>No metric family changes.</p>`}</div>
        <div><strong>Will reuse</strong>${displayedChangePlan.reused?.length ? html`<ul>${displayedChangePlan.reused.map((item) => html`<li><code>${item.wiki}</code><span>${item.family}</span></li>`)}</ul>` : html`<p>No reusable families reported.</p>`}</div>
      </div>
    </details>` : ""}
  </section>
  ${groupedRefreshHistory.length ? html`<details class="admin-history-details"><summary>Publication history (${refreshHistoryNewestFirst.length} runs, ${groupedRefreshHistory.length} grouped outcomes)</summary><table class="admin-refresh-history">
    <thead><tr><th>Started</th><th>Finished</th><th>Result</th><th>Attempts</th><th>Duration</th><th>Peak memory</th><th>Wikis</th></tr></thead>
    <tbody>
      ${groupedRefreshHistory.map(run => html`<tr>
        <td>${formatRefreshTimestamp(run.startedAt)}</td>
        <td>${formatRefreshTimestamp(run.finishedAt)}</td>
        <td style=${"color:" + (operationSucceeded(run) || run.resolved ? "#2e7d32" : "#c62828")}>${operationSucceeded(run) ? "Success" : run.resolved ? "Resolved by later success" : `Failed (${run.exitCode})`}</td>
        <td>${run.attemptCount}</td>
        <td>${formatRefreshDuration(run.durationSecs)}</td>
        <td>${formatRefreshBytes(run.memoryPeakBytes)} / ${formatRefreshBytes(run.memoryLimitBytes)}</td>
        <td>${(run.wikis || []).join(", ") || "—"}</td>
      </tr>`)}
    </tbody>
  </table></details>` : html`<p class="filter-desc">No publisher runs recorded yet.</p>`}
</div>`)
```

</div>

<!-- ── Data quality ledger ───────────────────────────────── -->

<div id="admin-view-quality" class="chart-section" data-admin-view="quality">

## Data quality

<div class="note">Candidate receipts are compared with the currently published receipts without reopening large Parquet files. Warnings account for the number of elapsed snapshot months; algorithm changes are shown but are not treated as comparable trends.</div>

```js
function qualityPercent(value) {
  return Number.isFinite(Number(value)) ? `${Number(value) >= 0 ? "+" : ""}${(Number(value) * 100).toFixed(1)}%` : "—"
}

function qualityHash(value) {
  return typeof value === "string" && value.length >= 12 ? `${value.slice(0, 12)}…` : "—"
}

function qualityAge(seconds) {
  if (!Number.isFinite(Number(seconds))) return "Not scrubbed"
  const days = Number(seconds) / 86400
  return days < 1 ? `${Math.max(0, Math.floor(Number(seconds) / 3600))}h ago` : `${Math.floor(days)}d ago`
}

function qualityTotals(evidence) {
  const totals = Object.entries(evidence?.totals || {})
  return totals.length ? totals.map(([name, value]) => `${name.replaceAll("_", " ")} ${formatCount(value)}`).join(" · ") : "No conservation total"
}

function qualityEvidence(scope, evidence) {
  if (!evidence) return html`<div class="admin-quality-empty">No ${scope} artifact</div>`
  if (!evidence.valid) return html`<div class="admin-quality-invalid">Receipt invalid</div>`
  return html`<div class="admin-quality-evidence">
    <div><strong>${formatCount(evidence.rows)}</strong><span>rows · ${bytesLabel(evidence.bytes)}</span></div>
    <span>${evidence.minimumDate || "—"} → ${evidence.maximumDate || "—"}</span>
    <span>${qualityTotals(evidence)}</span>
    <span class=${evidence.schemaMatches ? "pass" : "fail"}>Schema ${evidence.schema?.length || 0} fields · ${evidence.schemaMatches ? "matches" : "mismatch"}</span>
    <span class=${evidence.algorithmMatches ? "pass" : "fail"} title=${evidence.algorithmVersion || ""}>Algorithm ${evidence.algorithmMatches ? "current" : "mismatch"}</span>
    <code title=${evidence.artifactSha256 || ""}>data ${qualityHash(evidence.artifactSha256)}</code>
    <code title=${evidence.receiptSha256 || ""}>receipt ${qualityHash(evidence.receiptSha256)}</code>
    ${scope === "published" ? html`<span class=${evidence.scrubAgeSeconds == null ? "muted" : "pass"}>${qualityAge(evidence.scrubAgeSeconds)}</span>` : ""}
  </div>`
}

const qualityEntries = Object.values(operationalWikiTruth)
  .filter((wiki) => wiki?.quality?.metrics?.length)
  .sort((left, right) => {
    const severity = (entry) => entry.quality.anomalies.some((item) => item.severity === "critical") ? 0
      : entry.quality.anomalies.length ? 1 : 2
    return severity(left) - severity(right) || left.wiki.localeCompare(right.wiki)
  })
const qualityMetricCount = qualityEntries.reduce((sum, wiki) => sum + wiki.quality.metrics.length, 0)
const qualityAnomalies = qualityEntries.flatMap((wiki) => wiki.quality.anomalies.map((anomaly) => ({...anomaly, wiki: wiki.wiki})))
```

```js
display(qualityEntries.length ? html`<div class="admin-quality-ledger">
  <div class="admin-quality-summary">
    <div><strong>${qualityEntries.length}</strong><span>wikis evidenced</span></div>
    <div><strong>${qualityMetricCount}</strong><span>metric contracts</span></div>
    <div class=${qualityAnomalies.length ? "warning" : "healthy"}><strong>${qualityAnomalies.length}</strong><span>anomalies</span></div>
    <div><strong>${qualityEntries.filter((wiki) => wiki.quality.scrub?.stale).length}</strong><span>stale scrubs</span></div>
  </div>
  ${qualityEntries.map((wiki) => {
    const quality = wiki.quality
    const critical = quality.anomalies.filter((item) => item.severity === "critical").length
    const warning = quality.anomalies.length - critical
    return html`<details class="admin-quality-wiki" ?open=${critical > 0 || selectedWiki === wiki.wiki}>
      <summary onclick=${() => setSelectedWiki(wiki.wiki)}>
        <span class="admin-quality-wiki-name"><strong>${wiki.wiki}</strong><small>${quality.publishedSnapshot || "—"} published → ${quality.candidateSnapshot || "—"} candidate</small></span>
        <span class="admin-quality-counts">
          ${critical ? html`<b class="critical">${critical} critical</b>` : ""}
          ${warning ? html`<b class="warning">${warning} warning</b>` : ""}
          ${!quality.anomalies.length ? html`<b class="healthy">Checks pass</b>` : ""}
          <small>scrub ${qualityAge(quality.scrub?.ageSeconds)}</small>
        </span>
      </summary>
      ${quality.anomalies.length ? html`<div class="admin-quality-alerts">${quality.anomalies.map((anomaly) => html`<div class=${anomaly.severity}><strong>${anomaly.metric || anomaly.signal?.replaceAll("_", " ") || "Quality"}</strong><span>${anomaly.message}</span></div>`)}</div>` : ""}
      <div class="admin-quality-signal-strip">
        ${quality.signals.map((signal) => html`<div class=${signal.anomaly?.severity || "neutral"}>
          <span>${signal.label}</span>
          <strong>${formatCount(signal.published)} → ${formatCount(signal.candidate)}</strong>
          <small>${signal.anomaly ? qualityPercent(signal.anomaly.fraction) : signal.published == null || signal.candidate == null ? "Not yet recorded" : "Within policy"}</small>
        </div>`)}
      </div>
      <div class="admin-quality-table-wrap"><table class="admin-quality-table">
        <thead><tr><th>Metric contract</th><th>Published evidence</th><th>Candidate evidence</th><th>Change</th></tr></thead>
        <tbody>${quality.metrics.map((metric) => html`<tr class=${metric.status}>
          <th><strong>${metric.id}</strong><span>${metric.family}</span><small title=${metric.expectedAlgorithmVersion}>${metric.expectedSchema.length} expected fields</small></th>
          <td data-label="Published">${qualityEvidence("published", metric.published)}</td>
          <td data-label="Candidate">${qualityEvidence("candidate", metric.candidate)}</td>
          <td data-label="Change"><div class="admin-quality-change">
            <strong>${metric.comparison?.rows?.delta == null ? "Not comparable" : `${metric.comparison.rows.delta >= 0 ? "+" : ""}${formatCount(metric.comparison.rows.delta)} rows`}</strong>
            <span>${metric.comparison?.changed == null ? "Evidence incomplete" : metric.comparison.changed ? "Content changed" : "Identical bytes"}</span>
            ${metric.comparison?.algorithmComparable === false ? html`<small>Algorithm changed; trend alarms suppressed</small>` : ""}
          </div></td>
        </tr>`)}</tbody>
      </table></div>
    </details>`
  })}
</div>` : html`<div class="admin-empty-state"><strong>No authenticated metric receipts are available.</strong><span>Quality evidence appears after the admin API reads a ready candidate or publication gate.</span></div>`)
```

</div>

<!-- ── Pipeline status matrix ─────────────────────────────── -->

<div id="admin-view-wikis" class="chart-section" data-admin-view="wikis">

## Projects and updates

<div class="note">Open a project to see its current state, the evidence behind it, and the one recommended action. Shared infrastructure constraints are grouped instead of presented as unrelated project failures.</div>

```js
html`<div class="admin-projects-toolbar"><div><strong>Need to add a language?</strong><span>Use the guided launcher for a complete, resumable preparation or qualification.</span></div><button class="admin-btn primary" onclick=${() => showAdminArea("wikis", "admin-start-work", ".admin-wiki-combobox")}>Add a language</button></div>`
```

```js
const statusColors = {
  complete: "#2e7d32",
  qualified: "#2e7d32",
  needs_fetch: "#c62828",
  needs_patrol_fetch: "#6a1b9a",
  needs_ingest: "#e65100",
  needs_compute: "#f57f17",
  needs_patrol_compute: "#8e24aa",
  needs_merge: "#1565c0",
  running: "#1565c0",
  queued: "#5c6bc0",
  waiting_upstream: "#7e6ab0",
  planned: "#607d8b",
  stalled: "#c62828",
  quarantined: "#c62828",
  interrupted: "#c62828",
  failed: "#c62828",
  cancelled: "#795548"
}
const statusLabels = {
  complete: "Published",
  qualified: "Qualification ready",
  needs_fetch: "Not prepared",
  needs_patrol_fetch: "Patrol source needed",
  needs_ingest: "Data conversion needed",
  needs_compute: "Metrics needed",
  needs_patrol_compute: "Patrol metrics needed",
  needs_merge: "Ready to publish",
  running: "Working",
  queued: "Waiting for worker",
  waiting_upstream: "Waiting for Wikimedia",
  planned: "Not managed",
  stalled: "Worker stopped reporting",
  quarantined: "Paused after retries",
  interrupted: "Interrupted",
  failed: "Needs attention",
  cancelled: "Cancelled"
}

const pipelineSteps = [
  {key: "source", label: "Data secured"},
  {key: "metrics", label: "Metrics built"},
  {key: "validation", label: "Checks passed"},
  {key: "publication", label: "Published"},
]

const technicalStageOrder = {
  snapshot_resolve: 0,
  patrol_preflight: 0,
  fetch: 0,
  source_window: 0,
  ingest: 0,
  patrol_fetch: 0,
  compute: 1,
  patrol_compute: 1,
  candidate_validate: 2,
  candidate_ready: 2,
  merge: 3,
  publication_prepare: 3,
  publication_verify: 3,
  site: 3,
  publication_commit: 3,
}

function metricCompletenessForMilestone(name, lifecycle) {
  const truth = operationalWikiTruth[name]
  if (!truth) return null
  const candidateIsNewer = truth.snapshots?.candidate && (!truth.snapshots?.published || truth.snapshots.candidate > truth.snapshots.published)
  return lifecycle?.publication === "hidden" || candidateIsNewer ? truth.metrics?.candidate : truth.metrics?.published
}

function milestoneState(name, wiki, milestoneKey, lifecycle, direct, state) {
  const truth = operationalWikiTruth[name]
  const publishedComplete = truth?.metrics?.published?.complete === true
  const candidateIsNewer = truth?.snapshots?.candidate && (!truth.snapshots?.published || truth.snapshots.candidate > truth.snapshots.published)
  const hasLivePublication = lifecycle?.publication === "published" && publishedComplete
  const hiddenQualification = lifecycle?.publication === "hidden" && lifecycle?.refresh === "qualification"
  const qualificationReady = hiddenQualification && truth?.qualification?.structurallyValid
  if (qualificationReady && milestoneKey !== "publication") return "done"
  if (milestoneKey === "publication" && hasLivePublication && !candidateIsNewer) return "done"
  if (hasLivePublication && state === "complete" && !candidateIsNewer) return "done"
  if (milestoneKey === "publication" && hiddenQualification) return "not-applicable"

  const stage = direct?.progress?.stage || direct?.stage || null
  const activeIndex = technicalStageOrder[stage]
  const milestoneIndex = pipelineSteps.findIndex((step) => step.key === milestoneKey)
  const failed = ["failed", "interrupted", "quarantined", "stalled"].includes(state)
  if (Number.isInteger(activeIndex)) {
    if (milestoneIndex < activeIndex) return "done"
    if (milestoneIndex === activeIndex) return failed ? "issue" : ["running", "cancelling"].includes(state) ? "active" : "issue"
  }

  if (milestoneKey === "source") {
    if ((direct?.progress?.completedSources || 0) >= (direct?.progress?.totalSources || Number.MAX_SAFE_INTEGER)) return "done"
    if (wiki.snapshot?.ready || wiki.ingest?.ready || wiki.raw?.files > 0) return "done"
  }
  if (milestoneKey === "metrics" && metricCompletenessForMilestone(name, lifecycle)?.complete) return "done"
  if (milestoneKey === "validation" && ((truth?.ready?.snapshot === truth?.snapshots?.candidate
      && metricCompletenessForMilestone(name, lifecycle)?.complete) || qualificationReady)) return "done"
  return "future"
}

function milestoneCaption(name, wiki, milestoneKey, lifecycle, direct, state) {
  const truth = operationalWikiTruth[name]
  const selectedSnapshot = direct?.selectedSnapshot || truth?.snapshots?.candidate || wiki.snapshot?.version || null
  const milestoneStateValue = milestoneState(name, wiki, milestoneKey, lifecycle, direct, state)
  if (milestoneStateValue === "active") return direct?.progress?.detail || direct?.stageLabel || "In progress"
  if (milestoneStateValue === "issue") return `Stopped at ${direct?.stageLabel || "this step"}`
  if (milestoneStateValue === "not-applicable") return "Hidden qualification"
  if (truth?.qualification?.structurallyValid && lifecycle?.publication === "hidden") {
    if (milestoneKey === "source") return `Snapshot ${truth.qualification.snapshot}`
    if (milestoneKey === "metrics") return `${truth.qualification.artifactCount || 0} artifacts`
    if (milestoneKey === "validation") return "Qualification accepted"
  }
  if (milestoneKey === "source") {
    if (wiki.snapshot?.mode === "retained-publication" && wiki.status === "complete") return "Validated; inputs retired"
    return selectedSnapshot ? `Snapshot ${selectedSnapshot}` : milestoneStateValue === "done" ? "Ready" : "Not started"
  }
  if (milestoneKey === "metrics") {
    const completeness = metricCompletenessForMilestone(name, lifecycle)
    return completeness ? `${completeness.present.length}/${completeness.expected.length} required` : "No receipt evidence"
  }
  if (milestoneKey === "validation") return milestoneStateValue === "done" ? "Candidate accepted" : "Not run"
  if (milestoneKey === "publication") return milestoneStateValue === "done"
    ? `Live · ${truth?.snapshots?.published || selectedSnapshot || "unknown"}`
    : truth?.snapshots?.published ? `Current live · ${truth.snapshots.published}` : "Not public"
  return ""
}

function stateExplanation(name, wiki, state, lifecycle, direct, fleetWork) {
  if (!lifecycle) return `${name} is supported by the Rust source resolver, but has no lifecycle policy. Processing is intentionally blocked until an operator registers it.`
  if (state === "queued") {
    const position = direct?.queuePosition ? `Queue position ${direct.queuePosition}. ` : ""
    const pickup = direct?.waitingForActiveOperation
      ? "It will start after the active operator operation finishes."
      : direct?.waitingForEarlierRequest
        ? "It will start after the earlier queued operator requests finish."
        : direct?.earliestDispatchAt
          ? `Earliest scheduled pickup is ${formatRefreshTimestamp(direct.earliestDispatchAt)} (${relativeTime(direct.earliestDispatchAt)}).`
          : "It is waiting for the scheduled operator worker."
    return `${position}${pickup} The request is durable, so it is safe to close this page.`
  }
  if (state === "waiting_upstream") {
    const cause = direct?.errorSummary || fleetWork?.error || "Wikimedia has not finished the logging dump required by this snapshot."
    const retry = direct?.earliestDispatchAt
      ? ` The admin will check again ${relativeTime(direct.earliestDispatchAt)} (${formatRefreshTimestamp(direct.earliestDispatchAt)}).`
      : " The worker will check again automatically."
    return `${cause}${retry}`
  }
  if (state === "running") return `${direct?.stageLabel || "Pipeline work"} is in progress${direct?.progress?.detail ? `: ${direct.progress.detail}` : ""}. The worker heartbeat is current.`
  if (state === "stalled") return `The worker lease exists but its heartbeat is overdue. Recover the fleet lease before submitting duplicate work.`
  if (state === "quarantined") {
    const diagnosis = direct?.errorSummary || fleetWork?.error || "The last preparation attempt failed."
    const remediation = direct?.remediation || "Review the final failure evidence and correct its cause before retrying the quarantined task."
    return `Automatic retries were exhausted. ${diagnosis} ${remediation}`
  }
  if (["failed", "interrupted"].includes(state)) return direct?.errorSummary || `The last operation did not finish. Completed source transactions remain reusable; retrying resumes from validated receipts rather than starting blindly from zero.`
  if (state === "needs_fetch") return `No validated history source or selected snapshot is available yet. Fetch is the first unblocked stage.`
  if (state === "needs_patrol_fetch") return `Core history is present, but the independent patrol source generation is incomplete.`
  if (state === "needs_ingest") return `History sources exist but have not all been converted into validated metric-input fragments.`
  if (state === "needs_compute") return `The warehouse generation is ready, but one or more core metric families are missing or invalid.`
  if (state === "needs_patrol_compute") return `Patrol sources are ready, but the derived patrol metric has not been validated.`
  if (state === "needs_merge") return `Per-wiki metrics are ready. They have not yet been incorporated into the public publication generation.`
  if (state === "qualified") return `${name} completed publication-invisible qualification for ${operationalWikiTruth[name]?.qualification?.snapshot || "the selected snapshot"}. Its source, metrics, enrichment, and validation receipts are complete. It will remain hidden until an operator explicitly promotes this exact qualification.`
  if (state === "complete") {
    if (lifecycle.publication === "published") return `${name} is live with a complete published artifact set. Redownloadable build inputs may be intentionally retired after validation to save storage.`
    if (lifecycle.refresh === "paused") return `${name} is a retained imported dataset. It remains public, but automatic refresh is paused.`
    return `${name} has a complete artifact set.`
  }
  if (fleetWork) return `Fleet state ${fleetWork.state} was inferred from the durable work item and lease evidence.`
  return `The state was inferred from lifecycle policy, snapshot receipts, source markers, metric artifacts, and publication files.`
}

function evidenceItems(name, wiki, lifecycle, direct, fleetWork, plan) {
  const truth = operationalWikiTruth[name]
  const metricTruth = metricCompletenessForMilestone(name, lifecycle)
  const sourceProgress = direct?.progress
  const sourceEvidence = sourceProgress?.totalSources
    ? `${sourceProgress.completedSources || 0}/${sourceProgress.totalSources} source files · ${formatRefreshBytes(sourceProgress.downloadedBytes)}`
    : wiki.snapshot?.ready
      ? `${wiki.ingest?.rows || 0} validated rows`
      : wiki.retention?.valid && wiki.retention?.history_input === "purge_after_ready" && wiki.status === "complete"
        ? "validated, then retired by policy"
        : `${wiki.raw?.files || 0} raw files · ${wiki.parquet?.done || 0}/${wiki.parquet?.total || 0} ingested`
  const qualification = truth?.qualification || null
  return [
    ["Lifecycle", lifecycle ? `${lifecycle.publication} / ${lifecycle.refresh}` : "not registered"],
    ["Latest available", truth?.snapshots?.latestAvailable || plan?.snapshot || "not discovered"],
    ["Candidate / qualification", qualification ? `${qualification.snapshot} · ${qualification.runId}` : truth?.snapshots?.candidate || "none"],
    ["Published", truth?.snapshots?.published ? `${truth.snapshots.published} · cutoff ${truth.snapshots.cutoff || "unknown"}` : "not published"],
    ["Source data", sourceEvidence],
    ["Metrics", qualification
      ? `${qualification.artifactCount} checksum-backed artifacts · ${formatRefreshBytes(qualification.artifactBytes)}`
      : metricTruth ? `${metricTruth.present.length}/${metricTruth.expected.length} required${metricTruth.missing.length ? ` · missing ${metricTruth.missing.join(", ")}` : ""}` : "no receipt evidence"],
    ["Last activity", direct ? `${operationLabel(operationState(direct))} · ${relativeTime(operationTimestamp(direct))}` : "no operator run recorded"],
    ["Worker", fleetWork ? `${fleetWork.workerId || fleetWork.resourceClass || "unclaimed"} · ${fleetWork.heartbeatAt ? `heartbeat ${relativeTime(fleetWork.heartbeatAt)}` : "no heartbeat"}` : "no fleet lease"]
  ]
}

function lifecycleControls(name, lifecycle, direct) {
  if (!lifecycle) return ""
  const truth = operationalWikiTruth[name] || {}
  const operationActive = ["queued", "waiting_upstream", "running", "cancelling"].includes(direct?.state) || direct?.running
  const controlsDisabled = !apiStatus || operationActive || !lifecycleRevision
  const resourceSelect = html`<select class="admin-lifecycle-select" aria-label=${`${name} resource class`}>
    ${[
      ["Small", "small"],
      ["Medium / large", "medium_large"],
      ["Isolated qualification", "isolated"]
    ].map(([label, value]) => html`<option value=${value} selected=${(lifecycle.fleet_resource_class || "medium_large") === value}>${label}</option>`)}
  </select>`
  const slaInput = html`<input class="admin-lifecycle-number" type="number" min="1" max="365" step="1" value=${lifecycle.freshness_sla_days || 10} aria-label=${`${name} freshness SLA in days`}>`
  const isQualification = lifecycle.publication === "hidden" && lifecycle.refresh === "qualification"
  const qualification = isQualification
    ? (qualifications[name] || []).find((entry) => entry.structurallyValid)
    : null
  const refreshSelect = isQualification ? html`<select class="admin-lifecycle-select" aria-label=${`${name} schedule after promotion`}>
    <option value="manual" selected>Manual updates</option>
    <option value="scheduled">Scheduled updates</option>
  </select>` : null
  const minimumRowFloorInputs = new Map()
  const minimumRowFloorFields = Object.entries(lifecycleDatasetContracts).map(([dataset, contract]) => {
    const label = dataset === "page_weekly_edits" ? "page-week edits" : dataset.replaceAll("_", " ")
    const input = html`<input class="admin-lifecycle-number" type="number" min="1" max="9007199254740991" step="1" value=${contract.minimum_rows_by_wiki?.[name] ?? ""} placeholder="Use default" aria-label=${`${name} minimum ${label} rows`}>`
    minimumRowFloorInputs.set(dataset, input)
    return html`<label class="admin-lifecycle-floor"><span>Minimum ${label} rows<small>blank uses ${formatCount(contract.minimum_rows_per_wiki || 0)} default</small></span>${input}</label>`
  })
  const minimumRowFloorPanel = html`<details class="admin-lifecycle-row-floors">
    <summary>Per-wiki minimum row floors</summary>
    <div>${minimumRowFloorFields}</div>
    ${qualification ? html`<div class="admin-lifecycle-actions">
      <button class="admin-btn primary" title=${actionTooltipWithApi("promote-qualification", apiStatus)} ?disabled=${controlsDisabled} onclick=${() => promoteQualification(name, qualification, {
          refresh: refreshSelect.value,
          resourceClass: resourceSelect.value,
          freshnessSlaDays: Number(slaInput.value),
          minimumRowsByDataset: minimumRowsByDataset()
        })}>Approve exact qualification</button>
    </div>` : ""}
  </details>`
  const minimumRowsByDataset = () => {
    const updates = {}
    for (const [dataset, input] of minimumRowFloorInputs) {
      const contract = lifecycleDatasetContracts[dataset] || {}
      const current = contract.minimum_rows_by_wiki?.[name] ?? null
      const raw = input.value.trim()
      if (raw === "") {
        if (current != null) updates[dataset] = null
        continue
      }
      const next = Number(raw)
      if (next !== current) updates[dataset] = next
    }
    return updates
  }
  const saveLifecyclePolicy = (includeMinimumRows = true) => {
    const policyInputs = [slaInput, ...(includeMinimumRows ? minimumRowFloorInputs.values() : [])]
    if (!policyInputs.every((input) => input.checkValidity())) {
      for (const input of policyInputs) {
        if (!input.checkValidity()) { input.reportValidity(); return }
      }
    }
    const rowFloorUpdates = includeMinimumRows ? minimumRowsByDataset() : {}
    return runCommand("update-lifecycle", {
      wiki: name,
      operation: "configure",
      resourceClass: resourceSelect.value,
      freshnessSlaDays: Number(slaInput.value),
      ...(Object.keys(rowFloorUpdates).length ? {minimumRowsByDataset: rowFloorUpdates} : {}),
      lifecycleRevision
    })
  }

  if (isQualification) {
    return html`<section id=${`admin-lifecycle-${name}`} class="admin-lifecycle-console qualification">
      <header><div><span>Lifecycle decision</span><strong>Qualification remains invisible</strong></div><code>${lifecycleRevision?.slice(0, 12) || "no revision"}</code></header>
      ${qualification ? html`
        <div class="admin-lifecycle-evidence">
          <div><span>Qualified snapshot</span><strong>${qualification.snapshot}</strong></div>
          <div><span>Candidate identity</span><code>${qualification.runId}</code></div>
          <div><span>Evidence location</span><strong>${qualification.source === "isolated" ? "Isolated Toolforge run" : "Production output"}</strong></div>
          <div><span>Artifacts</span><strong>${qualification.artifactCount}</strong></div>
          <div><span>Cutoff</span><strong>${qualification.cutoffDate || "not reported"}</strong></div>
        </div>
        <div class="admin-lifecycle-policy">${refreshSelect}${resourceSelect}${slaInput}</div>
        ${minimumRowFloorPanel}
        <div class="admin-lifecycle-actions">
          <button class="admin-btn" ?disabled=${controlsDisabled} onclick=${() => saveLifecyclePolicy(false)}>Save resource &amp; SLA policy</button>
        </div>` : html`<p class="admin-lifecycle-empty">No structurally valid qualification receipt is available. Complete or resume qualification before promotion.</p>`}
    </section>`
  }

  const ready = truth.ready || null
  const active = truth.activePublished || null
  const readyIsUnpublished = Boolean(ready?.run_id && ready.run_id !== active?.run_id)
  const exactSnapshot = ready?.snapshot || truth.snapshots?.candidate || truth.snapshots?.published || null
  const resumeSelect = html`<select class="admin-lifecycle-select" aria-label=${`${name} resume schedule`}>
    <option value="scheduled" selected>Scheduled updates</option>
    <option value="manual">Manual updates</option>
  </select>`
  return html`<section id=${`admin-lifecycle-${name}`} class="admin-lifecycle-console">
    <header><div><span>Lifecycle policy</span><strong>${lifecycle.refresh === "paused" ? "Paused safely" : lifecycle.refresh === "scheduled" ? "Scheduled and managed" : "Operator-triggered"}</strong></div><code>${lifecycleRevision?.slice(0, 12) || "no revision"}</code></header>
    <div class="admin-lifecycle-policy">
      ${lifecycle.refresh === "paused" ? resumeSelect : html`<div class="admin-lifecycle-readonly"><span>Refresh</span><strong>${lifecycle.refresh}</strong></div>`}
      ${resourceSelect}
      ${slaInput}
    </div>
    ${minimumRowFloorPanel}
    <div class="admin-lifecycle-actions">
      ${lifecycle.refresh === "paused" ? html`<button class="admin-btn primary" ?disabled=${controlsDisabled} onclick=${() => runCommand("update-lifecycle", {
        wiki: name, operation: "resume", refresh: resumeSelect.value,
        freshnessSlaDays: Number(slaInput.value), lifecycleRevision
      })}>Resume scheduling</button>` : html`<button class="admin-btn" ?disabled=${controlsDisabled} onclick=${() => {
        if (confirm(`Pause ${name} scheduling? Published data remains live and operator-triggered rebuilds remain available.`)) {
          runCommand("update-lifecycle", {wiki: name, operation: "pause", lifecycleRevision})
        }
      }}>Pause scheduling</button>`}
      <button class="admin-btn" ?disabled=${controlsDisabled} onclick=${saveLifecyclePolicy}>Save resource, SLA &amp; row floors</button>
      <button class="admin-btn" title=${actionTooltipWithApi("rebuild-candidate", apiStatus)} ?disabled=${!apiStatus || operationActive || !exactSnapshot} onclick=${() => {
        const token = `rebuild ${name}`
        openTypedApproval({
          title: `Rebuild ${name} at ${exactSnapshot}`,
          summary: "Start a clean immutable rebuild. The live and existing ready candidates will not be changed.",
          token,
          facts: [["Project", name], ["Snapshot", exactSnapshot], ["Public effect", "No immediate public change"]],
          submitLabel: "Register rebuild",
          successTitle: `${name} rebuild registered`,
          onApprove: () => runCommand("rebuild-candidate", {wiki: name, version: exactSnapshot, candidateRunId: ready?.run_id || null})
        })
      }}>Rebuild exact snapshot</button>
      ${readyIsUnpublished ? html`<button class="admin-btn danger" title=${actionTooltipWithApi("retire-candidate", apiStatus)} ?disabled=${!apiStatus || operationActive} onclick=${() => {
        const token = `retire ${name}/${ready.run_id}`
        openTypedApproval({
          title: `Retire unpublished ${name} candidate`,
          summary: "Remove this unpublished candidate from consideration. This cannot target the live or rollback generation.",
          token,
          facts: [["Candidate", ready.run_id], ["Snapshot", ready.snapshot], ["Public effect", "Published data stays live"]],
          submitLabel: "Register retirement",
          successTitle: `${name} retirement registered`,
          onApprove: () => runCommand("retire-candidate", {wiki: name, version: ready.snapshot, candidateRunId: ready.run_id})
        })
      }}>Retire unpublished candidate</button>` : ""}
    </div>
    <p class="admin-lifecycle-footnote">Policy writes use revision locking. Candidate actions use exact snapshot and run identities. Every request and result is retained in the operator audit ledger.</p>
  </section>`
}

const pipelineStageLabels = {
  complete: "Complete",
  running: "Running",
  ready: "Ready",
  waiting: "Waiting",
  blocked: "Blocked",
  not_applicable: "Private",
}

const pipelineStageDescriptions = {
  snapshot: "Resolve and pin one completed Wikimedia snapshot for this run.",
  source: "Download immutable source objects into bounded run staging.",
  ingest: "Validate and convert history into the qualified metric-input generation.",
  metrics: "Build the registry-defined core metric families from history.",
  patrol_source: "Fetch and validate the independent logging event generation.",
  patrol_metrics: "Join patrol and rights evidence to revision history.",
  validation: "Check schemas, totals, dates, hashes, and candidate identity.",
  publication: "Preflight all projects, merge compatible candidates, and switch atomically.",
}

function formatStageDuration(milliseconds) {
  if (!Number.isFinite(milliseconds)) return null
  if (milliseconds < 1_000) return `${Math.max(1, Math.round(milliseconds))} ms`
  return formatRefreshDuration(Math.max(1, Math.round(milliseconds / 1_000)))
}

function pipelineStageEvidence(name, wiki, stage, truth, direct) {
  const receipt = stage.receipt
  if (receipt) {
    const disposition = receipt.reused ? "Reused" : receipt.skipped ? "Skipped" : receipt.state === "failed" ? "Failed" : "Receipt verified"
    const duration = formatStageDuration(receipt.durationMs)
    return `${disposition}${duration ? ` · ${duration}` : ""}${receipt.error ? ` · ${receipt.error}` : ""}`
  }
  const selected = stage.selectedSnapshot || direct?.selectedSnapshot || "not selected"
  if (stage.id === "snapshot") return `Selected ${selected}`
  if (stage.id === "source") {
    if (direct?.progress?.totalSources) return `${direct.progress.completedSources || 0}/${direct.progress.totalSources} source objects committed`
    return wiki.raw?.files ? `${wiki.raw.files} raw source files retained` : "No source-window receipt for this candidate"
  }
  if (stage.id === "ingest") {
    if (wiki.ingest?.ready) return `${formatCount(wiki.ingest.rows || 0)} rows validated`
    return wiki.parquet?.total ? `${wiki.parquet.done || 0}/${wiki.parquet.total} source transactions committed` : "Waiting for qualified metric input"
  }
  if (stage.id === "metrics") {
    const completeness = metricCompletenessForMilestone(name, lifecycleStates[name])
    return completeness ? `${completeness.present.length}/${completeness.expected.length} required metrics` : "No candidate metric receipt set"
  }
  if (stage.id === "patrol_source") return wiki.patrol?.source_ready ? "Patrol source generation verified" : "No verified patrol source generation"
  if (stage.id === "patrol_metrics") return wiki.patrol?.metric_ready ? "Patrol metric receipt verified" : "No verified patrol metric receipt"
  if (stage.id === "validation") return truth?.qualification?.structurallyValid ? "Private qualification accepted" : truth?.ready?.snapshot === stage.selectedSnapshot ? "Ready-index identity verified" : "Candidate gate has not passed"
  if (stage.id === "publication") {
    if (truth?.lifecycle?.publication === "hidden" && truth?.qualification?.structurallyValid) {
      const blockers = publicationBlockerSummaries.length
      return `Qualification accepted · approval available${blockers ? ` · ${blockers} fleet publication blocker${blockers === 1 ? "" : "s"} remains` : ""}`
    }
    if (stage.publishedSnapshot === stage.selectedSnapshot) return `Snapshot ${stage.publishedSnapshot} is live`
    return `${stage.publishedSnapshot || "No snapshot"} live · ${stage.selectedSnapshot || "no candidate"} selected`
  }
  return "No receipt evidence"
}

function pipelineStageAction(name, stage, lifecycle, operationActive, candidate, truth) {
  const isQualification = lifecycle?.publication === "hidden" && lifecycle?.refresh === "qualification"
  const commonDisabled = !apiStatus || operationActive || !stage.actionAllowed
  const selectedVersion = stage.selectedSnapshot || preferredSnapshotVersion()
  if (stage.id === "snapshot") {
    const blocked = candidate?.retryable === false
    return html`<button class="admin-btn small" ?disabled=${commonDisabled || blocked}
      title=${blocked ? candidate.remediation : actionTooltipWithApi(isQualification ? "qualify" : "run", apiStatus)}
      onclick=${() => runCommand(isQualification ? "qualify" : "run", {wiki: name, version: selectedVersion})}>Start / resume</button>`
  }
  if (stage.id === "source") return html`<button class="admin-btn small" ?disabled=${commonDisabled} title=${stage.blockedReason || actionTooltipWithApi("fetch", apiStatus)} onclick=${() => runCommand("fetch", {wiki: name, version: selectedVersion})}>Prepare history sources</button>`
  if (stage.id === "ingest") return html`<button class="admin-btn small" ?disabled=${commonDisabled} title=${stage.blockedReason || actionTooltipWithApi("ingest", apiStatus)} onclick=${() => runCommand("ingest", name)}>Ingest</button>`
  if (stage.id === "metrics") return html`<button class="admin-btn small" ?disabled=${commonDisabled} title=${stage.blockedReason || actionTooltipWithApi("compute", apiStatus)} onclick=${() => runCommand("compute", name)}>Compute</button>`
  if (stage.id === "patrol_source") return html`<button class="admin-btn small" ?disabled=${commonDisabled} title=${stage.blockedReason || actionTooltipWithApi("patrol-fetch", apiStatus)} onclick=${() => runCommand("patrol-fetch", name)}>Fetch patrol</button>`
  if (stage.id === "patrol_metrics") return html`<button class="admin-btn small" ?disabled=${commonDisabled} title=${stage.blockedReason || actionTooltipWithApi("patrol-compute", apiStatus)} onclick=${() => runCommand("patrol-compute", name)}>Compute patrol</button>`
  if (stage.id === "validation") return html`<button class="admin-btn small" ?disabled=${commonDisabled} title=${stage.blockedReason || actionTooltipWithApi(isQualification ? "qualify" : "run", apiStatus)} onclick=${() => runCommand(isQualification ? "qualify" : "run", {wiki: name, version: selectedVersion})}>Run through checks</button>`
  if (stage.id === "publication") {
    if (isQualification && truth?.qualification?.structurallyValid) {
      return html`<button class="admin-btn small primary" ?disabled=${commonDisabled} title=${stage.blockedReason || "Review per-dataset minimum rows before approving this exact qualification."} onclick=${() => reviewRowFloors(name)}>Review row floors</button>`
    }
    const button = html`<button class="admin-btn small" onclick=${() => showAdminArea("overview", "admin-publication-workbench")}>Review publication</button>`
    button.title = stage.blockedReason || "Open the fleet-wide publication preflight and change plan."
    return button
  }
  return ""
}

function pipelineDossier(name, wiki, state, lifecycle, direct, fleetWork, plan) {
  const canRun = Boolean(apiStatus && lifecycle)
  const isQualification = lifecycle?.publication === "hidden" && lifecycle?.refresh === "qualification"
  const operationActive = ["queued", "waiting_upstream", "running", "cancelling"].includes(direct?.state) || direct?.running
  const log = (direct?.log || []).join("")
  const progress = direct?.progress || null
  const progressPercent = Number.isFinite(progress?.percent) ? progress.percent : null
  const stoppedWithExplanation = direct?.errorSummary && ["failed", "interrupted", "quarantined", "waiting_upstream"].includes(state)
  const failureState = ["failed", "interrupted", "quarantined", "stalled"].includes(state)
  const allowedActions = operationalWikiTruth[name]?.allowedActions || []
  const truth = operationalWikiTruth[name] || {}
  const activeDirect = ["queued", "waiting_upstream", "running", "cancelling"].includes(direct?.state) || direct?.running
  const stageCandidate = activeDirect
    ? {...(truth.candidate || {}), ...direct, stages: direct?.stages?.length ? direct.stages : truth.candidate?.stages || []}
    : truth.candidate || direct
  const stageRows = deriveProjectPipelineStages({
    candidate: stageCandidate,
    truth,
    manifestWiki: wiki,
    lifecycle,
    operationActive,
    publicationPreflight,
  })
  return html`<section class="admin-pipeline-dossier" aria-label=${`${name} pipeline details`}>
    <div class="admin-dossier-lead ${operationTone(state)}">
      <span class="admin-command-kicker">${statusLabels[state] || operationLabel(state)}</span>
      <strong>${state === "running" ? direct?.stageLabel || "Pipeline running" : state === "failed" ? `Stopped during ${direct?.stageLabel || "pipeline work"}` : state === "waiting_upstream" ? "Waiting for upstream data" : state === "qualified" ? "Qualification completed and remains hidden" : wikipediaProjectLabel(name)}</strong>
      <p>${state === "waiting_upstream"
        ? stateExplanation(name, wiki, state, lifecycle, direct, fleetWork)
        : stoppedWithExplanation
        ? "No candidate was published. Validated source transactions remain reusable; the specific cause is shown below."
        : stateExplanation(name, wiki, state, lifecycle, direct, fleetWork)}</p>
      ${progressPercent != null && operationActive ? html`<div class="admin-human-progress" aria-label=${`${progressPercent}% of source files complete`}>
        <div><span>${progress?.detail || "Working"}</span><strong>${progressPercent}%</strong></div>
        <div class="admin-human-progress-track"><i style=${`width:${progressPercent}%`}></i></div>
        <small>${progress?.ingestedRows ? `${formatCount(progress.ingestedRows)} rows ingested` : ""}${progress?.completedBytes ? ` · ${formatRefreshBytes(progress.completedBytes)} transferred` : ""}${formatTransferRate(progress?.currentSourceBytesPerSecond || progress?.downloadBytesPerSecond) ? ` · ${formatTransferRate(progress.currentSourceBytesPerSecond || progress.downloadBytesPerSecond)}` : ""}${progress?.etaSeconds != null ? ` · ETA ${formatRefreshDuration(progress.etaSeconds)}` : ""}</small>
      </div>` : ""}
      ${operationActive && direct?.recovery?.resumable ? html`<small class="admin-resume-note">Safe to resume: validated transactions are retained under the same run identity if this worker is interrupted.</small>` : ""}
      ${stoppedWithExplanation ? html`<div class="admin-human-error"><strong>Why it stopped</strong><span>${direct.errorSummary}</span>${direct.remediation ? html`<small>${direct.remediation}</small>` : ""}</div>` : ""}
    </div>
    <section class="admin-stage-ledger" aria-labelledby=${`${name}-stage-heading`}>
      <header><div><span>Pipeline stages</span><strong id=${`${name}-stage-heading`}>Inspect evidence or run one bounded stage</strong></div><small>Buttons are disabled when an upstream invariant makes the action unsafe.</small></header>
      <ol>
        ${stageRows.map((stage) => html`<li class=${`admin-stage-row ${stage.status}`}>
          <span class="admin-stage-number" aria-hidden="true">${String(stageRows.indexOf(stage) + 1).padStart(2, "0")}</span>
          <span class="admin-stage-status"><i aria-hidden="true"></i>${stage.id === "publication" && isQualification && stage.status === "ready" ? "Approval needed" : pipelineStageLabels[stage.status] || stage.status}</span>
          <span class="admin-stage-copy"><strong>${stage.label}</strong><small>${pipelineStageDescriptions[stage.id]}</small><em>${pipelineStageEvidence(name, wiki, stage, truth, direct)}</em>${stage.blockedReason ? html`<b>${stage.blockedReason}</b>` : ""}</span>
          <span class="admin-stage-action">${pipelineStageAction(name, stage, lifecycle, operationActive, stageCandidate, truth)}</span>
        </li>`)}
      </ol>
    </section>
    <dl class="admin-dossier-facts">${evidenceItems(name, wiki, lifecycle, direct, fleetWork, plan).map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}</dl>
    <div class="admin-dossier-actions">
      ${!lifecycle ? html`<button class="admin-btn primary" ?disabled=${!apiStatus} onclick=${() => {
        if (confirm(`Add ${name} as a publication-invisible qualification project?`)) registerWiki(name, "qualification", "medium_large")
      }}>Add as qualification</button>` : failureState ? html`
        ${allowedActions.length ? allowedActions.map((action) => html`<button class="admin-btn ${action.id === "quarantine-retry" ? "danger" : ""}" ?disabled=${!apiStatus} onclick=${() => executeAllowedAction({...action, wiki: action.wiki || name, taskId: action.taskId || fleetWork?.taskId})}>${action.label}</button>`) : html`<span class="admin-action-blocked">No automated retry is safe. Complete the stated remediation first.</span>`}
        ${direct?.requestId && state === "stalled" ? html`<button class="admin-btn" ?disabled=${!apiStatus} onclick=${() => runCommand("recover-admin")}>Recover operator queue</button>` : ""}
      ` : state === "qualified" ? html`
        <div class="admin-qualified-next">
          <span><strong>Processing is complete.</strong> Review per-dataset minimum rows before approving this exact qualification.</span>
          <button class="admin-btn primary" ?disabled=${!apiStatus || !lifecycleRevision || operationActive} onclick=${() => reviewRowFloors(name)}>Review row floors</button>
        </div>
      ` : html`
        <button class="admin-btn primary" ?disabled=${!apiStatus || operationActive}
          onclick=${() => {
            const blocked = direct?.state === "failed" && direct?.retryable === false
            if (blocked && !confirm(`${direct.errorSummary}\n\n${direct.remediation}\n\nConfirm only after that remediation has been completed.`)) return
            runCommand(isQualification ? "qualify" : "run", {
              wiki: name,
              version: preferredSnapshotVersion(),
              acknowledgeBlockedRetry: blocked
            })
          }}>
          ${direct?.state === "failed" && direct?.retryable === false ? "Retry after remediation" : isQualification ? "Run full qualification" : "Prepare full update"}
        </button>
        ${isQualification
          ? html`<button class="admin-btn" ?disabled=${!apiStatus || operationActive} onclick=${() => runCommand("qualify", {wiki: name, version: preferredSnapshotVersion()})}>Resume when patrol is ready</button>`
          : html`<button class="admin-btn" ?disabled=${!apiStatus || operationActive} onclick=${() => runCommand("patrol-rebuild", name)}>Refetch and rebuild patrol</button>`}
        <button class="admin-btn" ?disabled=${!apiStatus} onclick=${() => runCommand("cleanup", name)}>Clean stale staging</button>`}
      ${operationActive ? html`<button class="admin-btn danger" ?disabled=${!apiStatus} onclick=${() => runCommand("cancel", {requestId: direct?.requestId, wiki: name})}>Cancel operation</button>` : ""}
    </div>
    ${lifecycleControls(name, lifecycle, direct)}
    ${lifecycle ? html`<details class="admin-advanced-actions"><summary>Maintenance controls</summary><div>
      <button class="admin-btn" ?disabled=${!canRun || operationActive} onclick=${() => runCommand("cleanup", name)}>Clean stale staging</button>
      ${!isQualification ? html`<button class="admin-btn" ?disabled=${!canRun || operationActive} onclick=${() => runCommand("patrol-rebuild", name)}>Refetch and rebuild patrol</button>` : ""}
    </div></details>` : ""}
    ${log ? html`<details class="admin-dossier-log"><summary>Latest output (${(direct.log || []).length} chunks)</summary><pre class="admin-job-log">${log}</pre></details>` : ""}
  </section>`
}

function projectRowDetail(name, wiki, state, lifecycle, direct, fleetWork) {
  if (state === "running") return direct?.progress?.detail || direct?.stageLabel || "Pipeline work is in progress"
  if (state === "queued") return "Saved safely; waiting for the next available worker"
  if (["failed", "interrupted", "quarantined", "stalled", "waiting_upstream"].includes(state)) {
    return direct?.errorSummary || stateExplanation(name, wiki, state, lifecycle, direct, fleetWork)
  }
  if (state === "complete" && lifecycle?.refresh === "paused") return "Published imported data · automatic updates paused"
  if (state === "complete") return `Snapshot ${direct?.selectedSnapshot || wiki.snapshot?.version || "published"} is live and usable`
  if (state === "qualified") {
    const qualification = operationalWikiTruth[name]?.qualification
    return `Snapshot ${qualification?.snapshot || "—"} passed ${qualification?.artifactCount || 0} artifact checks · hidden until promoted`
  }
  return stateExplanation(name, wiki, state, lifecycle, direct, fleetWork)
}

function snapshotProgressLabel(name) {
  const snapshots = operationalWikiTruth[name]?.snapshots
  if (!snapshots) return "Snapshot evidence unavailable"
  if (snapshots.qualification) return `Qualified ${snapshots.qualification} · hidden · latest ${snapshots.latestAvailable || "—"}`
  return `Published ${snapshots.published || "—"} · candidate ${snapshots.candidate || "—"} · latest ${snapshots.latestAvailable || "—"}`
}

```

```js
const statusSummary = wikiEntries.reduce((summary, [name, wiki]) => {
  const state = operationalState(name, wiki)
  summary[state] = (summary[state] || 0) + 1
  return summary
}, {})
const pipelineFilterInput = Inputs.radio(
  ["All", "Attention", "Active", "Incomplete"],
  {label: "Show", value: "All"}
)
const pipelineFilter = view(pipelineFilterInput)
```

```js
const visibleWikiEntries = wikiEntries.filter(([name, wiki]) => {
  const state = operationalState(name, wiki)
  if (pipelineFilter === "Attention") return attentionStates.has(state)
  if (pipelineFilter === "Active") return ["running", "queued", "stalled"].includes(state)
  if (pipelineFilter === "Incomplete") return !["complete", "qualified"].includes(state)
  return true
})

display(html`<div class="admin-pipeline-board">
  <div class="admin-pipeline-summary concise">
    <div><strong>${wikiEntries.length}</strong><span>known wikis</span></div>
    <div><strong>${activeCount}</strong><span>running</span></div>
    <div class=${blockerGroupCount ? "danger" : ""}><strong>${blockerGroupCount}</strong><span>shared constraints</span></div>
    <div><strong>${statusSummary.complete || 0} + ${statusSummary.qualified || 0}</strong><span>published + qualified</span></div>
  </div>
  ${(operationalTruth.pipeline?.blockerGroups || []).length ? html`<div class="admin-shared-blockers">
    ${(operationalTruth.pipeline.blockerGroups || []).map((blocker) => html`<article>
      <div><strong>One setup constraint affects ${blocker.affectedWikis.length} ${blocker.affectedWikis.length === 1 ? "project" : "projects"}</strong><span>${blocker.affectedWikis.join(", ")}</span></div>
      <p>${blocker.summary}</p>
      <p><strong>Next step:</strong> ${blocker.remediation}</p>
      <small>Published data remains online. ${blocker.retryable === false ? "Automatic retry is disabled because unchanged inputs would fail again." : "Validated work is retained; retry can resume after the cause is corrected."}</small>
    </article>`)}
  </div>` : ""}
  <div class="admin-pipeline-toolbar">${pipelineFilterInput}<span>${visibleWikiEntries.length} shown</span></div>
  ${visibleWikiEntries.length === 0
    ? html`<div class="admin-empty-state"><strong>Nothing matches this view.</strong><span>Choose another filter to inspect the full inventory.</span></div>`
    : html`<div class="admin-pipeline-list" role="list">
        ${visibleWikiEntries.map(([name, wiki]) => {
          const lifecycle = lifecycleStates[name] || null
          const direct = latestWikiJob(name)
          const fleetWork = fleetByWiki.get(name)
          const plan = latestPlanByWiki.get(name)
          const state = operationalState(name, wiki)
          const sharedBlocker = operatorSummary.blockerGroups.find((blocker) => blocker.affectedWikis?.includes(name))
          const isRunning = ["running", "cancelling"].includes(state)
          const stageDetail = isRunning
            ? `${direct?.stageLabel || direct?.stage || "Starting"}${direct?.progress?.percent != null ? ` · ${direct.progress.percent}%` : ""}`
            : snapshotProgressLabel(name)
          const expanded = selectedWiki === name
          return html`<div class="admin-pipeline-entry" role="listitem">
          <button
            class="admin-pipeline-row ${expanded ? "selected" : ""} state-${state}"
            aria-expanded=${String(expanded)}
            onclick=${() => { setSelectedWiki(name) }}>
            <span class="admin-pipeline-identity">
              <strong>${name}</strong>
              <small>${wikipediaProjectLabel(name).replace(` (${name})`, "")}</small>
            </span>
            <span class="admin-pipeline-state ${sharedBlocker ? "shared-constraint" : ""}">
              <i style=${`--state-color:${sharedBlocker ? "#b26a00" : statusColors[state] || "#607d8b"}`}></i>
              <span><strong>${sharedBlocker ? "Update paused by shared setup" : statusLabels[state] || operationLabel(state)}</strong><small>${stageDetail}</small></span>
            </span>
            <span class="admin-pipeline-message">${sharedBlocker
              ? `${sharedBlocker.summary} The currently published data remains online.`
              : projectRowDetail(name, wiki, state, lifecycle, direct, fleetWork)}</span>
            <span class="admin-stage-rail" aria-label="Project lifecycle">
              ${pipelineSteps.map((step) => {
                const stepState = milestoneState(name, wiki, step.key, lifecycle, direct, state)
                return html`<i class=${stepState} title=${`${step.label}: ${milestoneCaption(name, wiki, step.key, lifecycle, direct, state)}`}><span>${step.label}</span></i>`
              })}
            </span>
            <span class="admin-row-chevron" aria-hidden="true">${expanded ? "⌄" : "›"}</span>
          </button>
          ${expanded ? pipelineDossier(name, wiki, state, lifecycle, direct, fleetWork, plan) : ""}
          </div>`
        })}
      </div>`}
</div>`)
```

</div>

<!-- ── Fetch a new wiki ───────────────────────────────────── -->

<div id="admin-start-work" class="chart-section admin-start-work" data-admin-view="wikis">

## Add a language edition

<div class="note">Choose a Wikipedia, review how it will be managed, then start the complete safe workflow. The request is durable and resumable; closing this page does not stop it.</div>

<ol class="admin-start-steps" aria-label="How to start project work">
  <li><strong>Choose a project</strong><span>Search by language or wiki code.</span></li>
  <li><strong>Review its policy</strong><span>New projects start hidden as qualifications unless you deliberately choose otherwise.</span></li>
  <li><strong>Start the workflow</strong><span>Fetch, ingest, compute, enrich, and validate run as one tracked operation.</span></li>
</ol>

```js
// Searchable project picker. It starts empty by default, opens the full
// project list when the field is clicked, and filters in place as the
// operator types either a wiki code or a language name.
const onboardingWikiOptions = supportedWikis
const onboardingWikiOptionsSet = new Set(onboardingWikiOptions)
const onboardingWikiInitial = onboardingWikiOptionsSet.has(adminUiState.onboardingWiki)
  ? adminUiState.onboardingWiki
  : ""
adminUiState.onboardingWiki = onboardingWikiInitial

const onboardingWikiInput = Inputs.text({
  label: `Project (${onboardingWikiOptions.length} Wikipedias)`,
  value: onboardingWikiInitial,
  placeholder: "Type a Wikipedia project name or code…",
  submit: false
})
const onboardingWikiInputElement = onboardingWikiInput.querySelector("input[type='text']")
if (onboardingWikiInputElement) {
  onboardingWikiInputElement.setAttribute("autocomplete", "off")
  onboardingWikiInputElement.setAttribute("spellcheck", "false")
  onboardingWikiInputElement.classList.add("admin-wiki-combobox")
}
const onboardingWikiPicker = html`<div class="admin-project-picker"></div>`
const onboardingWikiTip = html`<div class="admin-project-picker-tip">Tip: click the field to browse every supported project, or type to filter by language name or wiki code.</div>`
const onboardingWikiMenu = html`<div class="admin-project-picker-menu" hidden></div>`
onboardingWikiPicker.append(onboardingWikiInput, onboardingWikiTip, onboardingWikiMenu)
onboardingWikiPicker.value = onboardingWikiInitial

function setOnboardingWikiValue(value, {closeMenu = false} = {}) {
  const nextValue = typeof value === "string" ? value : ""
  if (onboardingWikiInputElement && onboardingWikiInputElement.value !== nextValue) {
    onboardingWikiInputElement.value = nextValue
  }
  adminUiState.onboardingWiki = nextValue
  onboardingWikiPicker.value = nextValue
  onboardingWikiPicker.dispatchEvent(new Event("input", {bubbles: true}))
  if (closeMenu) hideOnboardingWikiMenu()
}

function onboardingWikiMatches(wiki, query) {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return true
  return wikipediaProjectSearchText(wiki).includes(normalized)
}

function showOnboardingWikiMenu() {
  onboardingWikiPicker.dataset.open = "true"
  onboardingWikiMenu.hidden = false
  renderOnboardingWikiMenu()
}

function hideOnboardingWikiMenu() {
  onboardingWikiPicker.dataset.open = "false"
  onboardingWikiMenu.hidden = true
}

function renderOnboardingWikiMenu() {
  const query = onboardingWikiInputElement?.value || ""
  const matches = onboardingWikiOptions.filter((wiki) => onboardingWikiMatches(wiki, query))
  onboardingWikiMenu.replaceChildren(
    ...(matches.length > 0
      ? matches.map((wiki) => {
          const option = html`<button type="button" class="admin-project-picker-option">
            <span class="admin-project-picker-option-label">${wikipediaProjectLabel(wiki)}</span>
            <code class="admin-project-picker-option-code">${wiki}</code>
          </button>`
          option.addEventListener("click", () => {
            setOnboardingWikiValue(wiki, {closeMenu: true})
          })
          return option
        })
      : [html`<div class="admin-project-picker-empty">No supported project matches <code>${query.trim() || "that search"}</code>.</div>`])
  )
}

if (onboardingWikiInputElement) {
  onboardingWikiInputElement.addEventListener("focus", showOnboardingWikiMenu)
  onboardingWikiInputElement.addEventListener("click", showOnboardingWikiMenu)
  onboardingWikiInputElement.addEventListener("input", () => {
    setOnboardingWikiValue(onboardingWikiInputElement.value)
    renderOnboardingWikiMenu()
  })
  onboardingWikiInputElement.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      hideOnboardingWikiMenu()
      return
    }
    if (event.key === "Enter") {
      const typed = (onboardingWikiInputElement.value || "").trim()
      if (onboardingWikiOptionsSet.has(typed)) {
        event.preventDefault()
        setOnboardingWikiValue(typed, {closeMenu: true})
      }
    }
  })
}
onboardingWikiMenu.addEventListener("mousedown", (event) => event.preventDefault())
const closeOnboardingWikiPicker = (event) => {
  if (!onboardingWikiPicker.contains(event.target)) {
    hideOnboardingWikiMenu()
  }
}
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", closeOnboardingWikiPicker)
  invalidation.then(() => {
    document.removeEventListener("pointerdown", closeOnboardingWikiPicker)
  })
}

const onboardingWikiRaw = view(onboardingWikiPicker)
```

```js
// Trim and normalize the raw text into either a known wiki code or null;
// downstream cells (the Run/Fetch buttons) treat null as "no valid pick".
const onboardingWikiTrimmed = (onboardingWikiRaw || "").trim()
const onboardingWiki = onboardingWikiOptionsSet.has(onboardingWikiTrimmed)
  ? onboardingWikiTrimmed
  : null
const onboardingWikiUnknown = onboardingWikiTrimmed.length > 0 && onboardingWiki === null
const onboardingLifecycle = onboardingWiki ? lifecycleStates[onboardingWiki] || null : null
const onboardingCanRun = Boolean(onboardingLifecycle && ["scheduled", "manual", "qualification"].includes(onboardingLifecycle.refresh))
```

```js
const onboardingModeInput = Inputs.select(new Map([
  ["Qualification — hidden until explicitly promoted", "qualification"],
  ["Managed manually — published, operator-triggered", "manual"],
  ["Managed automatically — published and scheduled", "scheduled"]
]), {label: "Lifecycle", value: adminUiState.onboardingMode})
onboardingModeInput.addEventListener("input", () => { adminUiState.onboardingMode = onboardingModeInput.value })
const onboardingMode = view(onboardingModeInput)

const onboardingResourceInput = Inputs.select(new Map([
  ["Small worker", "small"],
  ["Medium / large worker", "medium_large"],
  ["Isolated qualification only", "isolated"]
]), {label: "Workload class", value: adminUiState.onboardingResourceClass})
onboardingResourceInput.addEventListener("input", () => { adminUiState.onboardingResourceClass = onboardingResourceInput.value })
const onboardingResourceClass = view(onboardingResourceInput)
```

```js
const snapshotVersionInput = Inputs.text({
  label: "Exact snapshot (optional)",
  value: adminUiState.snapshotVersion,
  placeholder: "Latest completed snapshot",
  submit: false
})
snapshotVersionInput.addEventListener("input", () => {
  adminUiState.snapshotVersion = snapshotVersionInput.value
})
const snapshotVersion = view(snapshotVersionInput)
```

<div class="admin-field-help">Leave this blank to resolve and pin the latest completed Wikimedia dump. Enter <code>YYYY-MM</code> only when intentionally reproducing an exact snapshot; unavailable or incomplete pins fail before download.</div>

```js
function top50StateLabel(state) {
  return ({
    unregistered: "Needs onboarding",
    ready: "Ready to process",
    queued: "Queued",
    dispatched: "Dispatched",
    running: "Processing",
    stalled: "Stalled",
    cancelling: "Cancelling",
    "capacity-review": "Processed · capacity review",
    "qualification-review": "Processed · publication review",
    failed: "Failed · operator review",
    "invalid-qualification": "Invalid receipt · operator review",
    "published-scheduled": "Published · monthly refresh",
    "published-manual": "Published · manual refresh",
    retired: "Retired",
    inactive: "Inactive lifecycle",
    unsupported: "Importer missing",
  })[state] || state
}

const top50Next = top50Onboarding?.next || null
const top50Blocked = top50Onboarding?.entries?.find((entry) => ["failed", "invalid-qualification", "unsupported", "inactive"].includes(entry.state)) || null
const top50ActionLabel = top50Onboarding?.campaignActive
  ? `Processing ${top50Onboarding.entries.find((entry) => ["queued", "dispatched", "running", "stalled", "cancelling"].includes(entry.state))?.wiki || "next edition"}…`
  : top50Next?.kind === "register"
    ? `Onboard 50 editions and start ${top50Next.wiki}`
    : top50Next?.kind === "qualify"
      ? `Continue with ${top50Next.wiki}`
      : top50Blocked
        ? `Paused at ${top50Blocked.wiki}`
        : "No qualification work remains"
```

```js
html`<section class="admin-top50-campaign">
  <div class="admin-top50-campaign-heading">
    <div>
      <h3>Top 50 editions · onboarding and monthly data</h3>
      <p>Start one bounded campaign. Missing editions are registered as hidden candidates, then processed one at a time from the latest completed dump. Successful editions automatically advance to the next.</p>
    </div>
    <button class="admin-btn primary" ?disabled=${!apiStatus || !top50Onboarding?.canAdvance} title=${top50Blocked ? `Resolve ${top50Blocked.wiki} before continuing.` : "Qualify one edition at a time; the campaign stops on a failure."} onclick=${() => {
      const revision = job?.lifecycleRevision
      if (!revision || !top50Onboarding?.canAdvance) return
      const next = top50Onboarding.next
      const prompt = next?.kind === "register"
        ? `Register the unregistered top-50 editions as hidden candidates and start qualifying ${next.wiki}? The campaign will process one edition at a time and stop if a qualification fails.`
        : `Start or continue the top-50 qualification campaign with ${next?.wiki}? It will process one edition at a time and stop if a qualification fails.`
      if (confirm(prompt)) runCommand("onboard-top50", {lifecycleRevision: revision})
    }}>${top50ActionLabel}</button>
  </div>
  ${top50Onboarding ? html`<dl class="admin-top50-counts">
    <div><dt>In public list</dt><dd>${top50Onboarding.published} / ${top50Onboarding.total}</dd></div>
    <div><dt>Processing</dt><dd>${top50Onboarding.active}</dd></div>
    <div><dt>Ready to process</dt><dd>${top50Onboarding.ready + top50Onboarding.unregistered}</dd></div>
    <div><dt>Needs review</dt><dd>${top50Onboarding.awaitingReview}</dd></div>
    <div><dt>Capacity evidence pending</dt><dd>${top50Onboarding.awaitingCapacity}</dd></div>
  </dl>` : html`<p class="admin-top50-message">Top-50 processing status is unavailable until the admin API connects.</p>`}
  <p class="admin-top50-message">Processed editions remain hidden. Capacity, semantic, and publication evidence must pass before you promote an edition. Monthly refresh begins only after it is explicitly promoted as published and scheduled.</p>
  ${top50Blocked ? html`<p class="admin-top50-blocked"><strong>Campaign paused at ${top50Blocked.wiki}.</strong> ${top50Blocked.latestOperation?.errorSummary || top50Blocked.qualification?.error || "Review its operation log and qualification evidence before continuing."}</p>` : ""}
  ${top50Onboarding?.awaitingReview > 0 ? html`<p class="admin-top50-review">${top50Onboarding.awaitingReview} processed edition(s) are waiting for review. These candidates are not public yet.</p>` : ""}
  <details class="admin-top50-details">
    <summary>View processing status for all ${top50Onboarding?.total || 50} editions</summary>
    <div class="admin-top50-table-wrap"><table class="admin-top50-table">
      <thead><tr><th>Rank</th><th>Language</th><th>Wiki</th><th>State</th><th>Snapshot</th></tr></thead>
      <tbody>${(top50Onboarding?.entries || []).map((entry) => html`<tr>
        <td>${entry.rank}</td><td>${entry.name}</td><td><code>${entry.wiki || entry.code}</code></td>
        <td>${top50StateLabel(entry.state)}${entry.latestOperation?.stage ? html`<small> · ${entry.latestOperation.stage.replaceAll("_", " ")}</small>` : ""}${entry.latestOperation?.progress?.completedSources != null ? html`<small> · ${entry.latestOperation.progress.completedSources}/${entry.latestOperation.progress.totalSources || "?"} sources</small>` : ""}</td>
        <td>${entry.qualification?.snapshot || entry.latestOperation?.snapshot || "—"}</td>
      </tr>`)}</tbody>
    </table></div>
  </details>
</section>`
```

```js
html`<div class="admin-onboarding-console">
  ${!apiStatus ? adminConnectionWarning() : ""}
  ${onboardingWikiOptions.length === 0 ? html`<div class="warning">No supported onboarding projects were reported by the admin API yet.</div>` : ""}
  ${onboardingWikiUnknown ? html`<div class="warning">No project matches <code>${onboardingWikiTrimmed}</code>. Click the field to reopen the full project list, or keep typing to narrow it down.</div>` : ""}
  ${onboardingWiki && !onboardingLifecycle ? html`<div class="admin-registration-callout"><strong>${onboardingWiki} is ready to be registered.</strong><span>No data is downloaded until you choose a lifecycle and start it. Qualification is the safest default: it remains invisible to publication.</span></div>` : ""}
  ${onboardingWiki && onboardingLifecycle ? html`<div class="admin-registration-callout registered"><strong>${onboardingWiki} is already registered.</strong><span>${onboardingLifecycle.publication} / ${onboardingLifecycle.refresh} · ${onboardingLifecycle.fleet_resource_class || "default"} worker</span></div>` : ""}
  ${!onboardingLifecycle ? html`<div class="admin-registration-policy">${onboardingModeInput}${onboardingResourceInput}</div>` : ""}
  <div class="admin-fetch-actions">
  ${onboardingWiki && !onboardingLifecycle ? html`
    <button class="admin-btn" ?disabled=${!apiStatus} onclick=${() => registerWiki(onboardingWiki, onboardingMode, onboardingResourceClass)}>Add project</button>
    <button class="admin-btn primary" ?disabled=${!apiStatus} onclick=${() => {
      const version = normalizeSnapshotVersion(snapshotVersion)
      if (confirm(`Add ${onboardingWiki} and start its ${onboardingMode} pipeline${version ? ` for exact snapshot ${version}` : " using the latest completed snapshot"}?`)) {
        registerWiki(onboardingWiki, onboardingMode, onboardingResourceClass, {start: true, version})
      }
    }}>Add & start ${onboardingMode === "qualification" ? "qualification" : "preparation"}</button>
  ` : html`<button class="admin-btn primary" ?disabled=${!apiStatus || !onboardingCanRun} onclick=${() => {
        const w = onboardingWiki
        const version = normalizeSnapshotVersion(snapshotVersion)
        if (!w) {
          recordOperationReceipt({state: "failed", action: "run", title: "Preparation was not started", detail: "Pick a supported Wikipedia project first."})
          return
        }
        const action = onboardingLifecycle?.refresh === "qualification" ? "qualify" : "run"
        if (confirm(`${action === "qualify" ? "Qualify" : "Prepare"} ${w}${version ? ` at exact snapshot ${version}` : " using the latest completed snapshot"}?`)) {
          runCommand(action, {wiki: w, version})
        }
      }}>${onboardingLifecycle?.refresh === "qualification" ? "Run full qualification" : "Prepare project data"}</button>`}
  <button class="admin-btn" ?disabled=${!apiStatus || !onboardingCanRun} title=${actionTooltipWithApi("fetch", apiStatus)} onclick=${() => {
        const w = onboardingWiki
        const version = normalizeSnapshotVersion(snapshotVersion)
        if (!w) {
          recordOperationReceipt({state: "failed", action: "fetch", title: "Source preparation was not started", detail: "Pick a supported Wikipedia project first."})
          return
        }
        runCommand("fetch", {wiki: w, version})
      }}>Prepare history sources</button>
  </div>
  ${!apiStatus ? html`
      <pre class="admin-cmd">cd ${currentManifest.data_dir}/.. && WIKI_ECON_ADMIN_ENABLED=1 node site/admin-server.cjs</pre>
      <pre class="admin-cmd">cd ${currentManifest.data_dir}/.. && ${runnerCommand()} ${cliFlags(currentManifest)} run ${onboardingWiki || "frwiki"}${normalizeSnapshotVersion(snapshotVersion) ? ` --version ${normalizeSnapshotVersion(snapshotVersion)}` : ""}</pre>`
    : ""}
</div>`
```

</div>

<!-- ── Immutable lifecycle audit ──────────────────────────── -->

<div class="chart-section" data-admin-view="runs">

## Operator audit

<div class="note">Append-only, content-addressed evidence for lifecycle decisions and destructive candidate operations. Invalid or modified records are reported separately and never treated as valid history.</div>

```js
const lifecycleAuditEvents = lifecycleAudit.events || []
const lifecycleAuditInvalid = lifecycleAudit.invalid || []
```

```js
html`<div class="admin-audit-ledger">
  <header>
    <div><span>Authenticated events</span><strong>${lifecycleAuditEvents.length}</strong></div>
    <div><span>Invalid records</span><strong class=${lifecycleAuditInvalid.length ? "danger" : "success"}>${lifecycleAuditInvalid.length}</strong></div>
    <div><span>Registry revision</span><code>${lifecycleRevision || "unavailable"}</code></div>
  </header>
  ${lifecycleAuditInvalid.length ? html`<div class="admin-audit-warning"><strong>Audit integrity needs attention</strong><span>${lifecycleAuditInvalid.map((entry) => `${entry.file}: ${entry.error}`).join(" · ")}</span></div>` : ""}
  ${lifecycleAuditEvents.length ? html`<div class="admin-audit-table-wrap"><table class="admin-audit-table">
    <thead><tr><th>Recorded</th><th>Operator</th><th>Project</th><th>Action</th><th>Phase</th><th>Evidence</th></tr></thead>
    <tbody>${lifecycleAuditEvents.map((event) => html`<tr>
      <td data-label="Recorded"><time datetime=${event.recordedAt || ""}>${event.recordedAt ? formatRefreshTimestamp(event.recordedAt) : "unknown"}</time></td>
      <td data-label="Operator">${event.operator || "system"}</td>
      <td data-label="Project"><code>${event.wiki || "global"}</code></td>
      <td data-label="Action">${actionLabel(event.action || "recorded")}</td>
      <td data-label="Phase"><span class=${`admin-audit-phase ${event.phase || "recorded"}`}>${event.phase || "recorded"}</span></td>
      <td data-label="Evidence"><code title=${event.eventSha256}>${event.eventSha256?.slice(0, 12) || "—"}</code>${event.afterRevision ? html`<small title=${event.afterRevision}>registry ${event.afterRevision.slice(0, 12)}</small>` : ""}</td>
    </tr>`)}</tbody>
  </table></div>` : html`<div class="admin-audit-empty">No lifecycle decisions have been recorded through this admin deployment yet.</div>`}
</div>`
```

</div>

<!-- ── Wiki details ───────────────────────────────────────── -->

<div class="chart-section" data-admin-view="wikis">

## Artifact inventory

<div class="note">Low-level files for the project selected above. Status, diagnosis, logs, and recovery actions live in its expanded project row.</div>

```js
const w = hasSelectedWiki ? wikiMap.get(selectedWiki) || emptyWikiStatus(selectedWiki) : emptyWikiStatus("—")
const selectedLifecycle = lifecycleStates[selectedWiki] || null
const selectedFleetWork = fleetByWiki.get(selectedWiki) || null
const selectedPlan = latestPlanByWiki.get(selectedWiki) || null
const selectedTruth = operationalWikiTruth[selectedWiki] || null
```

```js
!hasSelectedWiki
  ? html`<span></span>`
  : html`<div class="admin-wiki-focus">
      <div><span>Project</span><strong>${wikipediaProjectLabel(selectedWiki)}</strong></div>
      <div><span>Operational state</span><strong>${statusLabels[operationalState(selectedWiki, w)] || operationLabel(operationalState(selectedWiki, w))}</strong></div>
      <div><span>Lifecycle</span><strong>${selectedLifecycle?.refresh || "Not registered"}</strong></div>
      <div><span>Latest available</span><strong>${selectedTruth?.snapshots?.latestAvailable || selectedPlan?.snapshot || "—"}</strong></div>
      <div><span>Candidate</span><strong>${selectedTruth?.snapshots?.candidate || "—"}</strong></div>
      <div><span>Published / cutoff</span><strong>${selectedTruth?.snapshots?.published || "—"} / ${selectedTruth?.snapshots?.cutoff || "—"}</strong></div>
    </div>
    ${!selectedLifecycle ? html`<div class="warning"><strong>Processing is blocked.</strong> ${selectedWiki} has a source plan but is not registered in the lifecycle. Add it as a publication-invisible qualification project before continuing.</div>` : ""}
    ${selectedFleetWork ? html`<div class="admin-run-evidence">
      <strong>Fleet ${operationLabel(selectedFleetWork.state)}</strong>
      <span>${selectedFleetWork.workerId || selectedFleetWork.resourceClass || "waiting for worker"} · snapshot ${selectedFleetWork.snapshot || "unknown"}${selectedFleetWork.heartbeatAt ? ` · heartbeat ${relativeTime(selectedFleetWork.heartbeatAt)}` : ""}</span>
    </div>` : ""}`
```

### Raw Dumps

```js
!hasSelectedWiki
  ? html`<div class="warning">No wiki is available yet. Start a pipeline run to populate this section.</div>`
  : w.raw.files > 0
  ? html`<p><strong>${w.raw.files}</strong> dump files, <strong>${w.raw.size}</strong> total · dump version <code>${w.raw.version}</code>
    ${apiStatus && selectedLifecycle ? html` · <button class="admin-btn refetch small" title=${actionTooltipWithApi("fetch", apiStatus)} onclick=${() => { if(confirm("Prepare missing history sources for " + selectedWiki + " one at a time? Validated sources will be reused.")) runCommand("fetch", {wiki: selectedWiki, version: preferredSnapshotVersion()}) }}>prepare missing</button>` : ""}
    </p>
    ${Inputs.table(w.raw.details.map(d => ({file: d.name, size: d.size, downloaded: d.date})), {
      header: {file: "File", size: "Size", downloaded: "Downloaded"},
      sort: "file", rows: 15
    })}`
  : w.snapshot?.ready
  ? html`<p>The raw transport files were cleaned after validating snapshot <code>${w.snapshot.version}</code>.
      The immutable ingest generation remains ready with <strong>${w.ingest?.rows || 0}</strong> rows.</p>`
  : html`<div class="warning">No raw dumps or validated snapshot found for <strong>${selectedWiki}</strong>.</div>
    ${apiStatus && selectedLifecycle
      ? html`<button class="admin-btn primary" title=${actionTooltipWithApi("fetch", apiStatus)} onclick=${() => runCommand("fetch", {wiki: selectedWiki, version: preferredSnapshotVersion()})}>Prepare history sources</button>`
      : html`<pre class="admin-cmd">cd ${currentManifest.data_dir}/.. && ${runnerCommand()} ${cliFlags(currentManifest)} --run-id manual-source-window prepare-source ${selectedWiki} --source-window-size 1</pre>`
    }`
```

### Patrol Data

```js
!hasSelectedWiki
  ? html`<span></span>`
  : (w.patrol?.xml || w.patrol?.events || w.patrol?.rights || w.patrol?.groups || w.patrol?.metric_ready)
  ? html`<p><strong>${Number(w.patrol?.xml || 0) + Number(w.patrol?.events || 0) + Number(w.patrol?.rights || 0) + Number(w.patrol?.groups || 0)}/4</strong> patrol source artifacts ready${
      w.patrol?.metric_ready ? html` — <span style="color:#2e7d32">patrol metric computed</span>` : html` — <span style="color:#8e24aa">patrol metric missing</span>`
    }</p>
    <ul>
      <li>logging XML: ${w.patrol?.xml ? "ready" : "missing"}</li>
      <li>patrol events parquet: ${w.patrol?.events ? "ready" : "missing"}</li>
      <li>rights parquet: ${w.patrol?.rights ? "ready" : "missing"}</li>
      <li>autopatrol groups: ${w.patrol?.groups ? "ready" : "missing"}</li>
    </ul>`
  : html`<div class="warning">No patrol data found for <strong>${selectedWiki}</strong>.</div>
    ${apiStatus && selectedLifecycle
      ? html`<button class="admin-btn" title=${actionTooltipWithApi("patrol-fetch", apiStatus)} onclick=${() => runCommand("patrol-fetch", selectedWiki)}>Fetch patrol data</button>`
      : html`<pre class="admin-cmd">cd ${currentManifest.data_dir}/.. && ${runnerCommand()} ${cliFlags(currentManifest)} patrol-fetch ${selectedWiki}</pre>`
    }`
```

### Parquet Ingestion

```js
!hasSelectedWiki
  ? html`<span></span>`
  : w.parquet.done > 0
  ? html`<p><strong>${w.parquet.done}/${w.parquet.total}</strong> files converted, <strong>${w.parquet.size}</strong> total${
      w.parquet.in_progress > 0 ? html` — <span style="color:orange">ingesting (${w.parquet.in_progress} in progress)</span>` : ""
    }${w.parquet.missing.length > 0 ? html` — <span style="color:tomato">${w.parquet.missing.length} missing</span>` : ""
    }${apiStatus && selectedLifecycle && w.parquet.missing.length > 0 ? html` · <button class="admin-btn small" title=${actionTooltipWithApi("ingest", apiStatus)} onclick=${() => runCommand("ingest", selectedWiki)}>ingest missing</button>` : ""}
    </p>
    ${w.parquet.missing.length > 0
      ? html`<details><summary>Missing files</summary><ul>${w.parquet.missing.map(f => html`<li><code>${f}</code></li>`)}</ul></details>`
      : ""
    }`
  : html`<div class="warning">No ingested data for <strong>${selectedWiki}</strong>.</div>
    ${apiStatus && selectedLifecycle
      ? html`<button class="admin-btn" title=${actionTooltipWithApi("ingest", apiStatus)} onclick=${() => runCommand("ingest", selectedWiki)}>Ingest ${selectedWiki}</button>`
      : html`<pre class="admin-cmd">cd ${currentManifest.data_dir}/.. && ${runnerCommand()} ${cliFlags(currentManifest)} ingest ${selectedWiki}</pre>`
    }`
```

### Computed Metrics

```js
!hasSelectedWiki
  ? html`<span></span>`
  : selectedTruth?.metrics?.details?.length
  ? html`${Inputs.table(selectedTruth.metrics.details.map(metric => ({
      metric: metric.id,
      family: metric.family,
      candidate: metric.candidateReady ? "Ready" : "Missing",
      published: metric.publishedReady ? "Verified" : "Missing",
      rows: metric.publishedRows == null ? "—" : formatCount(metric.publishedRows),
      range: metric.minimumDate && metric.maximumDate ? `${metric.minimumDate} – ${metric.maximumDate}` : "—",
      algorithm: metric.algorithmVersion
    })), {
      header: {metric: "Metric", family: "Family", candidate: "Candidate", published: "Published", rows: "Rows", range: "Date range", algorithm: "Algorithm"},
      sort: "metric"
    })}
    ${apiStatus && selectedLifecycle ? html`<button class="admin-btn small" title=${actionTooltipWithApi("compute", apiStatus)} onclick=${() => runCommand("compute", selectedWiki)}>recompute</button>` : ""}`
  : html`<div class="warning">No metrics computed for <strong>${selectedWiki}</strong>.</div>
    ${apiStatus && selectedLifecycle
      ? html`<button class="admin-btn" title=${actionTooltipWithApi("compute", apiStatus)} onclick=${() => runCommand("compute", selectedWiki)}>Compute ${selectedWiki}</button>`
      : html`<pre class="admin-cmd">cd ${currentManifest.data_dir}/.. && ${runnerCommand()} ${cliFlags(currentManifest)} compute ${selectedWiki}</pre>`
    }`
```

### Site Data Files

```js
!hasSelectedWiki
  ? html`<span></span>`
  : w.dashboard.length > 0
  ? html`${Inputs.table(w.dashboard.map(m => ({metric: m.name, size: m.size_kb + " KB"})), {
      header: {metric: "Metric file", size: "Size"}, sort: "metric"
    })}
    ${apiStatus ? html`<button class="admin-btn small" title=${actionTooltipWithApi("merge", apiStatus)} onclick=${() => runCommand("merge")}>regenerate merged artifacts</button>` : ""}`
  : html`<div class="warning">No site data found for <strong>${selectedWiki}</strong>.</div>
    ${apiStatus
      ? html`<button class="admin-btn" title=${actionTooltipWithApi("merge", apiStatus)} onclick=${() => runCommand("merge")}>Regenerate merged artifacts</button>`
      : html`<pre class="admin-cmd">cd ${currentManifest.data_dir}/.. && ${runnerCommand()} ${cliFlags(currentManifest)} merge</pre>`
    }`
```

</div>

<!-- ── Merged site data files ─────────────────────────────── -->

<div class="chart-section" data-admin-view="quality">

## Merged Site Data Files

<div class="note">Combined parquet files served to the browser. These are the final site data files the frontend reads.</div>

```js
Array.isArray(currentManifest.merged) && currentManifest.merged.length > 0
  ? Inputs.table(currentManifest.merged.map(f => ({metric: f.name, size: f.size_kb + " KB"})), {
      header: {metric: "Metric", size: "Size"}, sort: "metric"
    })
  : html`<div class="warning">No merged files.</div>`
```

</div>

<style>
.admin-page-intro { max-width: 64ch; margin-top: -0.35rem; color: var(--theme-foreground-muted); font-size: 0.96rem; line-height: 1.55; }
.admin-view-navigation {
  position: sticky;
  top: 0;
  z-index: 8;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  margin: 1.1rem 0 0.8rem;
  padding: 0.24rem;
  border: 1px solid var(--theme-foreground-faintest);
  border-radius: 0.55rem;
  background: color-mix(in srgb, var(--theme-background) 94%, #315b8a 6%);
  box-shadow: 0 0.35rem 1rem color-mix(in srgb, var(--theme-foreground) 8%, transparent);
}
.admin-view-navigation button {
  min-height: 2.55rem;
  border: 0;
  border-radius: 0.35rem;
  color: var(--theme-foreground-muted);
  background: transparent;
  font: inherit;
  font-size: 0.82rem;
  font-weight: 700;
  cursor: pointer;
}
.admin-view-navigation button[aria-selected="true"] {
  color: var(--theme-foreground);
  background: var(--theme-background);
  box-shadow: 0 1px 0.35rem color-mix(in srgb, var(--theme-foreground) 10%, transparent);
}
.admin-view-navigation button:focus-visible,
.admin-operation-receipts button:focus-visible {
  outline: 3px solid color-mix(in srgb, #315b8a 70%, white 30%);
  outline-offset: 2px;
}
[data-admin-view][hidden] { display: none !important; }
.admin-operation-receipts {
  margin: 0 0 1rem;
  border: 1px solid var(--theme-foreground-faintest);
  border-left: 4px solid #315b8a;
  background: var(--theme-background);
}
.admin-operation-receipts > header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 1rem;
  padding: 0.7rem 0.85rem;
  border-bottom: 1px solid var(--theme-foreground-faintest);
}
.admin-operation-receipts h2 { margin: 0; font-size: 0.88rem; }
.admin-operation-receipts header span,
.admin-operation-receipts.empty span { display: block; color: var(--theme-foreground-muted); font-size: 0.7rem; }
.admin-operation-receipts.empty { display: flex; gap: 0.45rem; padding: 0.62rem 0.8rem; border-left-color: var(--theme-foreground-faintest); font-size: 0.72rem; }
.admin-operation-receipt-list { max-height: 15rem; overflow-y: auto; }
.admin-operation-receipt {
  display: grid;
  grid-template-columns: 6.25rem minmax(0, 1fr) auto;
  gap: 0.75rem;
  align-items: start;
  padding: 0.62rem 0.8rem;
  border-top: 1px solid var(--theme-foreground-faintest);
  font-size: 0.72rem;
}
.admin-operation-receipt:first-child { border-top: 0; }
.admin-operation-receipt-state { font-weight: 750; }
.admin-operation-receipt.active .admin-operation-receipt-state { color: #315b8a; }
.admin-operation-receipt.waiting .admin-operation-receipt-state { color: #6956a1; }
.admin-operation-receipt.success .admin-operation-receipt-state { color: #2e7d32; }
.admin-operation-receipt.danger .admin-operation-receipt-state { color: #c62828; }
.admin-operation-receipt > div { display: grid; gap: 0.1rem; }
.admin-operation-receipt > div span,
.admin-operation-receipt time { color: var(--theme-foreground-muted); }
.admin-quality-ledger { border-block: 1px solid var(--theme-foreground-faintest); }
.admin-quality-summary {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  border-bottom: 1px solid var(--theme-foreground-faintest);
}
.admin-quality-summary > div {
  display: flex;
  align-items: baseline;
  gap: 0.45rem;
  padding: 0.75rem 0.85rem;
  border-right: 1px solid var(--theme-foreground-faintest);
}
.admin-quality-summary > div:last-child { border-right: 0; }
.admin-quality-summary strong { font-size: 1.15rem; }
.admin-quality-summary span { color: var(--theme-foreground-muted); font-size: 0.72rem; }
.admin-quality-summary .warning strong { color: #b26a00; }
.admin-quality-summary .healthy strong { color: #2e7d32; }
.admin-quality-wiki { border-bottom: 1px solid var(--theme-foreground-faintest); }
.admin-quality-wiki:last-child { border-bottom: 0; }
.admin-quality-wiki > summary {
  display: grid;
  grid-template-columns: minmax(12rem, 1fr) auto;
  align-items: center;
  gap: 1rem;
  padding: 0.8rem 0.25rem;
  cursor: pointer;
  list-style: none;
}
.admin-quality-wiki > summary::-webkit-details-marker { display: none; }
.admin-quality-wiki > summary::before {
  content: "+";
  grid-column: 1;
  grid-row: 1;
  width: 1.25rem;
  color: var(--theme-foreground-muted);
  font-size: 1.05rem;
}
.admin-quality-wiki[open] > summary::before { content: "−"; }
.admin-quality-wiki-name {
  grid-column: 1;
  grid-row: 1;
  display: flex;
  align-items: baseline;
  gap: 0.7rem;
  padding-left: 1.65rem;
}
.admin-quality-wiki-name strong { font-size: 0.92rem; }
.admin-quality-wiki-name small,
.admin-quality-counts small { color: var(--theme-foreground-muted); }
.admin-quality-counts { display: flex; align-items: center; gap: 0.45rem; }
.admin-quality-counts b { border-radius: 999px; padding: 0.14rem 0.45rem; font-size: 0.66rem; }
.admin-quality-counts .critical { color: #b71c1c; background: color-mix(in srgb, #c62828 11%, transparent); }
.admin-quality-counts .warning { color: #9b5c00; background: color-mix(in srgb, #f57f17 12%, transparent); }
.admin-quality-counts .healthy { color: #246b2a; background: color-mix(in srgb, #2e7d32 10%, transparent); }
.admin-quality-alerts {
  display: grid;
  gap: 1px;
  margin: 0 0 0.8rem 1.65rem;
  background: var(--theme-foreground-faintest);
  border-left: 3px solid #f57f17;
}
.admin-quality-alerts > div {
  display: grid;
  grid-template-columns: minmax(8rem, 0.25fr) 1fr;
  gap: 0.7rem;
  padding: 0.5rem 0.65rem;
  background: var(--theme-background);
  font-size: 0.74rem;
}
.admin-quality-alerts > div.critical { border-left: 3px solid #c62828; }
.admin-quality-signal-strip {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  margin: 0 0 0.85rem 1.65rem;
  border: 1px solid var(--theme-foreground-faintest);
}
.admin-quality-signal-strip > div {
  display: grid;
  gap: 0.08rem;
  padding: 0.55rem 0.65rem;
  border-right: 1px solid var(--theme-foreground-faintest);
  border-bottom: 1px solid var(--theme-foreground-faintest);
}
.admin-quality-signal-strip > div:nth-child(3n) { border-right: 0; }
.admin-quality-signal-strip span,
.admin-quality-signal-strip small { color: var(--theme-foreground-muted); font-size: 0.67rem; }
.admin-quality-signal-strip strong { font-size: 0.76rem; }
.admin-quality-signal-strip .warning strong { color: #9b5c00; }
.admin-quality-signal-strip .critical strong { color: #b71c1c; }
.admin-quality-table-wrap { overflow-x: auto; margin-left: 1.65rem; padding-bottom: 0.9rem; }
.admin-quality-table { width: 100%; border-collapse: collapse; font-size: 0.72rem; }
.admin-quality-table th,
.admin-quality-table td { border-top: 1px solid var(--theme-foreground-faintest); padding: 0.62rem; vertical-align: top; text-align: left; }
.admin-quality-table thead th { color: var(--theme-foreground-muted); font-weight: 600; }
.admin-quality-table tbody th { width: 15%; border-left: 3px solid #2e7d32; }
.admin-quality-table tr.warning > th { border-left-color: #f57f17; }
.admin-quality-table tr.critical > th { border-left-color: #c62828; }
.admin-quality-table tbody th span,
.admin-quality-table tbody th small { display: block; color: var(--theme-foreground-muted); font-weight: 400; margin-top: 0.12rem; }
.admin-quality-evidence { display: grid; gap: 0.16rem; min-width: 13rem; }
.admin-quality-evidence > div { display: flex; gap: 0.35rem; align-items: baseline; }
.admin-quality-evidence span,
.admin-quality-evidence code { color: var(--theme-foreground-muted); font-size: 0.66rem; }
.admin-quality-evidence .pass { color: #2e7d32; }
.admin-quality-evidence .fail,
.admin-quality-invalid { color: #c62828; font-weight: 700; }
.admin-quality-empty { color: var(--theme-foreground-muted); }
.admin-quality-change { display: grid; gap: 0.18rem; min-width: 8rem; }
.admin-quality-change span,
.admin-quality-change small { color: var(--theme-foreground-muted); }
.admin-pipeline-board {
  display: grid;
  gap: 1.15rem;
}
.admin-control-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 0.65rem;
  align-items: center;
  margin: 0.35rem 0 0.85rem;
}
.admin-control-chip {
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--theme-foreground-faintest) 80%, transparent);
  background: color-mix(in srgb, var(--theme-background) 92%, white 8%);
  padding: 0.45rem 0.72rem;
  display: flex;
  align-items: center;
  gap: 0.55rem;
}
.admin-control-chip strong {
  font-size: 0.82rem;
}
.admin-control-chip small {
  color: var(--theme-foreground-muted);
  font-size: 0.68rem;
}
.admin-publication-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  padding: 0.8rem 0;
}
.admin-inline-advanced summary {
  cursor: pointer;
  color: var(--theme-foreground-muted);
  font-size: 0.72rem;
  font-weight: 700;
}
.admin-inline-advanced[open] {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.admin-control-chip.online {
  border-color: color-mix(in srgb, #2e7d32 30%, transparent);
}
.admin-control-chip.offline {
  border-color: color-mix(in srgb, #c62828 28%, transparent);
}
.admin-control-chip.running {
  border-color: color-mix(in srgb, #1565c0 34%, transparent);
}
.admin-control-dot {
  width: 0.6rem;
  height: 0.6rem;
  border-radius: 999px;
  background: #2e7d32;
  box-shadow: 0 0 0 0.2rem color-mix(in srgb, #2e7d32 14%, transparent);
}
.admin-control-chip.offline .admin-control-dot {
  background: #c62828;
  box-shadow: 0 0 0 0.2rem color-mix(in srgb, #c62828 14%, transparent);
}
.admin-control-label {
  font-size: 0.68rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--theme-foreground-muted);
}
.admin-pipeline-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 0.55rem;
  align-items: center;
}
.admin-summary-card {
  border: 1px solid color-mix(in srgb, var(--theme-foreground-faintest) 70%, transparent);
  border-radius: 14px;
  padding: 0.85rem 0.95rem;
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--theme-background) 96%, white 4%), var(--theme-background));
  display: grid;
  gap: 0.2rem;
  min-height: 84px;
}
.admin-summary-card.compact {
  min-height: 0;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.42rem 0.7rem;
  border-radius: 999px;
  background: color-mix(in srgb, var(--theme-background) 94%, white 6%);
}
.admin-summary-primary {
  background:
    radial-gradient(circle at top right, color-mix(in srgb, #1565c0 16%, transparent), transparent 42%),
    linear-gradient(180deg, color-mix(in srgb, var(--theme-background) 96%, white 4%), var(--theme-background));
}
.admin-summary-primary.compact {
  background:
    radial-gradient(circle at top right, color-mix(in srgb, #1565c0 12%, transparent), transparent 48%),
    color-mix(in srgb, var(--theme-background) 93%, white 7%);
}
.admin-summary-card strong {
  font-size: 1.6rem;
  line-height: 1;
}
.admin-summary-card.compact strong {
  font-size: 0.95rem;
}
.admin-summary-label {
  color: var(--theme-foreground-muted);
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.admin-summary-card.compact .admin-summary-label {
  font-size: 0.68rem;
}
.admin-summary-meta {
  color: var(--theme-foreground-muted);
  font-size: 0.75rem;
}
.admin-summary-card.compact .admin-summary-meta {
  font-size: 0.72rem;
}
.admin-summary-dot {
  width: 0.55rem;
  height: 0.55rem;
  border-radius: 999px;
  display: inline-block;
  margin-bottom: 0.2rem;
}
.admin-summary-card.compact .admin-summary-dot {
  margin-bottom: 0;
  width: 0.45rem;
  height: 0.45rem;
}
.admin-pipeline-cards {
  display: grid;
  gap: 0.7rem;
}
.pipeline-card {
  border: 1px solid color-mix(in srgb, var(--theme-foreground-faintest) 85%, transparent);
  border-radius: 18px;
  padding: 0.82rem 0.9rem 0.85rem;
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--theme-background) 97%, white 3%), var(--theme-background));
  box-shadow: 0 14px 34px color-mix(in srgb, var(--theme-foreground-faintest) 28%, transparent);
  display: grid;
  gap: 0.6rem;
  position: relative;
  overflow: hidden;
}
.pipeline-card::before {
  content: "";
  position: absolute;
  inset: 0 auto auto 0;
  width: 100%;
  height: 4px;
  background: color-mix(in srgb, var(--theme-foreground-faintest) 90%, transparent);
}
.pipeline-card.running {
  border-color: color-mix(in srgb, #1565c0 45%, var(--theme-foreground-faintest));
  box-shadow: 0 16px 40px color-mix(in srgb, #1565c0 14%, transparent);
}
.pipeline-card.running::before,
.pipeline-card.status-running::before {
  background: linear-gradient(90deg, #1565c0, #42a5f5);
}
.pipeline-card.status-complete::before {
  background: linear-gradient(90deg, #2e7d32, #66bb6a);
}
.pipeline-card.status-needs_fetch::before {
  background: linear-gradient(90deg, #c62828, #ef5350);
}
.pipeline-card.status-needs_patrol_fetch::before {
  background: linear-gradient(90deg, #6a1b9a, #ab47bc);
}
.pipeline-card.status-needs_ingest::before {
  background: linear-gradient(90deg, #e65100, #fb8c00);
}
.pipeline-card.status-needs_compute::before {
  background: linear-gradient(90deg, #f57f17, #ffca28);
}
.pipeline-card.status-needs_patrol_compute::before {
  background: linear-gradient(90deg, #8e24aa, #ce93d8);
}
.pipeline-card.status-needs_merge::before {
  background: linear-gradient(90deg, #1565c0, #64b5f6);
}
.pipeline-card-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 0.8rem;
  flex-wrap: wrap;
}
.pipeline-card-title {
  display: grid;
  gap: 0.1rem;
  min-width: 0;
}
.pipeline-card-heading {
  display: flex;
  gap: 0.45rem;
  align-items: center;
  flex-wrap: wrap;
}
.pipeline-card-heading strong {
  font-size: 1rem;
}
.pipeline-ghost-badge {
  border-radius: 999px;
  padding: 0.14rem 0.45rem;
  background: color-mix(in srgb, #6a1b9a 12%, transparent);
  color: #6a1b9a;
  font-size: 0.68rem;
  font-weight: 600;
}
.pipeline-inline-meta {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 0.12rem 0.42rem;
  border: 1px solid color-mix(in srgb, var(--theme-foreground-faintest) 72%, transparent);
  color: var(--theme-foreground-muted);
  font-size: 0.68rem;
  line-height: 1.1;
  white-space: nowrap;
}
.pipeline-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}
.pipeline-card-meta span {
  border-radius: 999px;
  padding: 0.16rem 0.48rem;
  background: color-mix(in srgb, var(--theme-foreground-faintest) 65%, transparent);
  color: var(--theme-foreground-muted);
  font-size: 0.72rem;
}
.pipeline-card-meta.compact span {
  background: none;
  border: 1px solid color-mix(in srgb, var(--theme-foreground-faintest) 72%, transparent);
}
.pipeline-card-actions {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex-wrap: wrap;
}
.pipeline-stage-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 0.45rem;
}
.pipeline-stage {
  border-radius: 12px;
  padding: 0.42rem 0.5rem;
  display: grid;
  gap: 0.08rem;
  min-height: 52px;
  border: 1px solid transparent;
  position: relative;
  overflow: hidden;
}
.pipeline-stage::after {
  content: "";
  position: absolute;
  top: 0.65rem;
  right: 0.7rem;
  width: 0.42rem;
  height: 0.42rem;
  border-radius: 999px;
  background: currentColor;
  opacity: 0.4;
}
.pipeline-stage-label {
  font-size: 0.64rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--theme-foreground-muted);
}
.pipeline-stage strong {
  font-size: 0.74rem;
  line-height: 1.15;
}
.pipeline-stage-action {
  justify-self: start;
  margin-top: 0.12rem;
  border: 0;
  border-radius: 999px;
  padding: 0.12rem 0.42rem;
  font-size: 0.62rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  cursor: pointer;
  color: inherit;
  background: color-mix(in srgb, currentColor 10%, transparent);
}
.pipeline-stage-action:hover {
  background: color-mix(in srgb, currentColor 16%, transparent);
}
.pipeline-stage.done {
  background: color-mix(in srgb, #2e7d32 10%, transparent);
  border-color: color-mix(in srgb, #2e7d32 35%, transparent);
  color: #1f5b26;
}
.pipeline-stage.active {
  background: color-mix(in srgb, #1565c0 11%, transparent);
  border-color: color-mix(in srgb, #1565c0 45%, transparent);
  color: #0f5fa8;
}
.pipeline-stage.todo {
  background: color-mix(in srgb, #f57f17 11%, transparent);
  border-color: color-mix(in srgb, #f57f17 35%, transparent);
  color: #a65500;
}
.pipeline-stage.blocked {
  background: color-mix(in srgb, var(--theme-foreground-faintest) 80%, transparent);
  border-color: color-mix(in srgb, var(--theme-foreground-faintest) 95%, transparent);
  opacity: 0.78;
  color: var(--theme-foreground-muted);
}
.pipeline-live-panel {
  border-top: 1px solid var(--theme-foreground-faintest);
  padding-top: 0.65rem;
}
.admin-empty-state {
  padding: 0.9rem 1rem;
  color: var(--theme-foreground-muted);
}
.admin-badge {
  display: inline-block;
  color: white;
  padding: 0.12rem 0.44rem;
  border-radius: 999px;
  font-size: 0.68rem;
  font-weight: 600;
  text-align: center;
}
.admin-btn {
  display: inline-block;
  padding: 0.3rem 0.68rem;
  border: 1px solid var(--theme-foreground-faintest);
  border-radius: 999px;
  background: color-mix(in srgb, var(--theme-background) 92%, white 8%);
  color: var(--theme-foreground);
  font-size: 0.74rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: transform 140ms ease, background 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
}
.admin-btn:hover {
  background: color-mix(in srgb, var(--theme-background) 85%, white 15%);
  border-color: color-mix(in srgb, #0f5fa8 22%, var(--theme-foreground-faintest));
  transform: translateY(-1px);
}
.admin-btn.primary {
  background: linear-gradient(135deg, #1565c0, #1976d2);
  color: white;
  border-color: #1565c0;
  box-shadow: 0 10px 22px color-mix(in srgb, #1565c0 24%, transparent);
}
.admin-btn.primary:hover { background: linear-gradient(135deg, #0d47a1, #1565c0); }
.admin-btn.refetch {
  background: #fff3e0;
  border-color: #e65100;
  color: #e65100;
}
.admin-btn.refetch:hover { background: #ffe0b2; }
.admin-btn.danger {
  background: #fdecea;
  border-color: #c62828;
  color: #c62828;
}
.admin-btn.danger:hover { background: #f9d6d2; }
.admin-btn.small { font-size: 0.75rem; padding: 0.2rem 0.5rem; }
.admin-approval-dialog {
  width: min(42rem, calc(100vw - 2rem));
  max-height: min(48rem, calc(100vh - 2rem));
  padding: 0;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, #315b8a 30%, var(--theme-foreground-faintest));
  border-radius: 0.7rem;
  background: var(--theme-background);
  color: var(--theme-foreground);
  box-shadow: 0 1.5rem 5rem color-mix(in srgb, #12263a 38%, transparent);
}
.admin-approval-dialog::backdrop {
  background: color-mix(in srgb, #12263a 58%, transparent);
  backdrop-filter: blur(2px);
}
.admin-approval-sheet { display: grid; margin: 0; max-height: inherit; overflow-y: auto; }
.admin-approval-sheet > header {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  align-items: start;
  padding: 1.1rem 1.25rem 0.95rem;
  border-bottom: 1px solid var(--theme-foreground-faintest);
  background: color-mix(in srgb, var(--theme-background) 94%, #315b8a 6%);
}
.admin-approval-sheet > header > div { display: grid; gap: 0.18rem; }
.admin-approval-sheet > header span { color: var(--theme-foreground-muted); font-size: 0.68rem; font-weight: 650; }
.admin-approval-sheet > header h2 { margin: 0; max-width: 30rem; font-size: 1.12rem; line-height: 1.3; }
.admin-approval-lock {
  flex: none;
  padding: 0.2rem 0.48rem;
  border: 1px solid color-mix(in srgb, #315b8a 35%, var(--theme-foreground-faintest));
  border-radius: 999px;
  color: #315b8a !important;
  background: color-mix(in srgb, #315b8a 7%, var(--theme-background));
}
.admin-approval-summary { margin: 0; padding: 1rem 1.25rem 0.8rem; max-width: 70ch; font-size: 0.82rem; line-height: 1.55; }
.admin-approval-facts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  margin: 0 1.25rem;
  border-block: 1px solid var(--theme-foreground-faintest);
}
.admin-approval-facts > div { min-width: 0; padding: 0.62rem 0.7rem; }
.admin-approval-facts > div:nth-child(even) { border-left: 1px solid var(--theme-foreground-faintest); }
.admin-approval-facts > div:nth-child(n+3) { border-top: 1px solid var(--theme-foreground-faintest); }
.admin-approval-facts dt { color: var(--theme-foreground-muted); font-size: 0.62rem; }
.admin-approval-facts dd { margin: 0.12rem 0 0; overflow-wrap: anywhere; font-size: 0.72rem; font-weight: 700; }
.admin-approval-token { display: grid; gap: 0.5rem; padding: 0.95rem 1.25rem 0.75rem; font-size: 0.74rem; }
.admin-approval-token code { padding: 0.12rem 0.3rem; border-radius: 0.2rem; background: color-mix(in srgb, #d98c2f 12%, var(--theme-background)); color: var(--theme-foreground); }
.admin-approval-token input {
  box-sizing: border-box;
  width: 100%;
  min-height: 2.7rem;
  padding: 0.55rem 0.7rem;
  border: 2px solid color-mix(in srgb, #d98c2f 52%, var(--theme-foreground-faintest));
  border-radius: 0.38rem;
  background: var(--theme-background);
  color: var(--theme-foreground);
  font: 0.82rem var(--monospace);
}
.admin-approval-token input:focus { outline: 3px solid color-mix(in srgb, #315b8a 28%, transparent); border-color: #315b8a; }
.admin-approval-status {
  display: grid;
  grid-template-columns: 0.7rem minmax(0, 1fr);
  gap: 0.65rem;
  align-items: start;
  margin: 0 1.25rem 1rem;
  padding: 0.7rem 0.8rem;
  border-left: 3px solid #d98c2f;
  background: color-mix(in srgb, #d98c2f 7%, var(--theme-background));
}
.admin-approval-status i { width: 0.55rem; height: 0.55rem; margin-top: 0.18rem; border-radius: 50%; background: #d98c2f; }
.admin-approval-status > div { display: grid; gap: 0.12rem; }
.admin-approval-status strong { font-size: 0.75rem; }
.admin-approval-status span { color: var(--theme-foreground-muted); font-size: 0.68rem; line-height: 1.45; }
.admin-approval-status.submitting { border-left-color: #315b8a; background: color-mix(in srgb, #315b8a 7%, var(--theme-background)); }
.admin-approval-status.submitting i { background: transparent; border: 2px solid color-mix(in srgb, #315b8a 25%, transparent); border-top-color: #315b8a; animation: admin-approval-spin 700ms linear infinite; }
.admin-approval-status.success { border-left-color: #2e7d32; background: color-mix(in srgb, #2e7d32 8%, var(--theme-background)); }
.admin-approval-status.success i { background: #2e7d32; box-shadow: inset 0 0 0 2px color-mix(in srgb, white 85%, transparent); }
.admin-approval-status.failed { border-left-color: #c62828; background: color-mix(in srgb, #c62828 7%, var(--theme-background)); }
.admin-approval-status.failed i { background: #c62828; }
.admin-approval-sheet > footer { display: flex; justify-content: flex-end; gap: 0.55rem; padding: 0.85rem 1.25rem; border-top: 1px solid var(--theme-foreground-faintest); }
@keyframes admin-approval-spin { to { transform: rotate(360deg); } }
[data-theme="dark"] .admin-btn.refetch {
  background: #3e2723;
  color: #ff9800;
}
[data-theme="dark"] .admin-btn.danger {
  background: #4e1b1b;
  color: #ffb4ab;
}
[data-theme="dark"] .admin-approval-lock { color: #9cc7ef !important; }
[data-theme="dark"] .pipeline-ghost-badge {
  color: #e1bee7;
  background: color-mix(in srgb, #6a1b9a 35%, transparent);
}
[data-theme="dark"] .pipeline-inline-meta {
  border-color: color-mix(in srgb, var(--theme-foreground-faintest) 78%, transparent);
}
[data-theme="dark"] .pipeline-stage.done {
  color: #a5d6a7;
}
[data-theme="dark"] .pipeline-stage.active {
  color: #90caf9;
}
[data-theme="dark"] .pipeline-stage.todo {
  color: #ffcc80;
}
.admin-fetch-actions {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  flex-wrap: wrap;
}
.admin-project-picker {
  position: relative;
  min-width: min(34rem, 100%);
  flex: 1 1 28rem;
}
.admin-project-picker label,
.admin-project-picker .inputs-3a86ea {
  width: 100%;
}
.admin-project-picker-tip {
  margin-top: 0.25rem;
  font-size: 0.74rem;
  color: var(--theme-foreground-muted);
}
.admin-wiki-combobox {
  cursor: text;
}
.admin-project-picker-menu {
  position: absolute;
  z-index: 20;
  top: calc(100% + 0.45rem);
  left: 0;
  right: 0;
  max-height: 18rem;
  overflow-y: auto;
  padding: 0.35rem;
  border: 1px solid var(--theme-foreground-faintest);
  border-radius: 0.7rem;
  background: color-mix(in srgb, var(--theme-background) 94%, white 6%);
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.12);
  backdrop-filter: blur(10px) saturate(1.1);
}
.admin-project-picker-option {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
  padding: 0.55rem 0.7rem;
  border: 0;
  border-radius: 0.55rem;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.admin-project-picker-option:hover,
.admin-project-picker-option:focus-visible {
  background: color-mix(in srgb, var(--wk-blue) 14%, transparent);
  outline: none;
}
.admin-project-picker-option-label {
  min-width: 0;
  font-size: 0.86rem;
}
.admin-project-picker-option-code {
  flex: 0 0 auto;
  font-size: 0.75rem;
  color: var(--theme-foreground-muted);
}
.admin-project-picker-empty {
  padding: 0.7rem 0.8rem;
  font-size: 0.82rem;
  color: var(--theme-foreground-muted);
}
[data-theme="dark"] .admin-project-picker-menu {
  background: color-mix(in srgb, #171b22 92%, #242b36 8%);
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
}
.admin-maintenance-actions,
.admin-action-group {
  display: flex;
  gap: 0.35rem;
  align-items: center;
  flex-wrap: wrap;
}
.admin-cmd {
  background: var(--theme-foreground-faintest);
  border: 1px solid var(--theme-foreground-faintest);
  border-radius: 4px;
  padding: 0.6rem 0.8rem;
  font-size: 0.85rem;
  overflow-x: auto;
  white-space: pre;
  user-select: all;
  cursor: copy;
}
.warning {
  background: #fff3e0;
  border-left: 4px solid #e65100;
  padding: 0.6rem 1rem;
  border-radius: 0 4px 4px 0;
  margin: 0.5rem 0;
}
[data-theme="dark"] .warning {
  background: #3e2723;
  border-left-color: #ff9800;
}
.admin-job-panel {
  border: 2px solid var(--theme-foreground-faintest);
  border-radius: 6px;
  margin: 1rem 0;
  overflow: hidden;
}
.admin-job-panel.running { border-color: #1565c0; }
.admin-job-panel.success { border-color: #2e7d32; }
.admin-job-panel.failed { border-color: #c62828; }
.admin-job-header {
  padding: 0.5rem 0.8rem;
  display: flex;
  gap: 1rem;
  align-items: center;
  font-size: 0.85rem;
}
.admin-job-panel.running .admin-job-header { background: #e3f2fd; color: #1565c0; }
.admin-job-panel.success .admin-job-header { background: #e8f5e9; color: #2e7d32; }
.admin-job-panel.failed .admin-job-header { background: #fbe9e7; color: #c62828; }
[data-theme="dark"] .admin-job-panel.running .admin-job-header { background: #0d47a1; color: #bbdefb; }
[data-theme="dark"] .admin-job-panel.success .admin-job-header { background: #1b5e20; color: #c8e6c9; }
[data-theme="dark"] .admin-job-panel.failed .admin-job-header { background: #b71c1c; color: #ffcdd2; }
.admin-progress {
  padding: 0.5rem 0.8rem 0.6rem;
  border-bottom: 1px solid var(--theme-foreground-faintest);
}
.admin-progress-info {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.8rem;
  margin-bottom: 0.35rem;
}
.admin-progress-stage {
  font-weight: 700;
  text-transform: uppercase;
  font-size: 0.7rem;
  letter-spacing: 0.05em;
  padding: 0.1rem 0.4rem;
  border-radius: 3px;
  background: var(--theme-foreground-faintest);
}
.admin-progress-detail { flex: 1; color: var(--theme-foreground-muted); }
.admin-progress-pct { font-variant-numeric: tabular-nums; font-weight: 600; }
.admin-progress-track {
  height: 8px;
  background: var(--theme-foreground-faintest);
  border-radius: 4px;
  overflow: hidden;
}
.admin-progress-fill {
  height: 100%;
  border-radius: 4px;
  background: #1565c0;
  transition: width 0.4s ease;
}
.admin-pipeline-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  padding: 0.5rem 0.8rem 0;
}
.admin-badge {
  font-size: 0.72rem;
  padding: 0.15rem 0.5rem;
  border-radius: 999px;
  border: 1px solid transparent;
}
.admin-badge.ok {
  color: #2e7d32;
  background: #e8f5e9;
  border-color: color-mix(in srgb, #2e7d32 30%, transparent);
}
.admin-badge.fail {
  color: #c62828;
  background: #fbe9e7;
  border-color: color-mix(in srgb, #c62828 30%, transparent);
}
[data-theme="dark"] .admin-badge.ok { background: #1b5e20; color: #c8e6c9; }
[data-theme="dark"] .admin-badge.fail { background: #b71c1c; color: #ffcdd2; }
.admin-refresh-panel {
  display: grid;
  gap: 0.75rem;
}
.admin-refresh-history {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.82rem;
}
.admin-refresh-history th, .admin-refresh-history td {
  padding: 0.4rem 0.6rem;
  border-bottom: 1px solid var(--theme-foreground-faintest);
  text-align: left;
}
.admin-job-panel.running .admin-progress-fill {
  background: linear-gradient(90deg, #1565c0 0%, #42a5f5 50%, #1565c0 100%);
  background-size: 200% 100%;
  animation: progress-shimmer 1.5s ease-in-out infinite;
}
@keyframes progress-shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
.admin-log-toggle {
  padding: 0.3rem 0.8rem;
  font-size: 0.75rem;
  cursor: pointer;
  color: var(--theme-foreground-muted);
  user-select: none;
}
.admin-log-toggle:hover { color: var(--theme-foreground); }
.admin-log-button {
  border: 0;
  background: transparent;
  text-align: left;
}
.admin-log-section {
  border-top: 1px solid var(--theme-foreground-faintest);
}
.admin-log-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.3rem 0.8rem;
}
.admin-copy-btn {
  transition: all 0.15s ease;
}
.admin-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.9rem;
  height: 1.9rem;
  padding: 0;
  border: 1px solid var(--theme-foreground-faintest);
  border-radius: 999px;
  background: color-mix(in srgb, var(--theme-background) 88%, white 12%);
  color: var(--theme-foreground-muted);
  cursor: pointer;
}
.admin-icon-btn:hover {
  color: var(--theme-foreground);
  border-color: color-mix(in srgb, var(--theme-foreground-muted) 35%, transparent);
}
.admin-icon-btn svg {
  width: 0.9rem;
  height: 0.9rem;
  fill: currentColor;
}
.admin-copy-btn:active {
  transform: scale(0.95);
}
.admin-job-log {
  max-height: 300px;
  overflow-y: auto;
  padding: 0.6rem 0.8rem;
  margin: 0;
  font-size: 0.8rem;
  background: var(--theme-background-alt, #f8f8f8);
  white-space: pre-wrap;
  word-break: break-all;
}
.admin-job-log-full {
  max-height: none;
}
[data-theme="dark"] .admin-job-log { background: #1a1a1a; }
.admin-command-header {
  --admin-ink: #243347;
  --admin-blue: #315b8a;
  --admin-line: color-mix(in srgb, var(--theme-foreground-faintest) 88%, transparent);
  display: grid;
  grid-template-columns: minmax(13rem, 0.8fr) minmax(28rem, 2fr) auto;
  align-items: stretch;
  border-block: 1px solid var(--admin-line);
  margin: 1rem 0 1.5rem;
  background: color-mix(in srgb, var(--theme-background) 96%, #e8eef5 4%);
}
.admin-command-health {
  display: grid;
  align-content: center;
  gap: 0.12rem;
  padding: 1rem 1.1rem;
  border-left: 5px solid #2e7d32;
}
.admin-command-health.running { border-left-color: #315b8a; background: color-mix(in srgb, #315b8a 5%, transparent); }
.admin-command-health.queued,
.admin-command-health.attention,
.admin-command-health.blocked { border-left-color: #b26a00; }
.admin-command-health.failed,
.admin-command-health.critical { border-left-color: #c13c32; background: color-mix(in srgb, #c13c32 5%, transparent); }
.admin-command-health strong { font-size: 1.05rem; }
.admin-command-health > span:not(.admin-command-kicker) { color: var(--theme-foreground-muted); font-size: 0.78rem; line-height: 1.42; }
.admin-command-health > small { margin-top: 0.28rem; color: var(--theme-foreground); font-size: 0.7rem; line-height: 1.42; }
.admin-command-kicker {
  color: var(--theme-foreground-muted);
  font-size: 0.64rem;
  font-weight: 750;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}
.admin-command-facts {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  min-width: 0;
  margin: 0;
  border-inline: 1px solid var(--admin-line);
}
.admin-command-facts > div { min-width: 0; padding: 0.9rem 1rem; border-left: 1px solid var(--admin-line); }
.admin-command-facts > div:first-child { border-left: 0; }
.admin-command-facts dt,
.admin-wiki-focus span {
  color: var(--theme-foreground-muted);
  font-size: 0.64rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.admin-command-facts dd { margin: 0.3rem 0 0; overflow-wrap: anywhere; font-size: 0.78rem; font-weight: 650; }
.admin-command-facts dd.ok { color: #2e7d32; }
.admin-command-facts dd.bad { color: #c62828; }
.admin-command-facts dd.active { color: #315b8a; }
.admin-command-session { display: grid; align-content: center; gap: 0.2rem; padding: 0.9rem 1rem; font-size: 0.75rem; }
.admin-command-actions {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  padding: 0.7rem 1rem;
  border-top: 1px solid var(--admin-line);
}
.admin-control-room { scroll-margin-top: 5rem; }
.admin-rollout-guide {
  margin: 0 0 1.25rem;
  padding: 1rem;
  border: 1px solid var(--theme-foreground-faintest);
  border-left: 4px solid #315b8a;
  background: color-mix(in srgb, var(--theme-background) 97%, #315b8a 3%);
}
.admin-rollout-guide > header {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.8rem;
}
.admin-rollout-guide > header > div { display: grid; gap: 0.12rem; }
.admin-rollout-guide > header > div > span {
  color: var(--theme-foreground-muted);
  font-size: 0.66rem;
  font-weight: 750;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.admin-rollout-guide h2 { margin: 0; font-size: 1.1rem; }
.admin-rollout-guide > header > p { max-width: 46ch; margin: 0; color: var(--theme-foreground-muted); font-size: 0.74rem; line-height: 1.45; }
.admin-rollout-steps {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.55rem;
  margin: 0;
  padding: 0;
  list-style: none;
}
.admin-rollout-steps > li {
  display: grid;
  grid-template-columns: 1.55rem minmax(0, 1fr);
  gap: 0.45rem 0.55rem;
  align-content: start;
  padding: 0.75rem;
  border: 1px solid var(--theme-foreground-faintest);
  background: var(--theme-background);
}
.admin-rollout-number {
  display: grid;
  place-items: center;
  width: 1.45rem;
  height: 1.45rem;
  border-radius: 50%;
  color: var(--theme-background);
  background: #315b8a;
  font-size: 0.72rem;
  font-weight: 750;
}
.admin-rollout-steps > li > div { display: grid; gap: 0.2rem; }
.admin-rollout-steps strong { font-size: 0.78rem; }
.admin-rollout-steps > li > div > span { color: var(--theme-foreground-muted); font-size: 0.69rem; line-height: 1.45; }
.admin-rollout-steps .admin-btn { grid-column: 2; justify-self: start; min-height: 2.3rem; }
.admin-sign-in-link { color: #315b8a; font-weight: 700; }
.admin-control-grid {
  display: grid;
  grid-template-columns: minmax(17rem, 0.85fr) minmax(24rem, 1.45fr);
  border-block: 1px solid var(--theme-foreground-faintest);
}
.admin-control-grid > section { min-width: 0; padding: 1rem; }
.admin-control-grid > section + section { border-left: 1px solid var(--theme-foreground-faintest); }
.admin-control-grid section > header {
  display: flex;
  align-items: start;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.9rem;
}
.admin-control-grid section > header > div { display: grid; gap: 0.12rem; }
.admin-control-grid section > header span {
  color: var(--theme-foreground-muted);
  font-size: 0.66rem;
  font-weight: 750;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.admin-control-grid h3 { margin: 0; font-size: 1.05rem; }
.admin-text-action {
  min-height: 2.2rem;
  padding: 0;
  border: 0;
  background: transparent;
  color: #315b8a;
  font: inherit;
  font-size: 0.72rem;
  font-weight: 700;
  cursor: pointer;
}
.admin-text-action:focus-visible { outline: 2px solid #315b8a; outline-offset: 3px; }
.admin-idle-explanation,
.admin-empty-decision {
  display: grid;
  gap: 0.22rem;
  margin-bottom: 0.9rem;
  padding: 0.8rem 0;
  border-block: 1px solid var(--theme-foreground-faintest);
}
.admin-idle-explanation strong,
.admin-empty-decision strong { font-size: 0.82rem; }
.admin-idle-explanation span,
.admin-empty-decision span { max-width: 62ch; color: var(--theme-foreground-muted); font-size: 0.74rem; line-height: 1.5; }
.admin-idle-explanation small { color: var(--theme-foreground-muted); font-size: 0.7rem; }
.admin-current-incident {
  display: grid;
  gap: 0.32rem;
  margin-bottom: 0.9rem;
  padding: 0.85rem 0.9rem;
  border-left: 4px solid #c13c32;
  background: color-mix(in srgb, #c13c32 6%, transparent);
}
.admin-current-incident > strong { font-size: 0.9rem; }
.admin-current-incident > span,
.admin-current-incident > small { max-width: 62ch; color: var(--theme-foreground-muted); font-size: 0.73rem; line-height: 1.5; }
.admin-current-incident > small b { color: var(--theme-foreground); }
.admin-current-incident > div { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.3rem; }
.admin-current-incident.attention { border-left-color: #b26a00; background: color-mix(in srgb, #b26a00 6%, transparent); }
.admin-now-list { display: grid; margin-bottom: 0.8rem; border-top: 1px solid var(--theme-foreground-faintest); }
.admin-now-list button {
  appearance: none;
  display: grid;
  grid-template-columns: 0.65rem minmax(0, 1fr);
  gap: 0.6rem;
  width: 100%;
  padding: 0.7rem 0;
  border: 0;
  border-bottom: 1px solid var(--theme-foreground-faintest);
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.admin-now-list i { width: 0.6rem; height: 0.6rem; margin-top: 0.25rem; border-radius: 50%; background: #315b8a; animation: admin-pulse 1.7s ease-in-out infinite; }
.admin-now-list span { display: grid; gap: 0.12rem; }
.admin-now-list strong { font-size: 0.8rem; }
.admin-now-list small { color: var(--theme-foreground-muted); font-size: 0.7rem; }
.admin-queue-note { display: flex; gap: 0.3rem; margin: 0 0 0.8rem; font-size: 0.72rem; }
.admin-queue-note span { color: var(--theme-foreground-muted); }
.admin-decision-panel { scroll-margin-top: 5rem; }
.admin-decision-item {
  display: grid;
  grid-template-columns: 0.75rem minmax(0, 1fr) auto;
  gap: 0.75rem;
  align-items: start;
  padding: 0.75rem 0;
  border-top: 1px solid var(--theme-foreground-faintest);
}
.admin-decision-item > i { width: 0.65rem; height: 0.65rem; margin-top: 0.25rem; border: 2px solid #b26a00; border-radius: 50%; }
.admin-decision-item.ready > i { border-color: #2e7d32; background: #2e7d32; box-shadow: inset 0 0 0 2px var(--theme-background); }
.admin-decision-item > div { display: grid; gap: 0.16rem; }
.admin-decision-item strong { font-size: 0.8rem; }
.admin-decision-item span,
.admin-decision-item small { max-width: 68ch; color: var(--theme-foreground-muted); font-size: 0.71rem; line-height: 1.45; }
.admin-decision-item small b { color: var(--theme-foreground); }
.admin-decision-actions { display: flex !important; flex-wrap: wrap; justify-content: flex-end; gap: 0.35rem !important; }
.admin-projects-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-block: 0.75rem;
  padding: 0.75rem 0;
  border-block: 1px solid var(--theme-foreground-faintest);
}
.admin-projects-toolbar > div { display: grid; gap: 0.12rem; }
.admin-projects-toolbar strong { font-size: 0.8rem; }
.admin-projects-toolbar span { color: var(--theme-foreground-muted); font-size: 0.72rem; }
.admin-start-work { scroll-margin-top: 5rem; }
.admin-start-steps {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  margin: 0.8rem 0 1rem;
  padding: 0;
  border-block: 1px solid var(--theme-foreground-faintest);
  list-style: none;
  counter-reset: admin-start-step;
}
.admin-start-steps li {
  counter-increment: admin-start-step;
  display: grid;
  grid-template-columns: 1.35rem minmax(0, 1fr);
  gap: 0.12rem 0.55rem;
  padding: 0.75rem;
  border-left: 1px solid var(--theme-foreground-faintest);
}
.admin-start-steps li:first-child { border-left: 0; }
.admin-start-steps li::before {
  grid-row: 1 / 3;
  display: grid;
  place-items: center;
  width: 1.25rem;
  height: 1.25rem;
  border: 1px solid #315b8a;
  border-radius: 50%;
  color: #315b8a;
  content: counter(admin-start-step);
  font-size: 0.65rem;
  font-weight: 800;
}
.admin-start-steps strong { font-size: 0.75rem; }
.admin-start-steps span { color: var(--theme-foreground-muted); font-size: 0.68rem; line-height: 1.4; }
.admin-pipeline-state.shared-constraint strong { color: #8a5700; }
.admin-activity-ledger { border-top: 1px solid var(--theme-foreground-faintest); }
.admin-activity-row {
  appearance: none;
  width: 100%;
  display: grid;
  grid-template-columns: 7.5rem minmax(12rem, 1fr) 5rem 6rem;
  align-items: center;
  gap: 1rem;
  padding: 0.72rem 0.35rem 0.72rem 0.85rem;
  border: 0;
  border-bottom: 1px solid var(--theme-foreground-faintest);
  border-left: 3px solid transparent;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.admin-activity-row:hover { background: color-mix(in srgb, #315b8a 6%, transparent); }
.admin-activity-row:disabled { cursor: default; opacity: 1; }
.admin-activity-row.danger { border-left-color: #c13c32; background: color-mix(in srgb, #c13c32 4%, transparent); }
.admin-activity-row.active { border-left-color: #315b8a; }
.admin-activity-row.waiting { border-left-color: #7e6ab0; }
.admin-activity-row.success { border-left-color: #2e7d32; }
.admin-activity-state { font-size: 0.72rem; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase; }
.admin-activity-main { display: grid; min-width: 0; }
.admin-activity-main strong { font-family: var(--sans-serif); font-size: 0.88rem; }
.admin-activity-main span,
.admin-activity-source,
.admin-activity-row time { color: var(--theme-foreground-muted); font-size: 0.72rem; }
.admin-activity-source { text-transform: uppercase; letter-spacing: 0.06em; }
.admin-pipeline-summary.concise {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  border-block: 1px solid var(--theme-foreground-faintest);
}
.admin-pipeline-summary.concise > div { display: flex; align-items: baseline; gap: 0.45rem; padding: 0.7rem 0.85rem; border-left: 1px solid var(--theme-foreground-faintest); }
.admin-pipeline-summary.concise > div:first-child { border-left: 0; }
.admin-pipeline-summary.concise strong { font-size: 1.15rem; font-variant-numeric: tabular-nums; }
.admin-pipeline-summary.concise span { color: var(--theme-foreground-muted); font-size: 0.7rem; }
.admin-pipeline-summary.concise .danger strong { color: #c62828; }
.admin-pipeline-toolbar { display: flex; justify-content: space-between; align-items: end; gap: 1rem; }
.admin-pipeline-toolbar form { margin: 0; }
.admin-pipeline-toolbar > span { color: var(--theme-foreground-muted); font-size: 0.72rem; }
.admin-shared-blockers { display: grid; border-bottom: 1px solid var(--theme-foreground-faintest); }
.admin-shared-blockers article {
  display: grid;
  grid-template-columns: minmax(12rem, 0.8fr) minmax(18rem, 1.35fr) minmax(18rem, 1.35fr);
  gap: 0.35rem 1rem;
  padding: 0.85rem;
  border-left: 4px solid #c13c32;
  background: color-mix(in srgb, #c13c32 5%, transparent);
}
.admin-shared-blockers article + article { border-top: 1px solid var(--theme-foreground-faintest); }
.admin-shared-blockers article > div { display: grid; align-content: start; gap: 0.2rem; }
.admin-shared-blockers article > div strong { font-size: 0.82rem; }
.admin-shared-blockers article > div span,
.admin-shared-blockers article small { color: var(--theme-foreground-muted); font-size: 0.7rem; line-height: 1.45; }
.admin-shared-blockers article p { max-width: 64ch; margin: 0; font-size: 0.74rem; line-height: 1.5; }
.admin-shared-blockers article small { grid-column: 2 / -1; }
.admin-pipeline-list { border-top: 1px solid var(--theme-foreground-faintest); }
.admin-pipeline-entry { border-bottom: 1px solid var(--theme-foreground-faintest); }
.admin-pipeline-row {
  appearance: none;
  width: 100%;
  display: grid;
  grid-template-columns: minmax(10rem, 0.9fr) minmax(10rem, 0.9fr) minmax(16rem, 1.6fr) minmax(8rem, 0.8fr) 1rem;
  align-items: center;
  gap: 0.9rem;
  min-height: 4.2rem;
  padding: 0.55rem 0.75rem;
  border: 0;
  border-bottom: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.admin-pipeline-row:hover,
.admin-pipeline-row.selected { background: color-mix(in srgb, #315b8a 7%, transparent); }
.admin-pipeline-row.selected { box-shadow: inset 3px 0 #315b8a; }
.admin-pipeline-identity,
.admin-pipeline-state,
.admin-pipeline-state > span { display: grid; min-width: 0; }
.admin-pipeline-identity strong { font-size: 0.9rem; }
.admin-pipeline-identity small,
.admin-pipeline-state small { overflow: hidden; color: var(--theme-foreground-muted); font-size: 0.68rem; text-overflow: ellipsis; white-space: nowrap; }
.admin-pipeline-state { grid-template-columns: 0.55rem minmax(0, 1fr); align-items: center; gap: 0.5rem; }
.admin-pipeline-state > i { width: 0.5rem; height: 0.5rem; border-radius: 50%; background: var(--state-color); box-shadow: 0 0 0 3px color-mix(in srgb, var(--state-color) 14%, transparent); }
.admin-pipeline-state strong { font-size: 0.76rem; letter-spacing: 0.01em; }
.admin-pipeline-message {
  display: -webkit-box;
  min-width: 0;
  overflow: hidden;
  color: var(--theme-foreground-muted);
  font-size: 0.73rem;
  line-height: 1.4;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.admin-stage-rail { display: grid; grid-template-columns: repeat(4, minmax(1.3rem, 1fr)); gap: 0.3rem; }
.admin-stage-rail > i { position: relative; height: 0.35rem; border-radius: 99px; background: color-mix(in srgb, var(--theme-foreground-faintest) 90%, transparent); }
.admin-stage-rail > i.done { background: #3d8a53; }
.admin-stage-rail > i.active { background: #315b8a; animation: admin-pulse 1.7s ease-in-out infinite; }
.admin-stage-rail > i.issue { background: #c13c32; }
.admin-stage-rail > i.future { background: color-mix(in srgb, var(--theme-foreground-muted) 22%, transparent); }
.admin-stage-rail > i.not-applicable { background: transparent; border: 1px dashed color-mix(in srgb, var(--theme-foreground-muted) 32%, transparent); }
.admin-stage-rail > i span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
@keyframes admin-pulse { 50% { opacity: 0.45; } }
.admin-pipeline-lifecycle { color: var(--theme-foreground-muted); font-size: 0.68rem; text-transform: uppercase; letter-spacing: 0.05em; }
.admin-row-chevron { color: var(--theme-foreground-muted); font-size: 1.25rem; }
.admin-pipeline-dossier {
  margin: 0 0.75rem 1rem;
  border: 1px solid color-mix(in srgb, #315b8a 30%, var(--theme-foreground-faintest));
  border-left: 3px solid #315b8a;
  background: color-mix(in srgb, var(--theme-background) 96%, #dfe9f3 4%);
}
.admin-dossier-lead { display: grid; gap: 0.32rem; padding: 1rem 1.05rem; border-left: 4px solid #738091; }
.admin-dossier-lead.active { border-left-color: #315b8a; }
.admin-dossier-lead.danger { border-left-color: #c13c32; background: color-mix(in srgb, #c13c32 4%, transparent); }
.admin-dossier-lead.success { border-left-color: #3d8a53; }
.admin-dossier-lead > strong { font-size: 1.02rem; }
.admin-dossier-lead > p { max-width: 72ch; margin: 0; font-size: 0.82rem; line-height: 1.55; }
.admin-human-progress { display: grid; gap: 0.35rem; max-width: 46rem; margin-top: 0.45rem; }
.admin-human-progress > div:first-child { display: flex; justify-content: space-between; gap: 1rem; font-size: 0.75rem; }
.admin-human-progress-track { height: 0.5rem; overflow: hidden; border-radius: 99px; background: color-mix(in srgb, var(--theme-foreground-muted) 16%, transparent); }
.admin-human-progress-track i { display: block; height: 100%; border-radius: inherit; background: #315b8a; }
.admin-human-progress small { color: var(--theme-foreground-muted); font-size: 0.68rem; }
.admin-human-error { display: grid; gap: 0.15rem; max-width: 70ch; margin-top: 0.45rem; padding: 0.7rem 0.8rem; border-left: 3px solid #c13c32; background: color-mix(in srgb, #c13c32 7%, transparent); }
.admin-human-error strong { font-size: 0.72rem; }
.admin-human-error span { font-size: 0.76rem; line-height: 1.45; }
.admin-human-error small { margin-top: 0.2rem; color: var(--theme-foreground-muted); font-size: 0.7rem; line-height: 1.45; }
.admin-stage-ledger { border-top: 1px solid var(--theme-foreground-faintest); }
.admin-stage-ledger > header { display: flex; align-items: end; justify-content: space-between; gap: 1rem; padding: 0.8rem 1rem; }
.admin-stage-ledger > header > div { display: grid; gap: 0.12rem; }
.admin-stage-ledger > header span { color: var(--theme-foreground-muted); font-size: 0.62rem; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase; }
.admin-stage-ledger > header strong { font-size: 0.86rem; }
.admin-stage-ledger > header small { max-width: 32rem; color: var(--theme-foreground-muted); font-size: 0.67rem; line-height: 1.4; text-align: right; }
.admin-stage-ledger ol { margin: 0; padding: 0; border-top: 1px solid var(--theme-foreground-faintest); list-style: none; }
.admin-stage-row {
  display: grid;
  grid-template-columns: 2.25rem 7.25rem minmax(15rem, 1fr) minmax(8.5rem, auto);
  gap: 0.7rem;
  align-items: center;
  min-height: 4.1rem;
  padding: 0.55rem 0.8rem;
  border-bottom: 1px solid var(--theme-foreground-faintest);
  border-left: 3px solid transparent;
}
.admin-stage-row:last-child { border-bottom: 0; }
.admin-stage-row.running { border-left-color: #315b8a; background: color-mix(in srgb, #315b8a 5%, transparent); }
.admin-stage-row.blocked { border-left-color: #c13c32; background: color-mix(in srgb, #c13c32 5%, transparent); }
.admin-stage-row.ready { border-left-color: #b26a00; }
.admin-stage-number { color: color-mix(in srgb, var(--theme-foreground-muted) 72%, transparent); font-size: 0.65rem; font-variant-numeric: tabular-nums; font-weight: 800; }
.admin-stage-status { display: flex; align-items: center; gap: 0.42rem; color: var(--theme-foreground-muted); font-size: 0.67rem; font-weight: 800; }
.admin-stage-status i { width: 0.58rem; height: 0.58rem; flex: 0 0 auto; border: 2px solid #8b949e; border-radius: 50%; background: transparent; }
.admin-stage-row.complete .admin-stage-status { color: #2e7d32; }
.admin-stage-row.complete .admin-stage-status i { border-color: #2e7d32; background: #2e7d32; box-shadow: inset 0 0 0 2px var(--theme-background); }
.admin-stage-row.running .admin-stage-status { color: #315b8a; }
.admin-stage-row.running .admin-stage-status i { border-color: #315b8a; background: #315b8a; animation: admin-pulse 1.7s ease-in-out infinite; }
.admin-stage-row.blocked .admin-stage-status { color: #c13c32; }
.admin-stage-row.blocked .admin-stage-status i { border-color: #c13c32; background: #c13c32; }
.admin-stage-row.ready .admin-stage-status { color: #8a5700; }
.admin-stage-row.ready .admin-stage-status i { border-color: #b26a00; }
.admin-stage-row.not_applicable .admin-stage-status i { border-style: dashed; }
.admin-stage-copy { display: grid; min-width: 0; gap: 0.1rem; }
.admin-stage-copy strong { font-size: 0.78rem; }
.admin-stage-copy small { color: var(--theme-foreground-muted); font-size: 0.68rem; line-height: 1.4; }
.admin-stage-copy em { color: var(--theme-foreground); font-size: 0.67rem; font-style: normal; font-weight: 650; overflow-wrap: anywhere; }
.admin-stage-copy b { margin-top: 0.1rem; color: #a62e27; font-size: 0.66rem; font-weight: 700; line-height: 1.4; }
.admin-stage-action { display: flex; justify-content: flex-end; }
.admin-stage-action .admin-btn { min-width: 8.5rem; }
.admin-qualified-next {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  width: 100%;
  padding: 0.7rem 0.8rem;
  border-left: 3px solid #2e7d32;
  background: color-mix(in srgb, #2e7d32 6%, transparent);
}
.admin-qualified-next span { max-width: 66ch; font-size: 0.72rem; line-height: 1.45; }
.admin-dossier-facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); margin: 0; border-top: 1px solid var(--theme-foreground-faintest); }
.admin-dossier-facts > div { min-width: 0; padding: 0.7rem 0.8rem; border-left: 1px solid var(--theme-foreground-faintest); border-bottom: 1px solid var(--theme-foreground-faintest); }
.admin-dossier-facts > div:nth-child(3n + 1) { border-left: 0; }
.admin-dossier-facts dt { color: var(--theme-foreground-muted); font-size: 0.61rem; font-weight: 750; letter-spacing: 0.07em; text-transform: uppercase; }
.admin-dossier-facts dd { margin: 0.2rem 0 0; overflow-wrap: anywhere; font-size: 0.72rem; font-weight: 650; }
.admin-dossier-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; padding: 0.75rem 1rem; border-top: 1px solid var(--theme-foreground-faintest); }
.admin-advanced-actions { border-top: 1px solid var(--theme-foreground-faintest); }
.admin-advanced-actions summary { padding: 0.65rem 1rem; color: var(--theme-foreground-muted); font-size: 0.72rem; font-weight: 700; cursor: pointer; }
.admin-advanced-actions > div { display: flex; flex-wrap: wrap; gap: 0.4rem; padding: 0 1rem 0.8rem; }
.admin-dossier-log { border-top: 1px solid var(--theme-foreground-faintest); }
.admin-dossier-log summary { padding: 0.6rem 1rem; color: var(--theme-foreground-muted); font-size: 0.72rem; font-weight: 700; cursor: pointer; }
.admin-onboarding-console { display: grid; gap: 0.75rem; }
.admin-top50-campaign { display: grid; gap: 0.8rem; margin: 1.15rem 0; padding: 1rem; border: 1px solid color-mix(in srgb, #315b8a 32%, var(--theme-foreground-faintest)); border-left: 4px solid #315b8a; background: color-mix(in srgb, var(--theme-background) 96%, #dfe9f3 4%); }
.admin-top50-campaign-heading { display: flex; align-items: start; justify-content: space-between; gap: 1rem; }
.admin-top50-campaign-heading h3 { margin: 0 0 0.3rem; font-size: 1rem; }
.admin-top50-campaign-heading p, .admin-top50-message, .admin-top50-review, .admin-top50-blocked { max-width: 76ch; margin: 0; color: var(--theme-foreground-muted); font-size: 0.76rem; line-height: 1.5; }
.admin-top50-campaign-heading .admin-btn { flex: 0 0 auto; }
.admin-top50-counts { display: grid; grid-template-columns: repeat(auto-fit, minmax(8.5rem, 1fr)); gap: 0.55rem; margin: 0; }
.admin-top50-counts > div { padding: 0.55rem 0.65rem; border: 1px solid var(--theme-foreground-faintest); background: color-mix(in srgb, var(--theme-background) 92%, transparent); }
.admin-top50-counts dt { color: var(--theme-foreground-muted); font-size: 0.64rem; }
.admin-top50-counts dd { margin: 0.15rem 0 0; font-size: 0.9rem; font-weight: 700; }
.admin-top50-blocked { padding: 0.65rem 0.75rem; border-left: 3px solid #c13c32; background: color-mix(in srgb, #c13c32 7%, transparent); }
.admin-top50-blocked strong { color: var(--theme-foreground); }
.admin-top50-details { border-top: 1px solid var(--theme-foreground-faintest); padding-top: 0.55rem; }
.admin-top50-details summary { cursor: pointer; color: var(--theme-foreground-muted); font-size: 0.74rem; }
.admin-top50-table-wrap { max-height: 24rem; overflow: auto; margin-top: 0.5rem; }
.admin-top50-table { width: 100%; border-collapse: collapse; font-size: 0.7rem; }
.admin-top50-table th, .admin-top50-table td { padding: 0.35rem 0.5rem; border-bottom: 1px solid var(--theme-foreground-faintest); text-align: left; }
.admin-top50-table th { position: sticky; top: 0; background: var(--theme-background); }
.admin-top50-table td:first-child { width: 3rem; color: var(--theme-foreground-muted); }
.admin-top50-table td:last-child { white-space: nowrap; }
.admin-top50-table small { display: block; color: var(--theme-foreground-muted); font-size: 0.62rem; white-space: normal; }
.admin-registration-callout { display: grid; gap: 0.2rem; padding: 0.75rem 0.9rem; border-left: 3px solid #d98c2f; background: color-mix(in srgb, #d98c2f 7%, transparent); }
.admin-registration-callout.registered { border-left-color: #3d8a53; background: color-mix(in srgb, #3d8a53 7%, transparent); }
.admin-registration-callout span { color: var(--theme-foreground-muted); font-size: 0.76rem; }
.admin-field-help { max-width: 48rem; margin-top: -0.4rem; color: var(--theme-foreground-muted); font-size: 0.72rem; line-height: 1.45; }
.admin-registration-policy { display: grid; grid-template-columns: minmax(16rem, 1.5fr) minmax(13rem, 1fr); gap: 0.8rem; max-width: 48rem; }
.admin-registration-policy form { margin: 0; }
.admin-empty-state { display: grid; gap: 0.2rem; border-block: 1px solid var(--theme-foreground-faintest); }
.admin-wiki-focus { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); margin-bottom: 0.75rem; border-block: 1px solid var(--theme-foreground-faintest); }
.admin-wiki-focus > div { display: grid; gap: 0.25rem; padding: 0.75rem 0.85rem; border-left: 1px solid var(--theme-foreground-faintest); }
.admin-wiki-focus > div:first-child { border-left: 0; }
.admin-wiki-focus strong { font-size: 0.78rem; }
.admin-run-evidence { display: grid; gap: 0.45rem; margin: 0.65rem 0; border-left: 3px solid #315b8a; background: color-mix(in srgb, #315b8a 5%, transparent); padding: 0.75rem 0.85rem; }
.admin-run-evidence.danger { border-left-color: #c13c32; background: color-mix(in srgb, #c13c32 5%, transparent); }
.admin-run-evidence.success { border-left-color: #2e7d32; }
.admin-run-evidence > div:first-child { display: flex; justify-content: space-between; gap: 1rem; }
.admin-run-evidence span { color: var(--theme-foreground-muted); font-size: 0.74rem; }
.admin-btn:disabled { cursor: not-allowed; opacity: 0.48; transform: none; box-shadow: none; }
.admin-refresh-panel { overflow-x: auto; }
.admin-recovery-plan { margin: 0.8rem 0; border: 1px solid var(--theme-foreground-faintest); border-left: 5px solid #315b8a; background: color-mix(in srgb, var(--theme-background) 96%, #dfe9f3 4%); }
.admin-recovery-plan.safe { border-left-color: #2e7d32; }
.admin-recovery-plan.unsafe { border-left-color: #c13c32; }
.admin-recovery-plan > header { display: flex; justify-content: space-between; gap: 1rem; align-items: start; padding: 1rem; border-bottom: 1px solid var(--theme-foreground-faintest); }
.admin-recovery-plan > header > div { display: grid; gap: 0.22rem; }
.admin-recovery-plan > header strong { max-width: 56ch; font-size: 1rem; }
.admin-recovery-plan > header span { max-width: 76ch; color: var(--theme-foreground-muted); font-size: 0.74rem; line-height: 1.45; }
.admin-recovery-plan .admin-recovery-state { flex: none; padding: 0.32rem 0.52rem; border-radius: 999px; background: color-mix(in srgb, #315b8a 9%, transparent); color: #315b8a; font-weight: 750; }
.admin-recovery-plan ol { display: grid; margin: 0; padding: 0; list-style: none; }
.admin-recovery-plan li { display: grid; grid-template-columns: 1rem minmax(16rem, 1fr) auto; gap: 0.7rem; align-items: center; min-height: 3.7rem; padding: 0.65rem 0.9rem; border-top: 1px solid var(--theme-foreground-faintest); }
.admin-recovery-plan li:first-child { border-top: 0; }
.admin-recovery-plan li > i { width: 0.72rem; height: 0.72rem; border: 2px solid #9aa5b1; border-radius: 50%; background: var(--theme-background); }
.admin-recovery-plan li > div { display: grid; gap: 0.12rem; }
.admin-recovery-plan li strong { font-size: 0.79rem; }
.admin-recovery-plan li span { max-width: 78ch; color: var(--theme-foreground-muted); font-size: 0.7rem; line-height: 1.4; }
.admin-recovery-plan li.done > i { border-color: #2e7d32; background: #2e7d32; }
.admin-recovery-plan li.current { background: color-mix(in srgb, #315b8a 6%, transparent); }
.admin-recovery-plan li.current > i, .admin-recovery-plan li.running > i { border-color: #315b8a; background: #315b8a; }
.admin-recovery-plan li.blocked { background: color-mix(in srgb, #c13c32 5%, transparent); }
.admin-recovery-plan li.blocked > i { border-color: #c13c32; background: #c13c32; }
.admin-recovery-plan li.waiting { opacity: 0.68; }
.admin-incident-evidence { margin: 0.6rem 0; border-block: 1px solid var(--theme-foreground-faintest); }
.admin-incident-evidence > summary { padding: 0.65rem 0.8rem; cursor: pointer; color: var(--theme-foreground-muted); font-size: 0.74rem; font-weight: 700; }
.admin-health-alerts { display: grid; border-top: 1px solid var(--theme-foreground-faintest); }
.admin-health-alerts > div { display: grid; grid-template-columns: minmax(10rem, 0.45fr) minmax(16rem, 1.55fr); gap: 0.8rem; padding: 0.55rem 0.75rem; border-bottom: 1px solid var(--theme-foreground-faintest); border-left: 3px solid #c13c32; }
.admin-health-alerts > div.warning { border-left-color: #d98c2f; margin: 0; border-radius: 0; background: transparent; }
.admin-health-alerts strong { font-size: 0.68rem; letter-spacing: 0.05em; text-transform: uppercase; }
.admin-health-alerts span { color: var(--theme-foreground-muted); font-size: 0.74rem; }
.admin-health-clear { padding: 0.65rem 0.8rem; border-left: 3px solid #2e7d32; color: #2e7d32; font-size: 0.76rem; font-weight: 700; }
.admin-scrub-failure {
  border: 2px solid #c62828;
  border-radius: 0.45rem;
  background: color-mix(in srgb, #c62828 6%, var(--theme-background));
  padding: 0.75rem 0.9rem;
}
.admin-scrub-failure header { display: flex; flex-wrap: wrap; gap: 0.55rem; align-items: baseline; color: #a62e27; }
.admin-scrub-failure header span { color: var(--theme-foreground-muted); font-size: 0.75rem; }
.admin-scrub-failure ol { display: grid; gap: 0.35rem; margin: 0.65rem 0; padding-left: 1.35rem; }
.admin-scrub-failure li { overflow-wrap: anywhere; font-size: 0.72rem; }
.admin-scrub-failure code { white-space: pre-wrap; }
.admin-scrub-failure p { margin: 0; color: var(--theme-foreground-muted); font-size: 0.75rem; line-height: 1.45; }
.admin-history-details { margin-top: 0.25rem; }
.admin-history-details summary { cursor: pointer; color: var(--theme-foreground-muted); font-size: 0.74rem; font-weight: 700; }
.admin-run-sheet { margin-top: 1rem; border-block: 1px solid var(--theme-foreground-faintest); background: color-mix(in srgb, var(--theme-background) 96%, #dfe9f3 4%); }
.admin-run-sheet-header { display: flex; justify-content: space-between; gap: 1rem; padding: 1rem; border-bottom: 1px solid var(--theme-foreground-faintest); }
.admin-run-sheet-header > div { display: grid; gap: 0.2rem; min-width: 0; }
.admin-run-sheet-header h3 { margin: 0; font-size: 1.05rem; }
.admin-run-sheet-header code { overflow: hidden; color: var(--theme-foreground-muted); font-size: 0.68rem; text-overflow: ellipsis; }
.admin-run-sheet-state { width: fit-content; color: #607d8b; font-size: 0.68rem; font-weight: 800; }
.admin-run-sheet-state.danger { color: #c13c32; }
.admin-run-sheet-state.active { color: #315b8a; }
.admin-run-sheet-state.success { color: #2e7d32; }
.admin-run-facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); border-bottom: 1px solid var(--theme-foreground-faintest); }
.admin-run-facts > div { display: grid; gap: 0.12rem; padding: 0.72rem 0.85rem; border-left: 1px solid var(--theme-foreground-faintest); }
.admin-run-facts > div:nth-child(3n + 1) { border-left: 0; }
.admin-run-facts span { color: var(--theme-foreground-muted); font-size: 0.62rem; font-weight: 700; }
.admin-run-facts strong { font-size: 0.78rem; }
.admin-run-facts small { color: var(--theme-foreground-muted); font-size: 0.65rem; }
.admin-cohort-progress { display: grid; grid-template-columns: auto minmax(12rem, 1fr); gap: 0.18rem 0.75rem; padding: 0.75rem 0.9rem; border-bottom: 1px solid var(--theme-foreground-faintest); border-left: 4px solid #315b8a; }
.admin-cohort-progress strong { grid-row: 1 / span 2; align-self: center; color: #315b8a; font-size: 1rem; }
.admin-cohort-progress span { font-size: 0.76rem; font-weight: 700; }
.admin-cohort-progress small { color: var(--theme-foreground-muted); font-size: 0.68rem; }
.admin-run-attempts { display: grid; gap: 0.2rem; padding: 0.85rem 1rem; border-bottom: 1px solid var(--theme-foreground-faintest); }
.admin-run-attempts > strong { font-size: 0.8rem; }
.admin-run-attempts > span { color: var(--theme-foreground-muted); font-size: 0.7rem; }
.admin-run-attempts ol { display: grid; gap: 0.35rem; margin: 0.55rem 0 0; padding: 0; list-style: none; }
.admin-run-attempts li { display: grid; grid-template-columns: 9rem 12rem minmax(0, 1fr); gap: 0.65rem; align-items: baseline; }
.admin-run-attempts time,
.admin-run-attempts small { color: var(--theme-foreground-muted); font-size: 0.68rem; }
.admin-run-timeline { position: relative; padding: 0.6rem 1rem; }
.admin-run-stage { display: grid; grid-template-columns: 0.85rem minmax(10rem, 1fr) 5rem; gap: 0.6rem; align-items: start; min-height: 2.8rem; }
.admin-run-stage > i { position: relative; width: 0.62rem; height: 0.62rem; margin-top: 0.28rem; border: 2px solid #738091; border-radius: 50%; background: var(--theme-background); }
.admin-run-stage:not(:last-child) > i::after { position: absolute; top: 0.72rem; left: 0.18rem; width: 1px; height: 2rem; background: var(--theme-foreground-faintest); content: ""; }
.admin-run-stage.succeeded > i { border-color: #2e7d32; background: #2e7d32; }
.admin-run-stage.failed > i { border-color: #c13c32; background: #c13c32; }
.admin-run-stage.running > i { border-color: #315b8a; background: #315b8a; }
.admin-run-stage > div { display: grid; }
.admin-run-stage strong { font-size: 0.76rem; }
.admin-run-stage span, .admin-run-stage time { color: var(--theme-foreground-muted); font-size: 0.66rem; }
.admin-run-stage p { grid-column: 2 / -1; margin: 0 0 0.75rem; color: #c13c32; font-size: 0.7rem; }
.admin-run-diagnosis { display: grid; gap: 0.3rem; padding: 0.9rem 1rem; border-top: 1px solid var(--theme-foreground-faintest); border-left: 4px solid #c13c32; }
.admin-run-diagnosis > span { color: #c13c32; font-size: 0.65rem; font-weight: 800; }
.admin-run-diagnosis > strong { max-width: 72ch; font-size: 0.85rem; }
.admin-run-diagnosis > p { max-width: 72ch; margin: 0; color: var(--theme-foreground-muted); font-size: 0.74rem; }
.admin-action-blocked { align-self: center; color: var(--theme-foreground-muted); font-size: 0.72rem; }
.admin-run-provenance { padding: 0.7rem 1rem; border-top: 1px solid var(--theme-foreground-faintest); }
.admin-run-provenance summary { cursor: pointer; font-size: 0.72rem; font-weight: 700; }
.admin-run-provenance pre { max-height: 24rem; overflow: auto; font-size: 0.68rem; white-space: pre-wrap; }
.admin-inline-advanced > div, .admin-recovery-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.5rem; }
.admin-preflight { border-top: 1px solid var(--theme-foreground-faintest); border-left: 4px solid #738091; }
.admin-preflight.eligible { border-left-color: #2e7d32; }
.admin-preflight.blocked { border-left-color: #c13c32; }
.admin-preflight > header { display: flex; justify-content: space-between; gap: 1rem; padding: 0.75rem 0.9rem; }
.admin-preflight > header > div { display: grid; }
.admin-preflight > header span, .admin-preflight > header time { color: var(--theme-foreground-muted); font-size: 0.65rem; }
.admin-preflight > header strong { font-size: 0.82rem; }
.admin-preflight > p, .admin-preflight > ul { margin: 0; padding: 0 0.9rem 0.75rem; font-size: 0.72rem; }
.admin-preflight > ul { padding-left: 2rem; color: #c13c32; }
.admin-preflight-blockers { display: grid; padding: 0 0.9rem 0.75rem; }
.admin-preflight-blockers article { display: grid; gap: 0.15rem; padding: 0.65rem 0.75rem; border-left: 3px solid #c13c32; background: color-mix(in srgb, #c13c32 5%, transparent); }
.admin-preflight-blockers article + article { margin-top: 0.4rem; }
.admin-preflight-blockers strong { color: #a62e27; font-size: 0.74rem; }
.admin-preflight-blockers span { max-width: 76ch; font-size: 0.71rem; line-height: 1.45; }
.admin-preflight-blockers small { color: var(--theme-foreground-muted); font-size: 0.64rem; overflow-wrap: anywhere; }
.admin-preflight details { border-top: 1px solid var(--theme-foreground-faintest); }
.admin-preflight summary { padding: 0.65rem 0.9rem; cursor: pointer; font-size: 0.7rem; font-weight: 700; }
.admin-change-plan { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); border-top: 1px solid var(--theme-foreground-faintest); }
.admin-change-plan > div { padding: 0.75rem 0.9rem; border-left: 1px solid var(--theme-foreground-faintest); }
.admin-change-plan > div:first-child { border-left: 0; }
.admin-change-plan > div > strong { font-size: 0.72rem; }
.admin-change-plan ul { display: grid; grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr)); gap: 0.25rem 0.8rem; padding: 0; list-style: none; }
.admin-change-plan li { display: flex; justify-content: space-between; gap: 0.5rem; font-size: 0.68rem; }
.admin-change-plan li span, .admin-change-plan p { color: var(--theme-foreground-muted); }
.admin-lifecycle-console { border-top: 1px solid var(--theme-foreground-faintest); background: color-mix(in srgb, #315b8a 3%, transparent); }
.admin-lifecycle-console.qualification { background: color-mix(in srgb, #d98c2f 4%, transparent); }
.admin-lifecycle-console > header { display: flex; justify-content: space-between; align-items: start; gap: 1rem; padding: 0.8rem 1rem; border-bottom: 1px solid var(--theme-foreground-faintest); }
.admin-lifecycle-console > header > div { display: grid; gap: 0.15rem; }
.admin-lifecycle-console > header span { color: var(--theme-foreground-muted); font-size: 0.61rem; font-weight: 800; letter-spacing: 0.07em; text-transform: uppercase; }
.admin-lifecycle-console > header strong { font-size: 0.82rem; }
.admin-lifecycle-console > header code { max-width: 12rem; overflow: hidden; color: var(--theme-foreground-muted); font-size: 0.64rem; text-overflow: ellipsis; }
.admin-lifecycle-evidence { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); border-bottom: 1px solid var(--theme-foreground-faintest); }
.admin-lifecycle-evidence > div { display: grid; gap: 0.18rem; min-width: 0; padding: 0.65rem 0.8rem; border-left: 1px solid var(--theme-foreground-faintest); }
.admin-lifecycle-evidence > div:first-child { border-left: 0; }
.admin-lifecycle-evidence span, .admin-lifecycle-readonly span { color: var(--theme-foreground-muted); font-size: 0.6rem; font-weight: 750; letter-spacing: 0.05em; text-transform: uppercase; }
.admin-lifecycle-evidence strong, .admin-lifecycle-evidence code { overflow: hidden; font-size: 0.7rem; text-overflow: ellipsis; white-space: nowrap; }
.admin-lifecycle-policy { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: 0.55rem; padding: 0.7rem 1rem; }
.admin-lifecycle-floor { display: grid; gap: 0.18rem; min-width: 0; color: var(--theme-foreground-muted); font-size: 0.61rem; }
.admin-lifecycle-floor small { display: block; margin-top: 0.12rem; font-size: 0.57rem; }
.admin-lifecycle-row-floors { padding: 0 1rem 0.7rem; }
.admin-lifecycle-row-floors summary { color: var(--theme-foreground-muted); cursor: pointer; font-size: 0.65rem; font-weight: 700; }
.admin-lifecycle-row-floors > div { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: 0.55rem; padding-top: 0.65rem; }
.admin-lifecycle-select, .admin-lifecycle-number { width: 100%; min-height: 2.25rem; padding: 0.38rem 0.5rem; border: 1px solid var(--theme-foreground-faintest); border-radius: 0.25rem; background: var(--theme-background); color: var(--theme-foreground); font: inherit; font-size: 0.72rem; }
.admin-lifecycle-select:focus-visible, .admin-lifecycle-number:focus-visible { outline: 2px solid #315b8a; outline-offset: 2px; }
.admin-lifecycle-readonly { display: grid; align-content: center; gap: 0.1rem; min-height: 2.25rem; padding-inline: 0.55rem; border-left: 2px solid #315b8a; }
.admin-lifecycle-readonly strong { font-size: 0.72rem; text-transform: capitalize; }
.admin-lifecycle-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; padding: 0 1rem 0.75rem; }
.admin-lifecycle-footnote, .admin-lifecycle-empty { margin: 0; padding: 0 1rem 0.75rem; color: var(--theme-foreground-muted); font-size: 0.67rem; line-height: 1.45; }
.admin-audit-ledger { border-block: 1px solid var(--theme-foreground-faintest); }
.admin-audit-ledger > header { display: grid; grid-template-columns: 10rem 10rem minmax(14rem, 1fr); }
.admin-audit-ledger > header > div { display: grid; gap: 0.15rem; min-width: 0; padding: 0.7rem 0.8rem; border-left: 1px solid var(--theme-foreground-faintest); }
.admin-audit-ledger > header > div:first-child { border-left: 0; }
.admin-audit-ledger > header span { color: var(--theme-foreground-muted); font-size: 0.61rem; font-weight: 750; letter-spacing: 0.05em; text-transform: uppercase; }
.admin-audit-ledger > header strong { font-size: 0.9rem; }
.admin-audit-ledger > header strong.success { color: #2e7d32; }
.admin-audit-ledger > header strong.danger { color: #c13c32; }
.admin-audit-ledger > header code { overflow: hidden; font-size: 0.68rem; text-overflow: ellipsis; white-space: nowrap; }
.admin-audit-warning { display: grid; gap: 0.15rem; padding: 0.7rem 0.8rem; border-top: 1px solid var(--theme-foreground-faintest); border-left: 4px solid #c13c32; background: color-mix(in srgb, #c13c32 6%, transparent); }
.admin-audit-warning strong { color: #c13c32; font-size: 0.72rem; }
.admin-audit-warning span { font-size: 0.68rem; overflow-wrap: anywhere; }
.admin-audit-table-wrap { max-height: 26rem; overflow: auto; border-top: 1px solid var(--theme-foreground-faintest); }
.admin-audit-table { width: 100%; border-collapse: collapse; font-size: 0.7rem; }
.admin-audit-table th { position: sticky; top: 0; z-index: 1; padding: 0.55rem 0.65rem; background: var(--theme-background); color: var(--theme-foreground-muted); font-size: 0.6rem; letter-spacing: 0.06em; text-align: left; text-transform: uppercase; }
.admin-audit-table td { padding: 0.55rem 0.65rem; border-top: 1px solid var(--theme-foreground-faintest); vertical-align: top; }
.admin-audit-table td:last-child { display: grid; gap: 0.12rem; }
.admin-audit-table small { color: var(--theme-foreground-muted); font-size: 0.58rem; }
.admin-audit-phase { font-weight: 750; }
.admin-audit-phase.applied, .admin-audit-phase.completed { color: #2e7d32; }
.admin-audit-phase.failed { color: #c13c32; }
.admin-audit-phase.requested { color: #315b8a; }
.admin-audit-empty { padding: 0.8rem; border-top: 1px solid var(--theme-foreground-faintest); color: var(--theme-foreground-muted); font-size: 0.72rem; }
[data-theme="dark"] .admin-command-header { --admin-ink: #d7e2ee; background: color-mix(in srgb, var(--theme-background) 96%, #26384c 4%); }
@media (prefers-reduced-motion: reduce) {
  .admin-approval-status.submitting i,
  .admin-stage-rail > i.active,
  .admin-stage-row.running .admin-stage-status i,
  .admin-job-panel.running .admin-progress-fill { animation: none; }
}
@media (max-width: 1100px) {
  .admin-command-header { grid-template-columns: 1fr; }
  .admin-command-facts { border: 0; border-block: 1px solid var(--admin-line); }
  .admin-command-session { grid-auto-flow: column; justify-content: start; }
  .admin-control-grid { grid-template-columns: 1fr; }
  .admin-control-grid > section + section { border-top: 1px solid var(--theme-foreground-faintest); border-left: 0; }
  .admin-pipeline-row { grid-template-columns: minmax(9rem, 0.8fr) minmax(9rem, 0.8fr) minmax(13rem, 1.2fr) minmax(7rem, 0.7fr) 1rem; }
  .pipeline-stage-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
@media (max-width: 760px) {
  .admin-approval-dialog { width: calc(100vw - 1rem); max-height: calc(100vh - 1rem); }
  .admin-approval-sheet > header,
  .admin-approval-summary,
  .admin-approval-token,
  .admin-approval-sheet > footer { padding-inline: 0.85rem; }
  .admin-approval-facts,
  .admin-approval-status { margin-inline: 0.85rem; }
  .admin-approval-facts { grid-template-columns: 1fr; }
  .admin-approval-facts > div:nth-child(even) { border-left: 0; }
  .admin-approval-facts > div:nth-child(n+2) { border-top: 1px solid var(--theme-foreground-faintest); }
  .admin-approval-sheet > footer { display: grid; grid-template-columns: 1fr; }
  .admin-approval-sheet > footer .admin-btn { width: 100%; min-height: 2.75rem; }
  .admin-view-navigation {
    top: 0;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .admin-view-navigation button { min-height: 2.8rem; }
  .admin-operation-receipts > header { align-items: flex-start; }
  .admin-operation-receipts.empty { display: grid; }
  .admin-operation-receipt { grid-template-columns: 5.5rem minmax(0, 1fr); }
  .admin-operation-receipt time { grid-column: 2; }
  .admin-quality-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .admin-quality-summary > div:nth-child(2) { border-right: 0; }
  .admin-quality-wiki > summary { grid-template-columns: 1fr; gap: 0.35rem; }
  .admin-quality-counts { padding-left: 1.65rem; flex-wrap: wrap; }
  .admin-quality-alerts,
  .admin-quality-signal-strip,
  .admin-quality-table-wrap { margin-left: 0; }
  .admin-quality-alerts > div { grid-template-columns: 1fr; gap: 0.15rem; }
  .admin-quality-signal-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .admin-quality-signal-strip > div:nth-child(3n) { border-right: 1px solid var(--theme-foreground-faintest); }
  .admin-quality-signal-strip > div:nth-child(2n) { border-right: 0; }
  .admin-quality-table thead { display: none; }
  .admin-quality-table,
  .admin-quality-table tbody,
  .admin-quality-table tr,
  .admin-quality-table th,
  .admin-quality-table td { display: block; width: 100%; }
  .admin-quality-table tr { border-top: 1px solid var(--theme-foreground-faintest); padding: 0.7rem 0; }
  .admin-quality-table th,
  .admin-quality-table td { border-top: 0; padding: 0.35rem 0.5rem; }
  .admin-quality-table td::before { content: attr(data-label); display: block; color: var(--theme-foreground-muted); font-size: 0.65rem; margin-bottom: 0.25rem; }
  .admin-command-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .admin-decision-item { grid-template-columns: 0.75rem minmax(0, 1fr); }
  .admin-decision-actions { grid-column: 2; justify-content: flex-start; }
  .admin-qualified-next { align-items: stretch; flex-direction: column; }
  .admin-qualified-next .admin-btn { min-height: 44px; }
  .admin-command-facts > div:nth-child(3) { border-left: 0; }
  .admin-command-facts > div:nth-child(n+3) { border-top: 1px solid var(--admin-line); }
  .admin-command-actions { display: grid; grid-template-columns: 1fr; }
  .admin-command-actions .admin-btn { width: 100%; min-height: 2.75rem; }
  .admin-rollout-guide > header { align-items: start; flex-direction: column; }
  .admin-rollout-steps { grid-template-columns: 1fr; }
  .admin-rollout-steps > li { grid-template-columns: 1.55rem minmax(0, 1fr); }
  .admin-rollout-steps .admin-btn { grid-column: 1 / -1; width: 100%; min-height: 2.75rem; }
  .admin-decision-item { grid-template-columns: 0.75rem minmax(0, 1fr); }
  .admin-decision-item .admin-btn { grid-column: 2; width: 100%; min-height: 2.75rem; }
  .admin-projects-toolbar { align-items: stretch; flex-direction: column; }
  .admin-projects-toolbar .admin-btn { width: 100%; min-height: 2.75rem; }
  .admin-start-steps { grid-template-columns: 1fr; }
  .admin-start-steps li { border-top: 1px solid var(--theme-foreground-faintest); border-left: 0; }
  .admin-start-steps li:first-child { border-top: 0; }
  .admin-activity-row { grid-template-columns: 6.5rem minmax(0, 1fr) 4.5rem; gap: 0.6rem; }
  .admin-activity-source { display: none; }
  .admin-pipeline-summary.concise { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .admin-pipeline-summary.concise > div:nth-child(3) { border-left: 0; }
  .admin-pipeline-summary.concise > div:nth-child(n+3) { border-top: 1px solid var(--theme-foreground-faintest); }
  .admin-shared-blockers article { grid-template-columns: 1fr; }
  .admin-shared-blockers article small { grid-column: 1; }
  .admin-pipeline-row { grid-template-columns: minmax(7.8rem, 0.8fr) minmax(8.5rem, 1fr) 1rem; gap: 0.55rem 0.65rem; padding-block: 0.75rem; }
  .admin-pipeline-message { grid-column: 1 / -1; grid-row: 2; -webkit-line-clamp: 3; }
  .admin-stage-rail { grid-column: 1 / -1; grid-row: 3; }
  .admin-row-chevron { grid-column: 3; grid-row: 1; }
  .admin-pipeline-dossier { margin-inline: 0; }
  .admin-stage-ledger > header { align-items: start; flex-direction: column; }
  .admin-stage-ledger > header small { text-align: left; }
  .admin-stage-row { grid-template-columns: 2rem minmax(0, 1fr); gap: 0.35rem 0.55rem; padding-block: 0.75rem; }
  .admin-stage-status { justify-self: end; }
  .admin-stage-copy { grid-column: 1 / -1; padding-left: 2.55rem; }
  .admin-stage-action { grid-column: 1 / -1; padding-left: 2.55rem; }
  .admin-stage-action .admin-btn { width: 100%; min-height: 2.75rem; }
  .admin-dossier-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .admin-dossier-facts > div:nth-child(3n + 1) { border-left: 1px solid var(--theme-foreground-faintest); }
  .admin-dossier-facts > div:nth-child(odd) { border-left: 0; }
  .admin-registration-policy { grid-template-columns: 1fr; }
  .admin-top50-campaign-heading { flex-direction: column; }
  .admin-top50-campaign-heading .admin-btn { width: 100%; }
  .admin-wiki-focus { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .admin-wiki-focus > div:nth-child(3) { border-left: 0; }
  .admin-wiki-focus > div:nth-child(n+3) { border-top: 1px solid var(--theme-foreground-faintest); }
  .admin-run-evidence > div:first-child { display: grid; }
  .admin-run-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .admin-run-facts > div:nth-child(3n + 1) { border-left: 1px solid var(--theme-foreground-faintest); }
  .admin-run-facts > div:nth-child(odd) { border-left: 0; }
  .admin-run-sheet-header { align-items: start; }
  .admin-run-stage { grid-template-columns: 0.85rem minmax(0, 1fr) 4rem; }
  .admin-run-attempts li { grid-template-columns: 7.5rem minmax(0, 1fr); }
  .admin-run-attempts li small { grid-column: 1 / -1; }
  .admin-recovery-plan > header { display: grid; }
  .admin-recovery-plan .admin-recovery-state { width: fit-content; }
  .admin-recovery-plan li { grid-template-columns: 1rem minmax(0, 1fr); }
  .admin-recovery-plan li .admin-btn { grid-column: 2; width: 100%; min-height: 2.75rem; }
  .admin-change-plan { grid-template-columns: 1fr; }
  .admin-change-plan > div { border-left: 0; border-top: 1px solid var(--theme-foreground-faintest); }
  .admin-change-plan > div:first-child { border-top: 0; }
  .admin-lifecycle-evidence { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .admin-lifecycle-evidence > div:nth-child(3) { border-left: 0; border-top: 1px solid var(--theme-foreground-faintest); }
  .admin-lifecycle-evidence > div:nth-child(4) { border-top: 1px solid var(--theme-foreground-faintest); }
  .admin-lifecycle-policy { grid-template-columns: 1fr; }
  .admin-audit-ledger > header { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .admin-audit-ledger > header > div:last-child { grid-column: 1 / -1; border-top: 1px solid var(--theme-foreground-faintest); border-left: 0; }
  .admin-audit-table thead { display: none; }
  .admin-audit-table, .admin-audit-table tbody, .admin-audit-table tr, .admin-audit-table td { display: block; width: 100%; }
  .admin-audit-table tr { padding: 0.5rem 0; border-top: 1px solid var(--theme-foreground-faintest); }
  .admin-audit-table td { display: block; padding: 0.25rem 0.6rem; border-top: 0; }
  .admin-audit-table td:last-child { display: grid; }
  .admin-audit-table td::before { display: block; margin-bottom: 0.08rem; color: var(--theme-foreground-muted); content: attr(data-label); font-size: 0.56rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
  .pipeline-stage-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .pipeline-card {
    padding: 0.85rem;
  }
  .pipeline-card-top {
    gap: 0.75rem;
  }
}
</style>
