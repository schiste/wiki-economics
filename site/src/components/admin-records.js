import {html} from "npm:htl@1.0.0";
import {explainFailure} from "./admin-failures.js";
import {operationState} from "./operation-state.js";
import {actionName, ago} from "./admin-words.js";
import {editionName} from "./edition-name.js";

const RESULTS = {succeeded: "Done", failed: "Failed", cancelled: "Stopped", interrupted: "Interrupted", superseded: "Replaced by a later job", accepted: "Accepted", queued: "In line"};

const TOOLS = [
  {action: "artifact-scrub", label: "Verify published files", text: "Re-read every public file and compare it with its recorded fingerprint. Runs by itself every month."},
  {action: "publication-preflight", label: "Check before publishing", text: "Test whether the finished results can be published together. Changes nothing."},
  {action: "publication-recovery-audit", label: "Check publishing health", text: "Look for traces of an interrupted publishing. Changes nothing."},
  {action: "site", label: "Rebuild the website", text: "Build the public pages again from the data already published.", confirm: {text: "The data does not change. Readers get the rebuilt pages when it succeeds."}},
  {action: "merge", label: "Rebuild combined files", text: "Join the results of every language again, without publishing."},
  {action: "recover-admin", label: "Restart a stuck job", text: "Put a job back in line after its worker stopped responding for ten minutes."},
  {action: "fleet-recover", label: "Restart stuck workers", text: "Release languages held by an automatic worker that disappeared.", confirm: {text: "Work that is still running is not touched."}},
].map(tool => ({...tool, options: {}}));

/** Finished jobs from the server, plus requests it refused, newest first. */
export function recentRecords(status, receipts, only = null) {
  const seen = new Set();
  const finished = [...(status.adminOperations?.recent ?? []), ...(status.adminRuns?.recent ?? [])]
    .filter(entry => {
      const id = entry.requestId ?? entry.runId;
      return !seen.has(id) && seen.add(id);
    })
    .map(entry => ({id: entry.requestId ?? entry.runId, action: entry.action, wiki: entry.wiki ?? null, state: operationState(entry),
      time: entry.finishedAt ?? entry.updatedAt ?? null, by: entry.requestedBy ?? null, text: explainFailure(entry.remediationCode, entry.errorSummary ?? entry.error, entry.remediation), log: Array.isArray(entry.log) ? entry.log.join("") : null}));
  const refused = receipts.filter(({requestId, state}) => !requestId && state === "failed")
    .map(({id, action, wiki, detail, updatedAt}) => ({id, action, wiki, state: "refused", time: updatedAt, by: null, text: detail, log: null}));
  return [...finished, ...refused].filter(({wiki}) => !only || wiki === only)
    .sort((a, b) => Date.parse(b.time ?? 0) - Date.parse(a.time ?? 0)).slice(0, 25);
}

export function recordList(records) {
  if (!records.length) return [html`<h2>Recent activity</h2>`, html`<p class="admin-empty">Nothing has run yet. Jobs you start appear here with their result.</p>`];
  return [html`<h2>Recent activity</h2>`, html`<ul class="admin-records">${records.map(({id, action, wiki, state, time, by, text, log}) => html`<li>
    <details data-key=${`record:${id}`}><summary><span>${wiki ? editionName(wiki) + ": " : ""}${actionName(action)}</span>
      <strong class=${["failed", "refused", "interrupted"].includes(state) ? "is-bad" : null}>${state === "refused" ? "Not started" : RESULTS[state] ?? state}</strong>
      <time datetime=${time} title=${time}>${ago(time)}</time></summary>
      ${text ? html`<p>${text}</p>` : null}
      <p class="admin-reference">Reference ${id}${by ? `, started by ${by}` : ""}</p>
      ${log ? html`<pre>${log.slice(-6000)}</pre>` : null}</details></li>`)}</ul>`];
}

/** Tools nobody needs in a normal month, and the log of settings changes. */
export function toolList({audit, invalid}, {run}) {
  return html`<details data-key="tools" class="admin-more"><summary>Rarely needed tools</summary>
    <ul class="admin-tools">${TOOLS.map(tool => html`<li><button type="button" class="admin-button" data-key=${`tool:${tool.action}`} onclick=${() => run(tool)}>${tool.label}</button><span>${tool.text}</span></li>`)}</ul>
    <h3>Decisions on record</h3>
    ${invalid ? html`<p class="is-bad">${invalid} ${invalid === 1 ? "record does" : "records do"} not match its fingerprint and may have been altered.</p>` : null}
    ${audit.length ? html`<div class="admin-scroll"><table><thead><tr><th>When</th><th>Who</th><th>Decision</th><th>Fingerprint</th></tr></thead><tbody>${audit.map(event => html`<tr>
      <td title=${event.recordedAt}>${ago(event.recordedAt)}</td><td>${event.operator}</td>
      <td>${event.wiki ? editionName(event.wiki) + ": " : ""}${actionName(event.action)}${event.phase ? `, ${event.phase}` : ""}</td>
      <td><code title=${event.eventSha256}>${event.eventSha256?.slice(0, 12)}</code></td></tr>`)}</tbody></table></div>` : html`<p class="admin-empty">No decision has been recorded yet.</p>`}
  </details>`;
}
