import {ago, monthName} from "./admin-words.js";

export function one(count, singular, plural) {
  return count === 1 ? singular : plural;
}

/** The first two sentences of the page. */
export function adminSummary(status, languages, tasks, work) {
  const published = languages.filter(({isPublic, month}) => isPublic && month);
  const latest = published.map(({month}) => month).sort().at(-1);
  const behind = published.filter(({month}) => month < latest).length;
  const healthy = (status.operationalTruth?.public?.status ?? status.freshness?.status) === "healthy";
  const running = work.filter(({state}) => state === "running");
  const site = healthy ? "The public site is fine." : "The public site needs attention.";
  const last = status.freshness?.summary?.lastPublicationAt;
  return {
    tone: !healthy ? "bad" : tasks.length ? "act" : "ok",
    headline: `${site} ${tasks.length ? `${tasks.length} ${one(tasks.length, "thing needs", "things need")} you.`
      : running.length ? "Work is under way." : "Nothing needs you."}`,
    detail: [
      published.length ? `${published.length} ${one(published.length, "language is", "languages are")} public, with data through ${monthName(latest)}${behind ? ` (${behind} ${one(behind, "is", "are")} behind)` : ""}.` : "No language is public yet.",
      last ? `Last published ${ago(last)}.` : null,
      status.operationalTruth?.infrastructure?.status === "constrained" ? status.operationalTruth.infrastructure.issues?.[0]?.message : null,
    ].filter(Boolean).join(" "),
  };
}
