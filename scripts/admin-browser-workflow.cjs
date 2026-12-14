#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const {
  Cdp,
  evaluate,
  launchChrome,
  startServer,
  terminateChild,
  waitFor,
} = require("./browser-performance.cjs");

function assertContract(condition, message, evidence) {
  if (!condition) {
    throw new Error(`${message}${evidence == null ? "" : `: ${JSON.stringify(evidence)}`}`);
  }
}

async function runAdminBrowserWorkflow({distDir}) {
  const manifestName = fs.readdirSync(path.join(distDir, "_file", "data"))
    .find((name) => /^manifest\.[a-f0-9]+\.json$/.test(name));
  if (!manifestName) throw new Error("built admin fixture has no manifest attachment");
  const manifest = JSON.parse(fs.readFileSync(path.join(distDir, "_file", "data", manifestName), "utf8"));
  const wikiLifecycle = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../config/wiki-lifecycle.json"), "utf8"));
  let operation = null;
  let statusReadsAfterQueue = 0;
  const apiRequests = [];
  const apiPayloads = [];
  const {server, origin} = await startServer(distDir, {
    handleRequest(request, response) {
      const url = new URL(request.url, origin || "http://localhost");
      if (url.pathname.startsWith("/admin-assets/")) {
        request.url = `${url.pathname.slice("/admin-assets".length)}${url.search}`;
        return false;
      }
      if (url.pathname.startsWith("/admin-api/")) apiRequests.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/admin-api/status" && request.method === "GET") {
        if (operation) statusReadsAfterQueue += 1;
        if (operation && statusReadsAfterQueue >= 2) {
          operation = {...operation, state: "succeeded",
            stage: operation.action === "publication-preflight" ? "preflight complete" : "promotion complete",
            updatedAt: "2026-09-06T12:01:00Z", finishedAt: "2026-09-06T12:01:00Z"};
        }
        const queued = operation?.state === "queued" ? [operation] : [];
        const recent = operation?.state === "succeeded" ? [operation] : [];
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          manifest,
          lifecycleRevision: "a".repeat(64),
          runner: {label: "fixture runner"},
          wikiLifecycle,
          wikiStates: {
            ...(manifest.lifecycle?.wikis || {}),
            dewiki: {publication: "hidden", refresh: "qualification", fleet_resource_class: "medium_large"},
          },
          refreshWikis: [],
          publishedWikis: Object.keys(manifest.wikis || {}),
          supportedWikis: [...Object.keys(manifest.wikis || {}), "dewiki"],
          wikiJobs: {}, wikiJobHistory: {}, snapshotPlans: [], qualifications: {
            dewiki: [{
              wiki: "dewiki", snapshot: "2026-08", runId: "qualified-dewiki", structurallyValid: true,
              qualifiedAtUnix: 1788526634, cutoffDate: "2026-08", artifactCount: 10,
              artifactBytes: 704892841, artifactRows: 118027706,
            }],
          },
          adminOperations: {executionMode: "queue", counts: {queued: queued.length, running: 0}, queued, running: [], recent},
          adminRuns: {active: null, recent: []},
          fleet: {counts: {quarantined: 5}, work: ["frwiki", "itwiki", "nlwiki", "ptwiki", "svwiki"].map((wiki) => ({
            wiki, state: "quarantined", snapshot: "2026-08", taskId: `${wiki}-task`,
            error: "workload profile Large has not completed production qualification",
          })), quarantine: [], recentFailures: []},
          freshness: {status: "healthy", alerts: [], summary: {}},
          operationalTruth: {
            public: {status: "healthy", alerts: [], scrub: {state: "valid"}},
            pipeline: {
              status: "degraded",
              issues: [],
              blockerGroups: [{
                code: "workload_profile_unqualified",
                summary: "The selected workload profile has not passed production qualification for this workload.",
                remediation: "Run the profile qualification before retrying these projects.",
                retryable: false,
                affectedWikis: ["frwiki", "itwiki", "nlwiki", "ptwiki", "svwiki"],
                states: ["quarantined"],
              }],
            },
            infrastructure: {status: "available", issues: [], activeRequests: []},
            wikis: {
              dewiki: {
                wiki: "dewiki",
                lifecycle: {publication: "hidden", refresh: "qualification"},
                snapshots: {latestAvailable: "2026-08", candidate: "2026-08", qualification: "2026-08", ready: null, published: null, cutoff: "2026-08"},
                candidate: null,
                qualification: {wiki: "dewiki", snapshot: "2026-08", runId: "qualified-dewiki", structurallyValid: true, artifactCount: 10, artifactBytes: 704892841},
                ready: null,
                activePublished: null,
                metrics: {candidate: {expected: [], present: [], missing: [], complete: true}, published: {expected: [], present: [], missing: [], complete: false}, details: []},
                quality: {summary: {healthy: 0, warning: 0, critical: 0, unavailable: 0}, metrics: [], signals: [], anomalies: []},
                issues: [], allowedActions: [],
              },
            }
          },
          lifecycleAudit: {events: [], invalid: []}
        }));
        return true;
      }
      if (url.pathname === "/admin-api/publication-preflight" && request.method === "POST") {
        operation = {
          requestId: "admin-e2e-preflight",
          action: "publication-preflight",
          state: "queued",
          requestedAt: "2026-09-06T12:00:00Z",
          updatedAt: "2026-09-06T12:00:00Z"
        };
        statusReadsAfterQueue = 0;
        response.writeHead(202, {"content-type": "application/json"});
        response.end(JSON.stringify({queued: true, requestId: operation.requestId, operation}));
        return true;
      }
      if (url.pathname === "/admin-api/promote-qualification" && request.method === "POST") {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => { body += chunk; });
        request.on("end", () => {
          apiPayloads.push(JSON.parse(body));
          operation = {
            requestId: "admin-e2e-promote-dewiki",
            runId: "admin-e2e-promote-dewiki",
            wiki: "dewiki",
            action: "promote-qualification",
            state: "queued",
            requestedAt: "2026-09-06T12:00:00Z",
            updatedAt: "2026-09-06T12:00:00Z"
          };
          statusReadsAfterQueue = 0;
          response.writeHead(202, {"content-type": "application/json"});
          response.end(JSON.stringify({queued: true, requestId: operation.requestId, operation}));
        });
        return true;
      }
      return false;
    }
  });

  let chrome;
  let userData;
  let cdp;
  try {
    const launched = await launchChrome({budgets: {reference_device: {javascript_heap_limit_mib: 512}}});
    ({chrome, userData} = launched);
    const target = await fetch(`http://127.0.0.1:${launched.port}/json/new?about:blank`, {method: "PUT"}).then((response) => response.json());
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await Promise.all([cdp.send("Page.enable"), cdp.send("Runtime.enable")]);
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "globalThis.__adminAlertCalls=0;globalThis.alert=()=>{globalThis.__adminAlertCalls+=1}"
    });
    await cdp.send("Page.navigate", {url: `${origin}/admin`});
    await waitFor(cdp, "document.readyState === 'complete'");
    await waitFor(cdp, "document.querySelectorAll('[data-admin-view-tab]').length === 4");
    await evaluate(cdp, "document.querySelector('[data-admin-view-tab=runs]').click()");
    await evaluate(cdp, "window.scrollTo(0, document.documentElement.scrollHeight)");
    await waitFor(cdp, "document.querySelector('.admin-operation-receipts')?.getClientRects().length > 0");
    const operationReceiptPanel = await evaluate(cdp, `({
      heading: document.querySelector('#operation-receipts-title')?.textContent,
      emptyMessage: document.querySelector('.admin-operation-receipts.empty strong')?.textContent,
      liveRegion: Boolean(document.querySelector('.admin-operation-receipt-list[aria-live=polite], .admin-operation-receipts[aria-live=polite]')),
      selected: document.querySelector('[data-admin-view-tab=runs]')?.getAttribute('aria-selected')
    })`);
    assertContract((operationReceiptPanel.heading === "Operation receipts"
      || operationReceiptPanel.emptyMessage === "No operator action receipts yet.")
      && operationReceiptPanel.liveRegion && operationReceiptPanel.selected === "true",
      "the Runs view does not expose accessible operation receipts", operationReceiptPanel);
    await evaluate(cdp, "document.querySelector('[data-admin-view-tab=overview]').click()");
    await waitFor(cdp, "document.querySelector('[data-admin-view-tab=overview]')?.getAttribute('aria-selected') === 'true'");
    await evaluate(cdp, "window.scrollTo(0, 0)");
    await waitFor(cdp, "!document.querySelector('[data-admin-view-tab=overview]').disabled");

    const initial = await evaluate(cdp, `({
      selected: Array.from(document.querySelectorAll('[data-admin-view-tab]')).filter(tab => tab.getAttribute('aria-selected') === 'true').map(tab => tab.dataset.adminViewTab),
      visible: Array.from(document.querySelectorAll('[data-admin-view]')).filter(section => section.getClientRects().length > 0).map(section => section.dataset.adminView),
      controlsValid: Array.from(document.querySelectorAll('[data-admin-view-tab]')).every(tab => document.getElementById(tab.getAttribute('aria-controls'))),
      liveRegion: Boolean(document.querySelector('[role=log][aria-live=polite], [role=status][aria-live=polite]'))
    })`);
    assertContract(initial.selected.length === 1 && initial.selected[0] === "overview", "overview is not the single default view", initial);
    assertContract(initial.visible.every((view) => view.split(' ').includes("overview")), "another focused view leaked into overview", initial);
    assertContract(initial.controlsValid && initial.liveRegion, "tab or receipt accessibility contract is incomplete", initial);
    await waitFor(cdp, "document.querySelector('#admin-decisions')?.textContent.includes('ready for approval')");
    const controlRoom = await evaluate(cdp, `({
      heading: document.querySelector('#admin-control-room')?.textContent,
      decisions: document.querySelector('#admin-decisions')?.textContent,
      primaryAction: document.querySelector('.admin-command-actions .primary')?.textContent
    })`);
    assertContract(controlRoom.heading?.includes("Updates need one decision")
      && controlRoom.heading.includes("Run the profile qualification before retrying these projects"),
      "the control room does not surface the blocking decision and its next action", controlRoom);
    assertContract(controlRoom.decisions?.includes("German Wikipedia") && controlRoom.decisions.includes("ready for approval")
      && controlRoom.decisions.includes("Review exact qualification"),
      "the qualification decision is not visible from the control room", controlRoom);
    assertContract(controlRoom.decisions?.includes("One setup constraint affects 5 projects")
      && controlRoom.decisions.includes("not 5 separate data failures"),
      "the shared setup constraint still looks like separate project failures", controlRoom);
    assertContract(controlRoom.primaryAction === "Review required decision",
      "the control room primary action does not lead to the blocking decision", controlRoom);

    const promotionControl = await evaluate(cdp, `(() => {
      const button = Array.from(document.querySelectorAll('#admin-decisions button')).find(node => node.textContent.includes('Review exact qualification'));
      return {found: Boolean(button), disabled: button?.disabled, label: button?.textContent.trim()};
    })()`);
    assertContract(promotionControl.found && !promotionControl.disabled,
      "the completed qualification has no enabled review action", promotionControl);
    await evaluate(cdp, "Array.from(document.querySelectorAll('#admin-decisions button')).find(button => button.textContent.includes('Review exact qualification')).click()");
    await waitFor(cdp, "document.querySelector('#admin-lifecycle-dewiki') !== null");
    const promotionSchedule = await evaluate(cdp, `(() => {
      const select = document.querySelector('#admin-lifecycle-dewiki select[aria-label="dewiki schedule after promotion"]');
      if (!select) return null;
      select.value = "scheduled";
      select.dispatchEvent(new Event("change", {bubbles: true}));
      return select.value;
    })()`);
    assertContract(promotionSchedule === "scheduled",
      "the promotion workflow did not select scheduled updates", promotionSchedule);
    const rowFloorReview = await evaluate(cdp, `(() => {
      const dossier = document.querySelector('#admin-lifecycle-dewiki')?.closest('.admin-pipeline-dossier');
      const button = Array.from(dossier?.querySelectorAll('.admin-stage-action button') || []).find(node => node.textContent.includes('Review row floors'));
      return {found: Boolean(button), disabled: button?.disabled};
    })()`);
    assertContract(rowFloorReview.found && !rowFloorReview.disabled,
      "the publication stage does not require reviewing row floors", rowFloorReview);
    const approvalBeforeReview = await evaluate(cdp, `(() => {
      const details = document.querySelector('#admin-lifecycle-dewiki .admin-lifecycle-row-floors');
      const button = details?.querySelector('button');
      return {found: Boolean(button), open: Boolean(details?.open), visible: Boolean(button?.checkVisibility())};
    })()`);
    assertContract(approvalBeforeReview.found && !approvalBeforeReview.open && !approvalBeforeReview.visible,
      "exact promotion is exposed before the row floors are opened", approvalBeforeReview);
    await evaluate(cdp, "Array.from(document.querySelector('#admin-lifecycle-dewiki').closest('.admin-pipeline-dossier').querySelectorAll('.admin-stage-action button')).find(button => button.textContent.includes('Review row floors')).click()");
    await waitFor(cdp, "document.querySelector('#admin-lifecycle-dewiki .admin-lifecycle-row-floors')?.open === true");
    const reviewedFloorCount = await evaluate(cdp, "document.querySelectorAll('#admin-lifecycle-dewiki .admin-lifecycle-row-floors input').length");
    assertContract(reviewedFloorCount > 0, "promotion review does not expose per-dataset row floors", reviewedFloorCount);
    await evaluate(cdp, "Array.from(document.querySelectorAll('#admin-lifecycle-dewiki .admin-lifecycle-row-floors .admin-lifecycle-actions button')).find(button => button.textContent.includes('Approve exact qualification')).click()");
    await waitFor(cdp, "document.querySelector('.admin-approval-dialog')?.open === true");
    const approvalDialog = await evaluate(cdp, `({
      title: document.querySelector('.admin-approval-dialog h2')?.textContent,
      summary: document.querySelector('.admin-approval-summary')?.textContent,
      facts: document.querySelector('.admin-approval-facts')?.textContent,
      status: document.querySelector('.admin-approval-status')?.textContent,
      token: document.querySelector('.admin-approval-token code')?.textContent,
      submitDisabled: document.querySelector('.admin-approval-submit')?.disabled
    })`);
    assertContract(approvalDialog.title?.includes("German Wikipedia")
      && approvalDialog.summary?.includes("public site changes only after")
      && approvalDialog.facts?.includes("No immediate public change")
      && approvalDialog.status?.includes("Not submitted")
      && approvalDialog.token === "promote dewiki"
      && approvalDialog.submitDisabled,
    "the promotion approval dialog does not clearly describe its unregistered state", approvalDialog);
    await evaluate(cdp, `(() => {
      const input = document.querySelector('.admin-approval-dialog input');
      input.value = 'promote dewiki';
      input.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('.admin-approval-submit').click();
    })()`);
    await waitFor(cdp, "JSON.parse(localStorage.getItem('wiki-economics.admin.operation-receipts.v2') || 'null')?.receipts?.some(entry => entry.requestId === 'admin-e2e-promote-dewiki' && entry.state === 'succeeded')", 10000);
    await waitFor(cdp, "document.querySelector('.admin-approval-status.success')?.textContent.includes('admin-e2e-promote-dewiki')");
    const registeredApproval = await evaluate(cdp, `({
      status: document.querySelector('.admin-approval-status.success')?.textContent,
      closeLabel: document.querySelector('.admin-approval-cancel')?.textContent,
      receiptLabel: document.querySelector('.admin-approval-submit')?.textContent
    })`);
    assertContract(registeredApproval.status?.includes("dewiki approval registered")
      && registeredApproval.status.includes("queued for a worker")
      && registeredApproval.closeLabel === "Close"
      && registeredApproval.receiptLabel === "View in Runs & logs",
    "the approval dialog did not retain a clear authenticated request receipt", registeredApproval);
    await evaluate(cdp, "document.querySelector('.admin-approval-cancel').click()");
    assertContract(apiRequests.includes("POST /admin-api/promote-qualification"),
      "the qualification decision did not submit the exact promotion operation", apiRequests);
    assertContract(apiPayloads.some((payload) => payload.wiki === "dewiki"
      && payload.version === "2026-08"
      && payload.qualificationRunId === "qualified-dewiki"
      && payload.refresh === "scheduled"
      && payload.lifecycleRevision === "a".repeat(64)),
    "the promotion request omitted an immutable qualification or lifecycle identity", apiPayloads);

    await evaluate(cdp, "document.querySelector('[data-admin-view-tab=wikis]').click()");
    await waitFor(cdp, "document.querySelector('[data-admin-view-tab=wikis]').getAttribute('aria-selected') === 'true'");
    await evaluate(cdp, "document.querySelector('.admin-wiki-combobox').focus()");
    await waitFor(cdp, "document.activeElement?.classList.contains('admin-wiki-combobox')");
    const launchNavigation = await evaluate(cdp, `({
      view: new URL(location.href).searchParams.get('view'),
      focused: document.activeElement?.classList.contains('admin-wiki-combobox'),
      startHeading: document.querySelector('#admin-start-work')?.textContent
    })`);
    assertContract(launchNavigation.view === "wikis" && launchNavigation.focused
      && launchNavigation.startHeading.includes("Start work"),
      "the Projects view did not expose and focus the guided run launcher", launchNavigation);

    await evaluate(cdp, "document.querySelector('[data-admin-view-tab=overview]').click()");
    await evaluate(cdp, "document.querySelector('[data-admin-view-tab=overview]').focus()");
    await cdp.send("Input.dispatchKeyEvent", {type: "keyDown", key: "ArrowRight", code: "ArrowRight"});
    await cdp.send("Input.dispatchKeyEvent", {type: "keyUp", key: "ArrowRight", code: "ArrowRight"});
    await waitFor(cdp, "document.querySelector('[data-admin-view-tab=wikis]').getAttribute('aria-selected') === 'true'");
    const keyboard = await evaluate(cdp, `({
      view: new URL(location.href).searchParams.get('view'),
      focus: document.activeElement?.dataset?.adminViewTab,
      visible: Array.from(document.querySelectorAll('[data-admin-view]')).filter(section => section.getClientRects().length > 0).map(section => section.dataset.adminView)
    })`);
    assertContract(keyboard.view === "wikis" && keyboard.focus === "wikis", "keyboard navigation did not preserve focus and URL state", keyboard);
    assertContract(keyboard.visible.every((view) => view.split(' ').includes("wikis")), "wiki view leaked unrelated sections", keyboard);
    const operationalTruth = await evaluate(cdp, `({
      qualification: Array.from(document.querySelectorAll('.admin-pipeline-row')).find(row => row.textContent.includes('dewiki'))?.textContent,
      blockerPanels: document.querySelectorAll('.admin-shared-blockers article').length,
      blockerText: document.querySelector('.admin-shared-blockers')?.textContent
    })`);
    assertContract(operationalTruth.qualification?.includes("Qualification ready"), "dewiki qualification is not visible as completed", operationalTruth);
    assertContract(operationalTruth.blockerPanels === 1 && operationalTruth.blockerText.includes("One setup constraint affects 5 projects"),
      "shared fleet failure was rendered as unrelated interventions", operationalTruth);

    await evaluate(cdp, "Array.from(document.querySelectorAll('.admin-pipeline-row')).find(row => row.textContent.includes('dewiki')).click()");
    await waitFor(cdp, "document.querySelector('#dewiki-stage-heading') && document.querySelectorAll('.admin-stage-ledger .admin-stage-row').length === 8");
    const stageLedger = await evaluate(cdp, `({
      labels: Array.from(document.querySelectorAll('.admin-stage-ledger .admin-stage-copy > strong')).map(node => node.textContent.trim()),
      statuses: Array.from(document.querySelectorAll('.admin-stage-ledger .admin-stage-status')).map(node => node.textContent.trim()),
      actions: Array.from(document.querySelectorAll('.admin-stage-ledger .admin-stage-action button')).map(button => ({label: button.textContent.trim(), disabled: button.disabled})),
      horizontalOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
    })`);
    assertContract(stageLedger.labels.join("|") === [
      "Select snapshot", "Fetch history", "Ingest metric input", "Compute core metrics",
      "Fetch patrol history", "Compute patrol metrics", "Validate candidate", "Publish",
    ].join("|"), "the project stage ledger does not match the real pipeline order", stageLedger);
    assertContract(stageLedger.statuses.slice(0, 7).every((status) => status === "Complete")
      && stageLedger.statuses[7] === "Approval needed", "qualified evidence is not represented accurately by stage", stageLedger);
    assertContract(stageLedger.actions.length === 8 && !stageLedger.actions.at(-1).disabled
      && stageLedger.actions.at(-1).label === "Review row floors",
      "each pipeline stage does not expose an appropriately gated control", stageLedger);
    assertContract(stageLedger.horizontalOverflow <= 16, "expanded stage controls overflow the desktop viewport", stageLedger);

    await evaluate(cdp, "document.querySelector('[data-admin-view-tab=overview]').click()");
    await waitFor(cdp, "Array.from(document.querySelectorAll('button')).some(button => button.textContent.includes('Run publication preflight') && !button.disabled)");
    await evaluate(cdp, "Array.from(document.querySelectorAll('button')).find(button => button.textContent.includes('Run publication preflight')).click()");
    await waitFor(cdp, "JSON.parse(localStorage.getItem('wiki-economics.admin.operation-receipts.v2') || 'null')?.receipts?.some(entry => entry.requestId === 'admin-e2e-preflight' && entry.state === 'succeeded')", 10000);
    const receipt = await evaluate(cdp, `({
      text: document.querySelector('.admin-operation-receipt')?.textContent,
      storage: JSON.parse(localStorage.getItem('wiki-economics.admin.operation-receipts.v2') || 'null'),
      stored: JSON.parse(localStorage.getItem('wiki-economics.admin.operation-receipts.v2') || 'null')?.receipts || [],
      alerts: globalThis.__adminAlertCalls
    })`);
    assertContract(receipt.stored.some((entry) => entry.requestId === "admin-e2e-preflight" && entry.state === "succeeded"),
      "the operation receipt did not survive server reconciliation", receipt);
    assertContract(receipt.storage?.schemaVersion === 2 && receipt.storage.owner === "local",
      "the operation receipt is not isolated in the current versioned session envelope", receipt.storage);
    assertContract(apiRequests.includes("POST /admin-api/publication-preflight"),
      "the operator action did not reach the admin API", apiRequests);
    assertContract(receipt.alerts === 0, "operator workflow opened a blocking browser alert", receipt);

    await evaluate(cdp, "document.querySelector('[data-admin-view-tab=wikis]').click()");
    await waitFor(cdp, "document.querySelector('.admin-stage-ledger')?.getClientRects().length > 0");
    await cdp.send("Emulation.setDeviceMetricsOverride", {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
    const mobile = await evaluate(cdp, `({
      viewport: document.documentElement.clientWidth,
      documentWidth: document.documentElement.scrollWidth,
      tabHeights: Array.from(document.querySelectorAll('[data-admin-view-tab]')).map(tab => tab.getBoundingClientRect().height),
      stageButtonHeights: Array.from(document.querySelectorAll('.admin-stage-ledger .admin-stage-action button')).map(button => button.getBoundingClientRect().height)
    })`);
    assertContract(mobile.documentWidth <= mobile.viewport, "admin page overflows the mobile viewport", mobile);
    assertContract(mobile.tabHeights.every((height) => height >= 44), "mobile view tabs miss the 44px touch target", mobile);
    assertContract(mobile.stageButtonHeights.every((height) => height >= 44), "mobile stage controls miss the 44px touch target", mobile);

    return {schema_version: 1, views: 4, keyboard_navigation: true, durable_receipt: true,
      blocking_alerts: receipt.alerts, mobile_viewport: mobile.viewport, mobile_document_width: mobile.documentWidth};
  } finally {
    cdp?.close();
    if (chrome) await terminateChild(chrome);
    await new Promise((resolve) => server.close(resolve));
    if (userData) fs.rmSync(userData, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  }
}

function parseArguments(argv) {
  if (argv.length !== 2 || argv[0] !== "--dist-dir") {
    throw new Error("usage: admin-browser-workflow.cjs --dist-dir PATH");
  }
  return {distDir: path.resolve(argv[1])};
}

if (require.main === module) {
  runAdminBrowserWorkflow(parseArguments(process.argv.slice(2)))
    .then((report) => process.stdout.write(`${JSON.stringify(report, null, 2)}\n`))
    .catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
}

module.exports = {parseArguments, runAdminBrowserWorkflow};
