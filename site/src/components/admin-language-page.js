import {html} from "npm:htl@1.0.0";
import {isFileProblem, isUnusualNumber} from "./admin-checks.js";
import {deriveProjectPipelineStages, formatCount} from "./admin-console.js";
import {openDialog} from "./admin-dialog.js";
import {nextButtons} from "./admin-panel.js";
import {datasetName, settingsFields} from "./admin-settings.js";
import {monthName} from "./admin-words.js";

const STEP_ACTIONS = {source: "fetch", ingest: "ingest", metrics: "compute", patrol_source: "patrol-fetch", patrol_metrics: "patrol-compute"};
const STEP_WORDS = {complete: "Done", running: "Working", blocked: "Failed", waiting: "Later", ready: "Next"};

/** Everything the language page draws, as plain data. */
export function languageDetail(status, language, work, manifest) {
  const {wiki} = language;
  const truth = status.operationalTruth?.wikis?.[wiki] ?? {};
  const lifecycle = status.wikiLifecycle?.wikis?.[wiki] ?? status.wikiStates?.[wiki] ?? truth.lifecycle ?? {};
  const active = work.some(entry => entry.wiki === wiki);
  const steps = deriveProjectPipelineStages({candidate: truth.candidate, truth, lifecycle, operationActive: active,
    manifestWiki: manifest?.wikis?.[wiki], publicationPreflight: status.operationalTruth?.public?.publication?.preflight});
  return {
    language, lifecycle, active, revision: status.lifecycleRevision, contract: status.wikiLifecycle?.publication_contract,
    // Downloads are deleted once used, so a finished later step proves the earlier ones.
    steps: steps.map(({id, label, status: state, actionAllowed, blockedReason}, i) => ({id, label, actionAllowed, blockedReason,
      state: ["ready", "waiting"].includes(state) && steps.slice(i + 1).some(later => later.status === "complete") ? "complete" : state})),
    snapshots: truth.snapshots ?? {}, metrics: truth.metrics?.details ?? [],
    mismatched: [...new Set((truth.quality?.anomalies ?? []).filter(isFileProblem).map(({metric}) => metric))],
    unusual: (truth.quality?.anomalies ?? []).filter(isUnusualNumber).map(({metric, message}) => ({metric, message})),
    qualification: truth.qualification ?? null, ready: truth.ready ?? null, activeRun: truth.activePublished?.run_id ?? null,
    failure: truth.candidate?.state === "failed" ? {error: truth.candidate.error, retryable: truth.candidate.retryable, runId: truth.candidate.runId} : null,
  };
}

/** The approval that turns a private test into a public language. */
export function approveLanguage({language, lifecycle, qualification, revision, contract}, send) {
  const {fields, values} = settingsFields(language.wiki, lifecycle, contract, {approving: true});
  return openDialog({
    title: `Approve ${language.name}`,
    text: "The tested data becomes a candidate for publication. Readers see it only after the next publishing.",
    facts: [["Data through", monthName(qualification.snapshot)], ["Files checked", formatCount(qualification.artifactCount)], ["Test", qualification.runId]],
    fields, word: language.wiki, confirmLabel: "Approve",
    onConfirm: () => send("promote-qualification", {wiki: language.wiki, version: qualification.snapshot,
      qualificationRunId: qualification.runId, lifecycleRevision: revision, ...values()}),
  });
}

function advanced(detail, run) {
  const {language: {wiki, isPublic, testing}, steps, snapshots, ready, activeRun, failure, active, lifecycle} = detail;
  const unpublished = ready?.run_id && ready.run_id !== activeRun;
  const month = snapshots.candidate ?? snapshots.published;
  const tools = [
    ...steps.filter(({id}) => STEP_ACTIONS[id]).map(({id, label, actionAllowed, blockedReason}) =>
      ({action: STEP_ACTIONS[id], label, text: blockedReason ?? "Run this step alone.", disabled: !actionAllowed, options: {wiki, ...(id === "source" && month ? {version: month} : {})}})),
    {action: "patrol-rebuild", label: "Rebuild patrol data", text: "Download the patrol log again and recalculate it.", options: {wiki}},
    {action: "cleanup", label: "Clean up", text: "Delete temporary files left by interrupted jobs.", options: {wiki}},
    ...(isPublic && month && lifecycle.refresh !== "paused" ? [{action: "rebuild-candidate", label: "Rebuild everything", text: `Calculate ${monthName(month)} again from the start.`,
      options: {wiki, version: month, candidateRunId: ready?.run_id}, confirm: {word: wiki, text: "The current result is kept. The new one is published only after you publish it."}}] : []),
    ...(unpublished ? [{action: "retire-candidate", label: "Discard the unpublished result", text: `Remove the ${monthName(ready.snapshot)} result that is waiting to be published.`,
      options: {wiki, version: ready.snapshot, candidateRunId: ready.run_id}, confirm: {word: wiki, text: "The public data does not change. Getting this result back means calculating it again."}}] : []),
    ...(failure?.retryable === false ? [{action: testing ? "qualify" : "run", label: "Try again anyway", text: "The server expects the same failure unless the cause was fixed.",
      options: {wiki, acknowledgeBlockedRetry: true}, confirm: {text: "Only continue if the cause of the failure has been fixed."}}] : []),
  ];
  return html`<details data-key="advanced" class="admin-more"><summary>Advanced</summary>
    <ul class="admin-tools">${tools.map(tool => html`<li><button type="button" class="admin-button" data-key=${`tool:${tool.action}`} disabled=${active || tool.disabled}
      onclick=${() => run(tool)}>${tool.label}</button><span>${tool.text}</span></li>`)}</ul>
    ${failure ? html`<p>Technical message from ${failure.runId}:</p><pre>${failure.error}</pre>` : null}
  </details>`;
}

