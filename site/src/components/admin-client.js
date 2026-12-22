import {createAdaptivePoll, createCommandRunner, createReceiptSession, hasActiveAdminWork, reconcileOperationReceipts, upsertOperationReceipt} from "./admin-console.js";
import {actionName} from "./admin-words.js";

const MONTH = /^\d{4}-\d{2}$/;

/**
 * Talk to the admin server: keep its status current, send requests one at a
 * time, and remember their results across reloads. `changed` receives
 * {phase, status, auth, receipts} where phase is loading, ready, signed-out or
 * offline.
 */
export function createAdminClient({api, changed, fetcher = fetch, storage = null}) {
  const receiptSession = createReceiptSession(storage);
  let state = {phase: "loading", status: null, auth: null, receipts: []};
  let sequence = 0;

  function set(patch) {
    state = {...state, ...patch};
    changed(state);
  }

  function signedOut(auth) {
    set({phase: "signed-out", status: null, auth: auth ?? {enabled: true, authenticated: false, loginUrl: "/admin/login"}, receipts: receiptSession.clear()});
  }

  function record(receipt) {
    const receipts = upsertOperationReceipt(state.receipts, receipt);
    receiptSession.save(receipts);
    set({receipts});
  }

  async function poll(signal) {
    let r, status;
    try {
      r = await fetcher(`${api}/status`, {credentials: "same-origin", signal});
      status = await r.json();
      if (r.status !== 401 && (!r.ok || !status || typeof status !== "object")) throw new Error(status?.error ?? "The server sent no status");
    } catch (error) {
      if (signal.aborted) return;
      set({phase: "offline"});
      throw error;
    }
    if (signal.aborted) return;
    if (r.status === 401) return signedOut(status?.auth);
    const auth = status.auth ?? {enabled: false, authenticated: true};
    const restored = receiptSession.select(auth) ?? state.receipts;
    const receipts = reconcileOperationReceipts(restored, status);
    if (JSON.stringify(receipts) !== JSON.stringify(state.receipts)) receiptSession.save(receipts);
    set({phase: "ready", status, auth, receipts});
  }

  const poller = createAdaptivePoll({poll, isActive: () => hasActiveAdminWork(state.status)});

  const runCommand = createCommandRunner(async (action, options) => {
    const revision = receiptSession.revision();
    const refused = message => {
      if (revision === receiptSession.revision()) {
        record({id: `local:${Date.now()}:${sequence++}`, action, wiki: options.wiki, state: "failed", title: `${actionName(action)} was not started`, detail: message});
      }
      return {ok: false, message};
    };
    if (options.version != null && !MONTH.test(options.version)) return refused("The month must look like 2026-11.");
    let r, data;
    try {
      r = await fetcher(`${api}/${action}`, {method: "POST", credentials: "same-origin", headers: {"Content-Type": "application/json"},
        body: JSON.stringify(Object.fromEntries(Object.entries(options).filter(([, value]) => value != null)))});
      data = await r.json();
    } catch {
      void poller.refresh();
      return refused("The server did not answer, so the request may or may not have arrived. Look at “Happening now” before you try again.");
    }
    // Someone else may have signed in while this request was under way.
    if (revision !== receiptSession.revision()) return {ok: false, message: "The session changed. Reload the page."};
    if (r.status === 401) {
      signedOut(data?.auth);
      return {ok: false, message: "You are signed out. Sign in and try again."};
    }
    if (!r.ok || data.error) {
      void poller.refresh();
      return refused(data?.error ?? `The server refused the request (${r.status}).`);
    }
    if (data.requestId) {
      record({id: `request:${data.requestId}`, requestId: data.requestId, action, wiki: options.wiki, state: "queued", title: actionName(action)});
    }
    void poller.refresh();
    return {ok: true, data};
  });

  return {
    start: () => poller.start(),
    refresh: () => poller.refresh(),
    send: runCommand,
    signOut() {
      poller.stop();
      signedOut();
    },
    stop: () => poller.stop(),
  };
}
