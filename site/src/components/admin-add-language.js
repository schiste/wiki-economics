import {html} from "npm:htl@1.0.0";
import {openDialog} from "./admin-dialog.js";
import {editionName} from "./edition-name.js";

/** Register a language and start its private test in one step. */
export function addLanguage({supported, known, revision}, send, open) {
  const choices = new Map(supported.filter(wiki => !known.has(wiki)).map(wiki => [`${editionName(wiki)} (${wiki.replace(/wiki$/, "")})`, wiki]));
  const input = html`<input list="admin-supported" name="language" required autocomplete="off" placeholder="Type a name, for example Hebrew">`;
  const find = () => choices.get(input.value) ?? [...choices.values()].find(wiki => wiki === input.value.trim());
  input.addEventListener("input", () => input.setCustomValidity(find() ? "" : "Choose a language from the list."));
  input.setCustomValidity("Choose a language from the list.");
  const size = html`<select name="size"><option value="medium_large">Medium or large</option><option value="small">Small</option><option value="isolated">Very large, runs alone</option></select>`;
  return openDialog({
    title: "Add a language",
    text: "It is tested first: the history is downloaded and every statistic calculated, privately. When the test passes you decide whether to publish it.",
    fields: html`<div class="admin-settings"><label class="admin-field">Language ${input}</label>
      <datalist id="admin-supported">${[...choices.keys()].sort().map(label => html`<option value=${label}></option>`)}</datalist>
      <label class="admin-field">Job size ${size}</label></div>`,
    confirmLabel: "Add and start the test",
    async onConfirm() {
      const wiki = find();
      const result = await send("onboard-wiki", {wiki, mode: "qualification", resourceClass: size.value, lifecycleRevision: revision});
      // Without a job queue the server only registers; the page starts the test.
      if (result?.ok && result.data.registered && !result.data.queued) await send(result.data.nextAction ?? "qualify", {wiki});
      if (result?.ok) open(wiki);
      return result;
    },
  });
}
