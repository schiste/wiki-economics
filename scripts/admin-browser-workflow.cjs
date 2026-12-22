#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {adminStatusFixture} = require("./admin-status-fixture.cjs");
const {Cdp, evaluate, launchChrome, startServer, terminateChild, waitFor} = require("./browser-performance.cjs");

const RECEIPTS = "JSON.parse(localStorage.getItem('wiki-economics.admin.operation-receipts.v2') || 'null')";

function assertContract(condition, message, evidence) {
  if (!condition) throw new Error(`${message}${evidence == null ? "" : `: ${JSON.stringify(evidence)}`}`);
}

/** An admin API whose jobs finish after two status reads. */
function mockAdminApi() {
  const posts = [];
  let operation = null;
  let preflight = null;
  let reads = 0;
  const send = (response, status, body) => {
    response.writeHead(status, {"content-type": "application/json"});
    response.end(JSON.stringify(body));
    return true;
  };
  return {
    posts,
    handleRequest(request, response) {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.startsWith("/admin-assets/")) {
        request.url = `${url.pathname.slice("/admin-assets".length)}${url.search}`;
        return false;
      }
      if (!url.pathname.startsWith("/admin-api/")) return false;
      const action = url.pathname.slice("/admin-api/".length);
      if (request.method === "GET") {
        if (operation?.state === "queued" && ++reads >= 2) {
          operation = {...operation, state: "succeeded", finishedAt: new Date().toISOString(), updatedAt: new Date().toISOString()};
          if (operation.action === "publication-preflight") preflight = {eligible: true, current: true, blockers: []};
        }
        return send(response, 200, adminStatusFixture({operation, preflight}));
      }
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => {
        const payload = JSON.parse(body);
        posts.push({action, payload});
        if (action === "fleet-recover") return send(response, 409, {error: "No stale worker was found"});
        const now = new Date().toISOString();
        operation = {requestId: `e2e-${action}`, action, wiki: payload.wiki ?? null, state: "queued", requestedAt: now, updatedAt: now};
        reads = 0;
        return send(response, 202, {queued: true, requestId: operation.requestId, operation});
      });
      return true;
    },
  };
}

