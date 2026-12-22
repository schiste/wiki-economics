import assert from "node:assert/strict";
import test from "node:test";

import {createAdminClient} from "./src/components/admin-client.js";

const reply = (status, body) => ({status, ok: status < 400, json: async () => body});

function harness(answer) {
  const values = new Map();
  const requests = [];
  let state = null;
  const client = createAdminClient({
    api: "/admin-api",
    storage: {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key)},
    changed: next => { state = next; },
    fetcher: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({url, body, credentials: init.credentials});
      return answer(url, body);
    },
  });
  return {client, requests, values, state: () => state};
}

const local = {auth: {enabled: false, authenticated: true}};

test("approval sends every reviewed setting, including the row minimums", async t => {
  const {client, requests, state} = harness(url => url.endsWith("/status") ? reply(200, local) : reply(202, {queued: true, requestId: "r1"}));
  t.after(client.stop);
  await client.start();
  const options = {wiki: "dewiki", version: "2026-08", qualificationRunId: "q", lifecycleRevision: "a", refresh: "scheduled",
    resourceClass: "small", freshnessSlaDays: 10, minimumRowsByDataset: {gdp: 100, patrol: null}};
  assert.equal((await client.send("promote-qualification", options)).ok, true);
  const sent = requests.find(({url}) => url.endsWith("/promote-qualification"));
  assert.deepEqual(sent.body, options);
  assert.equal(sent.credentials, "same-origin");
  assert.equal(state().receipts[0].requestId, "r1");
});

test("a refusal is returned and kept, and a bad month never leaves the page", async t => {
  const {client, requests, state} = harness(url => url.endsWith("/status") ? reply(200, local) : reply(409, {error: "A job is already running"}));
  t.after(client.stop);
  await client.start();
  assert.deepEqual(await client.send("run", {wiki: "dewiki"}), {ok: false, message: "A job is already running"});
  assert.equal(state().receipts[0].state, "failed");
  assert.equal((await client.send("run", {wiki: "dewiki", version: "2026"})).ok, false);
  assert.equal(requests.filter(({url}) => url.endsWith("/run")).length, 1);
});

test("a lost answer does not claim that nothing happened", async t => {
  const {client} = harness(url => {
    if (url.endsWith("/status")) return reply(200, local);
    throw new TypeError("network");
  });
  t.after(client.stop);
  await client.start();
  assert.match((await client.send("publish", {})).message, /may or may not have arrived/);
});

test("signing out or losing the session removes the operator's data", async t => {
  let signedIn = true;
  const auth = {enabled: true, authenticated: true, user: {username: "Operator"}};
  const {client, values, state} = harness(url => !signedIn ? reply(401, {auth: {enabled: true, authenticated: false, loginUrl: "/admin/login"}})
    : url.endsWith("/status") ? reply(200, {auth}) : reply(202, {requestId: "r2"}));
  t.after(client.stop);
  await client.start();
  await client.send("publication-preflight", {});
  assert.equal(values.size, 1);
  signedIn = false;
  await client.send("publish", {});
  assert.equal(state().phase, "signed-out");
  assert.equal(state().status, null);
  assert.equal(values.size, 0);
});

test("an unreachable server keeps the last known state", async t => {
  t.mock.method(console, "error", () => {});
  let up = true;
  const {client, state} = harness(() => {
    if (!up) throw new TypeError("network");
    return reply(200, local);
  });
  t.after(client.stop);
  await client.start();
  up = false;
  await client.refresh();
  assert.equal(state().phase, "offline");
  assert.deepEqual(state().status, local);
});
