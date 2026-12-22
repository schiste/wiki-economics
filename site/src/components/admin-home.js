import {html} from "npm:htl@1.0.0";
import {nextButtons} from "./admin-panel.js";
import {actionName, ago, monthName} from "./admin-words.js";
import {editionName} from "./edition-name.js";

const WORK_WORDS = {running: "Working", queued: "In line", stuck: "Not responding", wikimedia: "Waiting for Wikimedia"};
const FILTERS = {all: "All", needs: "Needs me", moving: "Updating or waiting", ok: "Up to date", hidden: "Not public"};

export function taskList(tasks, {run, open}) {
  if (!tasks.length) return null;
  return [html`<h2>Needs you</h2>`, html`<ol class="admin-tasks">${tasks.map(({id, tone, title, text, wikis, next}) => html`<li class=${`is-${tone}`} data-task=${id}>
    <h3>${title}</h3><p>${text}</p>
    <div class="admin-buttons">${nextButtons(next, run, {scope: id})}
      ${wikis.slice(0, 8).map(wiki => html`<button type="button" class="admin-link" data-key=${`${id}:open:${wiki}`} onclick=${() => open(wiki)}>Open ${editionName(wiki)}</button>`)}${wikis.length > 8 ? html`<span>The other ${wikis.length - 8} are in the table below.</span>` : null}</div>
  </li>`)}</ol>`];
}

export function workList(work, {run}) {
  if (!work.length) return null;
  return [html`<h2>Happening now</h2>`, html`<ul class="admin-work">${work.map(({id, wiki, action, state, detail, percent, requestId, canStop, since, log}) => html`<li>
    <div><strong>${wiki ? editionName(wiki) + ": " : ""}${actionName(action)}</strong><span>${[WORK_WORDS[state], state === "running" ? detail : null, since ? `${state === "running" ? "Started" : "Requested"} ${ago(since)}` : null].filter(Boolean).join(". ")}</span></div>
    ${percent == null || state !== "running" ? null : html`<progress max="100" value=${percent} aria-label="Progress">${percent}%</progress>`}
    ${canStop ? html`<button type="button" class="admin-button" data-key=${`stop:${id}`} onclick=${() => run({action: "cancel", label: "Stop", options: {requestId, wiki},
      confirm: {text: "Finished steps are kept, so the job can continue later."}})}>Stop</button>` : null}
    ${log ? html`<details data-key=${`log:${id}`}><summary>Technical output</summary><pre>${log}</pre></details>` : null}
  </li>`)}</ul>`];
}

/** The language table. `view` keeps the search and filter between redraws. */
export function languageTable({languages, campaign}, view, {run, open, add}) {
  const matches = ({name, wiki, tone, isPublic}) =>
    `${name} ${wiki}`.toLowerCase().includes(view.search.trim().toLowerCase()) &&
    ({all: true, needs: ["bad", "act"].includes(tone), moving: ["work", "wait"].includes(tone), ok: tone === "ok", hidden: !isPublic})[view.filter];
  const body = html`<tbody></tbody>`;
  const empty = html`<p class="admin-empty">No language matches. Clear the search or choose “All”.</p>`;
  function fill() {
    const rows = languages.filter(matches);
    empty.hidden = rows.length > 0;
    body.replaceChildren(...rows.map(language => html`<tr>
      <th scope="row"><button type="button" class="admin-link" data-key=${`open:${language.wiki}`} onclick=${() => open(language.wiki)}>${language.name}</button></th>
      <td data-label="Status"><span class=${`admin-state is-${language.tone}`}>${language.label}</span></td>
      <td data-label="Public data">${monthName(language.month) ?? "Not yet"}</td>
      <td data-label="Updates">${language.updates}</td>
      <td>${nextButtons(language.next.slice(0, 1), run, {scope: `row:${language.wiki}`, main: false})}</td>
    </tr>`));
  }
  const search = html`<input type="search" placeholder="Name or code" aria-label="Find a language" data-key="search" value=${view.search}>`;
  const filter = html`<select aria-label="Show" data-key="filter">${Object.entries(FILTERS).map(([value, label]) => html`<option value=${value} selected=${value === view.filter}>${label}</option>`)}</select>`;
  search.addEventListener("input", () => { view.search = search.value; fill(); });
  filter.addEventListener("change", () => { view.filter = filter.value; fill(); });
  fill();
  return [html`<div class="admin-heading"><h2>Languages</h2><button type="button" class="admin-button" data-key="add" onclick=${add}>Add a language</button></div>`,
    html`<div class="admin-filters">${search}${filter}</div>`,
    html`<table class="admin-languages"><thead><tr><th>Language</th><th>Status</th><th>Public data through</th><th>Updates</th><th><span class="admin-hidden">Next step</span></th></tr></thead>${body}</table>`,
    empty,
    campaign ? html`<p class="admin-campaign">${campaign.published} of the ${campaign.total} largest Wikipedias are public.
      ${campaign.canAdvance ? html`<button type="button" class="admin-button" data-key="campaign" onclick=${() => run(campaign.step)}>Test the next one</button>` : null}</p>` : null];
}
