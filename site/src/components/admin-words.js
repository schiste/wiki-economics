import {editionName} from "./edition-name.js";

const months = new Intl.DateTimeFormat("en", {month: "long", year: "numeric", timeZone: "UTC"});
const relative = new Intl.RelativeTimeFormat("en", {numeric: "auto"});

const ACTIONS = {
  "artifact-scrub": "Verification of published files",
  cancel: "Stop",
  cleanup: "Clean-up",
  compute: "Statistics",
  fetch: "Download",
  "fleet-recover": "Restart of stuck workers",
  ingest: "Reading the download",
  merge: "Rebuild of combined files",
  "onboard-top50": "Test of the next large language",
  "onboard-wiki": "New language",
  "patrol-compute": "Patrol statistics",
  "patrol-fetch": "Patrol download",
  "patrol-rebuild": "Patrol rebuild",
  prepare: "Update",
  "promote-qualification": "Approval",
  "publication-preflight": "Check before publishing",
  "publication-recovery-audit": "Publishing health check",
  publish: "Publishing",
  qualify: "Test",
  "quarantine-retry": "Retry",
  "rebuild-candidate": "Full rebuild",
  "rebuild-compatibility-cohort": "Rebuild of older results",
  "recover-admin": "Restart of a stuck job",
  "retire-candidate": "Removal of an unpublished result",
  run: "Update",
  site: "Website rebuild",
  "update-lifecycle": "Settings change",
};

/** "2026-11" as "November 2026". */
export function monthName(snapshot) {
  const match = /^(\d{4})-(\d{2})/.exec(snapshot ?? "");
  return match ? months.format(new Date(Date.UTC(match[1], match[2] - 1))) : null;
}

/** "3 hours ago", in the largest unit that fits. */
export function ago(time, now = Date.now()) {
  const seconds = (Date.parse(time ?? "") - now) / 1000;
  if (!Number.isFinite(seconds)) return "at an unknown time";
  const [unit, size] = [["day", 86400], ["hour", 3600], ["minute", 60]].find(([, s]) => Math.abs(seconds) >= s) ?? [];
  return unit ? relative.format(Math.round(seconds / size), unit) : "just now";
}

export function actionName(action) {
  return ACTIONS[action] ?? String(action || "Job").replaceAll(/[-_]/g, " ").replace(/^./, letter => letter.toUpperCase());
}

/** "French, German and 3 more". */
export function languageList(wikis, limit = 3) {
  const names = wikis.map(editionName);
  if (names.length > limit + 1) return names.slice(0, limit).join(", ") + ` and ${names.length - limit} more`;
  return new Intl.ListFormat("en").format(names);
}
