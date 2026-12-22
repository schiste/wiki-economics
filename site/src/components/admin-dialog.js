import {html} from "npm:htl@1.0.0";

/**
 * Ask before doing something that matters. With `word`, the operator types it
 * to confirm. The dialog stays open until the server accepts the request, so a
 * refusal is shown where the decision was made.
 */
export function openDialog({title, text, facts = [], fields = null, word = null, confirmLabel, onConfirm}) {
  const status = html`<p class="admin-dialog-status" role="status"></p>`;
  const typed = word && html`<input name="word" autocomplete="off" autocapitalize="off" spellcheck="false" required>`;
  const confirm = html`<button type="submit" class="admin-button is-main">${confirmLabel}</button>`;
  const cancel = html`<button type="button" class="admin-button">Cancel</button>`;
  const form = html`<form method="dialog" novalidate>
    <h2>${title}</h2>
    <p>${text}</p>
    ${facts.length ? html`<dl class="admin-facts">${facts.map(([name, value]) => html`<div><dt>${name}</dt><dd>${value}</dd></div>`)}</dl>` : null}
    ${fields}
    ${typed ? html`<label class="admin-field">Type <strong>${word}</strong> to confirm ${typed}</label>` : null}
    ${status}
    <div class="admin-buttons">${confirm}${cancel}</div>
  </form>`;
  const dialog = html`<dialog class="admin-dialog">${form}</dialog>`;
  let sending = false;

  function check() {
    confirm.disabled = sending || Boolean(typed && typed.value.trim() !== word) || !form.checkValidity();
  }

  form.addEventListener("input", check);
  form.addEventListener("change", check);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    check();
    if (confirm.disabled) return;
    sending = true;
    check();
    status.textContent = "Sending…";
    const result = await onConfirm();
    sending = false;
    if (result?.ok) return dialog.close();
    status.textContent = result?.message ?? "This request is already being sent.";
    check();
  });
  cancel.addEventListener("click", () => { if (!sending) dialog.close(); });
  dialog.addEventListener("cancel", event => { if (sending) event.preventDefault(); });
  dialog.addEventListener("close", () => dialog.remove());
  // Observable's main element carries the shared form styles.
  (document.querySelector("#observablehq-main") ?? document.body).append(dialog);
  check();
  dialog.showModal();
  return dialog;
}