/** One language: where it stands, what to do, and its settings. */
export function languagePage(detail, {run, send, back, saved}) {
  const {language, lifecycle, steps, metrics, mismatched, unusual, active, revision, contract} = detail;
  const {wiki, name, isPublic, testing} = language;
  const settings = settingsFields(wiki, lifecycle, contract);
  const form = html`<form class="admin-form" novalidate>${settings.fields}<div class="admin-buttons"><button type="submit" class="admin-button" data-key="save" disabled=${active}>Save settings</button></div></form>`;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const result = await send("update-lifecycle", {wiki, operation: "configure", lifecycleRevision: revision, ...settings.values()});
    if (result?.ok) saved();
  });
  const schedule = (operation, refresh, label) => html`<button type="button" class="admin-button" data-key=${`schedule:${label}`} disabled=${active}
    onclick=${() => send("update-lifecycle", {wiki, operation, lifecycleRevision: revision, ...(refresh ? {refresh} : {})})}>${label}</button>`;
  return html`<div>
    <button type="button" class="admin-back" data-key="back" onclick=${back}>Back to all languages</button>
    <h2 tabindex="-1">${name}</h2>
    <p class="admin-lead"><span class=${`admin-state is-${language.tone}`}>${language.label}</span> ${language.detail}</p>
    <div class="admin-buttons">${nextButtons(language.next, run, {scope: wiki})}</div>
    <dl class="admin-facts">
      <div><dt>Readers see data through</dt><dd>${monthName(language.month) ?? "Nothing yet"}</dd></div>
      <div><dt>Newest month from Wikimedia</dt><dd>${monthName(detail.snapshots.latestAvailable) ?? "Unknown"}</dd></div>
      <div><dt>Updates</dt><dd>${testing ? "Off until approved" : language.updates}</dd></div>
      ${isPublic && language.month ? html`<div><dt>Public page</dt><dd><a href=${`/labor?wiki=${wiki}`} target="_blank" rel="noopener">See what readers see</a></dd></div>` : null}
    </dl>
    ${mismatched.length ? html`<h3>Files that fail their check</h3><p>These results do not match the record made when they were calculated: ${mismatched.map(metric => datasetName(metric)).join(", ")}.</p>` : null}
    ${unusual.length ? html`<h3>Unusual numbers</h3><ul>${unusual.map(({metric, message}) => html`<li>${metric ? datasetName(metric) + ": " : ""}${message}</li>`)}</ul>` : null}
    <h3>Progress of the latest update</h3>
    <ol class="admin-steps">${steps.map(({label, state}) => html`<li class=${`is-${state}`}><span>${label}</span><strong>${STEP_WORDS[state] ?? state}</strong></li>`)}</ol>
    <h3>Settings</h3>
    ${isPublic ? html`<div class="admin-buttons">${lifecycle.refresh === "paused"
      ? [schedule("resume", "scheduled", "Turn automatic updates on"), schedule("resume", "manual", "Update only when I ask")]
      : schedule("pause", null, "Pause updates")}</div>` : null}
    ${form}
    ${metrics.length ? html`<details data-key="files" class="admin-more"><summary>Published statistics</summary><div class="admin-scroll"><table>
      <thead><tr><th>Statistic</th><th>Rows</th><th>From</th><th>To</th></tr></thead>
      <tbody>${metrics.map(({id, publishedRows, publishedReady, minimumDate, maximumDate}) => html`<tr><td>${datasetName(id)}</td>
        <td>${publishedReady ? formatCount(publishedRows) : "Missing"}</td><td>${minimumDate ?? ""}</td><td>${maximumDate ?? ""}</td></tr>`)}</tbody></table></div></details>` : null}
    ${advanced(detail, run)}
  </div>`;
}
