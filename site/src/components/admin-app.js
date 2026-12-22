import {html} from "npm:htl@1.0.0";
import {addLanguage} from "./admin-add-language.js";
import {createAdminClient} from "./admin-client.js";
import {openDialog} from "./admin-dialog.js";
import {languageTable, taskList, workList} from "./admin-home.js";
import {approveLanguage, languageDetail, languagePage} from "./admin-language-page.js";
import {currentWork, listLanguages} from "./admin-languages.js";
import {createPanel} from "./admin-panel.js";
import {recentRecords, recordList, toolList} from "./admin-records.js";
import {adminSummary} from "./admin-summary.js";
import {adminTasks} from "./admin-tasks.js";
import {actionName} from "./admin-words.js";
import {editionName} from "./edition-name.js";

const CAMPAIGN = {action: "onboard-top50", label: "Test the next one",
  text: "The largest Wikipedia that is not here yet is tested privately, then the next one, one at a time. Monthly updates start only after you approve each language."};

/** The question an action asks before it runs, or null when it runs directly. */
function question({action, label, options = {}, confirm}, languages) {
  if (!confirm) return null;
  const language = languages.find(({wiki}) => wiki === options.wiki)?.name;
  return {title: language ? `${language}: ${label.replace(/^./, letter => letter.toLowerCase())}?` : `${label}?`,
    text: confirm.text, word: confirm.word ?? null, confirmLabel: label === "Stop" ? "Stop the job" : label,
    facts: options.version ? [["Month", options.version]] : [], action};
}

/** What to say when there is no status to show. */
function connection({phase, status, auth}) {
  if (phase === "loading") return html`<h1>Loading the current state…</h1>`;
  if (phase === "signed-out") return [html`<h1>Sign in to manage the languages</h1>`, html`<p><a class="admin-button is-main" href=${auth?.loginUrl ?? "/admin/login"}>Sign in with Wikimedia</a></p>`];
  if (!status) return [html`<h1>The admin server does not answer</h1>`, html`<p>This page tries again by itself. On your own computer, start the server with <code>scripts/dev.sh</code>.</p>`];
  return null;
}

/** The whole admin page. Returns its element; polling stops with `invalidation`. */
export function adminApp({api, manifest, invalidation}) {
  const view = {search: "", filter: "all"};
  const notice = html`<p class="admin-notice" role="status" aria-live="polite"></p>`;
  const offline = html`<p class="admin-offline" hidden>The connection is lost. This is the last known state; the page tries again by itself.</p>`;
  const session = html`<p class="admin-session"></p>`;
  const summary = createPanel("admin-summary", "Summary");
  const tasks = createPanel("admin-needs", "Needs you");
  const work = createPanel("admin-now", "Happening now");
  const table = createPanel("admin-table", "Languages");
  const language = createPanel("admin-language", "Language");
  const records = createPanel("admin-recent", "Recent activity");
  const tools = createPanel("admin-tools-panel", "Rarely needed tools");
  let state = {phase: "loading"};
  let languages = [];

  const selected = () => languages.find(({wiki}) => wiki === new URL(location.href).searchParams.get("wiki")) ?? null;

  async function send(action, options) {
    const result = await client.send(action, options);
    if (result) notice.textContent = result.ok ? `${actionName(action)}: request accepted.` : `${actionName(action)} was not started. ${result.message}`;
    return result;
  }

  function run(step) {
    if (step.action === "promote-qualification") return approveLanguage(detail(step.options.wiki), send);
    const ask = question(step, languages);
    if (ask) return openDialog({...ask, onConfirm: () => send(step.action, step.options)});
    return send(step.action, step.options);
  }

  function redraw() {
    language.reset();
    draw();
  }

  function open(wiki) {
    // The page has a <base>, so a relative "?wiki=" would leave /admin.
    const url = new URL(location.href);
    if (wiki) url.searchParams.set("wiki", wiki); else url.searchParams.delete("wiki");
    history.pushState(null, "", url);
    redraw();
    scrollTo(0, 0);
    root.querySelector(wiki ? ".admin-language h2" : "h1")?.focus({preventScroll: true});
  }

  const detail = wiki => languageDetail(state.status, languages.find(entry => entry.wiki === wiki), currentWork(state.status), state.status.manifest ?? manifest);

  function drawSession() {
    const {auth} = state;
    const name = auth?.user?.name ?? auth?.user?.username;
    session.replaceChildren(...(auth?.logoutUrl && state.phase !== "signed-out"
      ? [name ? `Signed in as ${name}. ` : "", html`<a href=${auth.logoutUrl} onclick=${signOut}>Sign out</a>`] : []));
  }

  function draw() {
    const {phase, status, receipts} = state;
    drawSession();
    offline.hidden = phase !== "offline" || !status;
    const panels = [tasks, work, table, language, records, tools];
    if (phase === "signed-out" || !status) {
      languages = [];
      summary.update({phase}, () => connection(state));
      for (const panel of panels) panel.update(null);
      return;
    }
    const now = currentWork(status);
    const minute = Math.floor(Date.now() / 60000);
    languages = listLanguages(status, now);
    const current = selected();
    const todo = adminTasks(status, languages, now);
    const lead = adminSummary(status, languages, todo, now);
    const list = current ? now.filter(({wiki}) => wiki === current.wiki) : now;
    const recent = recentRecords(status, receipts, current?.wiki);
    summary.update(current ? null : {lead}, () => [html`<h1 tabindex="-1">${lead.headline}</h1>`, html`<p>${lead.detail}</p>`]);
    tasks.update(current || !todo.length ? null : todo, () => taskList(todo, {run, open}));
    work.update(list.length ? {list, minute} : null, () => workList(list, {run}));
    const top = status.top50Onboarding;
    const campaign = top && top.total > top.published ? {published: top.published, total: top.total, canAdvance: top.canAdvance && status.executionMode !== "direct",
      step: {action: CAMPAIGN.action, label: CAMPAIGN.label, options: {lifecycleRevision: status.lifecycleRevision}, confirm: {text: CAMPAIGN.text}}} : null;
    table.update(current ? null : {campaign, rows: languages.map(({detail: _, ...row}) => row)}, () => languageTable({languages, campaign}, view, {run, open, add}));
    const page = current && detail(current.wiki);
    language.update(page, () => languagePage(page, {run, send, back: () => open(null), saved: redraw}));
    records.update({recent, minute}, () => recordList(recent));
    const audit = {audit: status.lifecycleAudit?.events ?? [], invalid: [status.lifecycleAudit?.invalid ?? []].flat().length};
    tools.update(current ? null : {audit, minute}, () => [toolList(audit, {run})]);
  }

  function add() {
    addLanguage({supported: status().supportedWikis ?? [], known: new Set(languages.map(({wiki}) => wiki)), revision: status().lifecycleRevision}, send, open);
  }

  const status = () => state.status;
  const client = createAdminClient({api, changed(next) { state = next; draw(); }});
  const signOut = () => client.signOut();
  const root = html`<div class="admin">${session}${offline}${summary.element}${notice}${language.element}${tasks.element}${work.element}${table.element}${records.element}${tools.element}</div>`;
  const wake = () => { if (document.visibilityState === "visible") void client.refresh(); };
  addEventListener("popstate", redraw);
  document.addEventListener("visibilitychange", wake);
  invalidation?.then(() => {
    client.stop();
    removeEventListener("popstate", redraw);
    document.removeEventListener("visibilitychange", wake);
  });
  draw();
  void client.start();
  return root;
}