async function runAdminBrowserWorkflow({distDir}) {
  const api = mockAdminApi();
  const {server, origin} = await startServer(distDir, {handleRequest: api.handleRequest});
  let chrome, userData, cdp;
  try {
    const launched = await launchChrome({budgets: {reference_device: {javascript_heap_limit_mib: 512}}});
    ({chrome, userData} = launched);
    const target = await fetch(`http://127.0.0.1:${launched.port}/json/new?about:blank`, {method: "PUT"}).then(response => response.json());
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await Promise.all([cdp.send("Page.enable"), cdp.send("Runtime.enable")]);
    const read = expression => evaluate(cdp, expression);
    const wait = expression => waitFor(cdp, expression, 10000);
    const button = (scope, label) => `[...document.querySelectorAll(${JSON.stringify(`${scope} button`)})].find(node => node.textContent.trim() === ${JSON.stringify(label)})`;
    const click = async (scope, label) => {
      await wait(`Boolean(${button(scope, label)}) && !${button(scope, label)}.disabled`);
      await read(`${button(scope, label)}.click()`);
    };
    const fill = (selector, value) => read(`(() => { const field = document.querySelector(${JSON.stringify(selector)}); field.value = ${JSON.stringify(value)};
      for (const type of ["input", "change"]) field.dispatchEvent(new Event(type, {bubbles: true})); })()`);
    const posted = action => api.posts.filter(post => post.action === action);

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "globalThis.__dialogs=0;for(const name of ['alert','confirm','prompt'])globalThis[name]=()=>{globalThis.__dialogs+=1;return false}",
    });
    await cdp.send("Page.navigate", {url: `${origin}/admin`});
    await wait("document.querySelector('.admin h1')?.textContent.includes('things need you')");
    const home = await read(`({
      headline: document.querySelector('.admin h1').textContent,
      tasks: [...document.querySelectorAll('.admin-tasks li')].map(node => node.textContent),
      rows: document.querySelectorAll('.admin-languages tbody tr').length,
      sizes: ["h1", ".admin-summary p", ".admin-tasks p"].map(name => parseFloat(getComputedStyle(document.querySelector(".admin " + name) ?? document.querySelector(name)).fontSize)),
      live: Boolean(document.querySelector('.admin [role=status][aria-live=polite]'))
    })`);
    assertContract(home.headline === "The public site is fine. 3 things need you." && home.tasks.length === 3 && home.rows > 10 && home.live,
      "the first screen does not say what is wrong and what to do", home);
    assertContract(home.sizes[0] > 25 && home.sizes[1] < 20 && home.sizes[2] < 20, "body text has the size of a headline", home.sizes);
    assertContract(home.tasks[0].includes("and 2 more have stopped updating") && home.tasks[0].includes("trying again does not help"),
      "a shared cause is not explained once", home.tasks);

    // Approve a tested language.
    await click(".admin-tasks", "Review and approve");
    await wait("document.querySelector('.admin-dialog')?.open");
    await fill(".admin-dialog [name=word]", "dewiki");
    const unreviewed = await read(`({disabled: ${button(".admin-dialog", "Approve")}.disabled, text: document.querySelector('.admin-dialog').textContent})`);
    assertContract(unreviewed.disabled && unreviewed.text.includes("only after the next publishing"), "approval is possible before the minimums are reviewed", unreviewed);
    await fill(".admin-dialog [name=minimum-gdp]", "6000");
    await read("document.querySelector('.admin-dialog [name=reviewed]').click()");
    await click(".admin-dialog", "Approve");
    await wait(`${RECEIPTS}?.receipts?.some(entry => entry.requestId === 'e2e-promote-qualification' && entry.state === 'succeeded')`);
    await wait("!document.querySelector('.admin-dialog')");
    const approval = posted("promote-qualification")[0]?.payload;
    assertContract(approval?.wiki === "dewiki" && approval.version === "2026-08" && approval.qualificationRunId === "qualified-dewiki"
      && approval.refresh === "scheduled" && approval.lifecycleRevision === "a".repeat(64) && approval.minimumRowsByDataset?.gdp === 6000,
    "the approval omitted what the operator reviewed", approval);

    // Publishing appears only after the check, and only after typing the word.
    assertContract(!await read(`Boolean(${button(".admin-tasks", "Publish")})`), "publishing is offered before the check");
    await click(".admin-tasks", "Check before publishing");
    await click(".admin-tasks", "Publish");
    await wait("document.querySelector('.admin-dialog')?.open");
    assertContract(await read(`${button(".admin-dialog", "Publish")}.disabled`) && posted("publish").length === 0, "publishing does not ask for confirmation");
    await fill(".admin-dialog [name=word]", "publish");
    await click(".admin-dialog", "Publish");
    await wait(`${RECEIPTS}?.receipts?.some(entry => entry.requestId === 'e2e-publish')`);
    assertContract(posted("publish").length === 1, "publishing was not sent exactly once", api.posts);

    // A refusal is explained in the dialog and kept in the activity list.
    await read("document.querySelector('.admin-tools-panel details').open = true");
    await click(".admin-tools-panel", "Restart stuck workers");
    await click(".admin-dialog", "Restart stuck workers");
    await wait("document.querySelector('.admin-dialog-status')?.textContent.includes('No stale worker was found')");
    await click(".admin-dialog", "Cancel");
    await wait("document.querySelector('.admin-records')?.textContent.includes('Not started')");

    // The language page has its own address and works from the keyboard.
    await read("[...document.querySelectorAll('.admin-languages .admin-link')].find(node => node.textContent === 'Japanese').focus()");
    for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", {type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? {text: "\r"} : {})});
    await wait("document.querySelector('.admin-language h2')?.textContent === 'Japanese'");
    const page = await read(`({path: location.pathname + location.search, focus: document.activeElement?.tagName, steps: document.querySelectorAll('.admin-steps li').length})`);
    assertContract(page.path === "/admin?wiki=jawiki" && page.focus === "H2" && page.steps === 8, "the language page lost its address, focus or steps", page);
    await fill(".admin-form [name=days]", "21");
    await click(".admin-form", "Save settings");
    await wait(`${RECEIPTS}?.receipts?.some(entry => entry.requestId === 'e2e-update-lifecycle')`);
    assertContract(posted("update-lifecycle")[0].payload.freshnessSlaDays === 21, "the settings were not sent", posted("update-lifecycle"));

    await cdp.send("Emulation.setDeviceMetricsOverride", {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
    const measure = `({viewport: document.documentElement.clientWidth, width: document.documentElement.scrollWidth,
      small: [...document.querySelectorAll('.admin button, .admin select')].filter(node => node.checkVisibility() && node.getBoundingClientRect().height < 44).map(node => node.textContent)})`;
    // Chrome swaps the desktop scrollbar for an overlay one a moment after the resize.
    const settled = async () => {
      await wait("document.documentElement.scrollWidth <= document.documentElement.clientWidth").catch(() => null);
      return read(measure);
    };
    const phonePage = await settled();
    await read("history.back()");
    await wait("document.querySelector('.admin-languages') && document.querySelector('.admin-language').hidden");
    const phoneHome = await settled();
    for (const phone of [phonePage, phoneHome]) assertContract(phone.width <= phone.viewport && phone.small.length === 0, "the phone layout overflows or has small targets", phone);
    const end = await read(`({dialogs: globalThis.__dialogs, storage: ${RECEIPTS}})`);
    assertContract(end.dialogs === 0, "the page opened a blocking browser dialog", end.dialogs);
    assertContract(end.storage?.schemaVersion === 2 && end.storage.owner === "local", "receipts are not tied to the operator", end.storage);
    return {schema_version: 2, keyboard_navigation: true, durable_receipt: true, blocking_alerts: 0, mobile_viewport: phoneHome.viewport, mobile_document_width: phoneHome.width};
  } finally {
    cdp?.close();
    if (chrome) await terminateChild(chrome);
    await new Promise(resolve => server.close(resolve));
    if (userData) fs.rmSync(userData, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  }
}

function parseArguments(argv) {
  if (argv.length !== 2 || argv[0] !== "--dist-dir") throw new Error("usage: admin-browser-workflow.cjs --dist-dir PATH");
  return {distDir: path.resolve(argv[1])};
}

if (require.main === module) {
  runAdminBrowserWorkflow(parseArguments(process.argv.slice(2)))
    .then(report => process.stdout.write(`${JSON.stringify(report, null, 2)}\n`))
    .catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
}

module.exports = {parseArguments, runAdminBrowserWorkflow};
