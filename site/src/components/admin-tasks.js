import {isFileProblem, isUnusualNumber} from "./admin-checks.js";
import {summarizePublicationBlockers, unresolvedOperationFailure} from "./admin-console.js";
import {explainFailure} from "./admin-failures.js";
import {one} from "./admin-summary.js";
import {ago, actionName, languageList} from "./admin-words.js";

/** The publishing decision, one step at a time: check, repair or publish. */
function publishingTasks(status, languages, work) {
  const publication = status.operationalTruth?.public?.publication ?? {};
  const check = publication.preflight?.current ? publication.preflight : null;
  const ready = languages.filter(language => language.label === "New data ready").map(({wiki}) => wiki);
  if (work.some(({action}) => ["publish", "publication-preflight", "rebuild-compatibility-cohort"].includes(action))) return [];
  if (check && !check.eligible && check.blockers?.length) {
    const reasons = summarizePublicationBlockers(check.blockers);
    const outdated = reasons.some(({code}) => code === "incompatible_metric_versions");
    const unqualified = (status.operationalTruth?.pipeline?.blockerGroups ?? []).some(({code}) => code === "workload_profile_unqualified");
    return [{
      id: "publish", tone: "bad", title: "New data cannot be published yet",
      text: reasons.map(({detail}) => detail).join(" "), wikis: ready,
      next: outdated && !unqualified ? [{action: "rebuild-compatibility-cohort", label: "Rebuild the older results", options: {},
        confirm: {text: "This recalculates every language whose results come from an older version. It can take hours. The public site stays as it is."}}]
        : [{action: "publication-preflight", label: "Check again", options: {}}],
    }];
  }
  if (!ready.length) return [];
  const names = languageList(ready);
  if (check?.eligible) return [{
    id: "publish", tone: "act", title: `Publish new data for ${names}`, text: "The check passed. Publishing replaces the public site in one step.", wikis: ready,
    next: [{action: "publish", label: "Publish", options: {}, confirm: {word: "publish",
      text: `Readers will see the new data for ${names} as soon as this finishes.`}}],
  }];
  return [{
    id: "publish", tone: "act", title: `New data is ready for ${names}`, text: "Check that everything fits together, then publish.", wikis: ready,
    next: [{action: "publication-preflight", label: "Check before publishing", options: {}}],
  }];
}

/** Languages that failed for the same reason make one task, not one each. */
function languageTasks(status, languages) {
  const groups = status.operationalTruth?.pipeline?.blockerGroups ?? [];
  const grouped = new Set(groups.flatMap(({affectedWikis}) => affectedWikis ?? []));
  const failed = groups.map(({code, summary, remediation, affectedWikis = []}) => ({
    id: `blocked:${code}`, tone: "bad",
    title: `${languageList(affectedWikis)} ${one(affectedWikis.length, "has", "have")} stopped updating`,
    text: explainFailure(code, summary, remediation), wikis: affectedWikis,
    next: affectedWikis.length === 1 ? languages.find(({wiki}) => wiki === affectedWikis[0])?.next ?? [] : [],
  }));
  const states = Map.groupBy(languages.filter(({wiki, tone, label}) =>
    !grouped.has(wiki) && label !== "New data ready" && ["bad", "act"].includes(tone)), ({label}) => label);
  const single = [...states].map(([label, members]) => {
    const wikis = members.map(({wiki}) => wiki);
    if (members.length === 1) return {id: `language:${wikis[0]}`, tone: members[0].tone, title: `${members[0].name}: ${label.toLowerCase()}`, text: members[0].detail, wikis, next: members[0].next};
    const details = new Set(members.map(({detail}) => detail));
    return {id: `state:${label}`, tone: members[0].tone, title: `${members.length} languages: ${label.toLowerCase()}`,
      text: details.size === 1 ? members[0].detail : "Open each language to see its details.", wikis, next: []};
  });
  return [...failed, ...single];
}

/** Everything that waits for a person, most serious first. */
export function adminTasks(status, languages, work) {
  const truth = status.operationalTruth ?? {};
  const messages = (truth.public?.alerts ?? status.freshness?.alerts ?? []).map(({message, code}) => message ?? code);
  const alerts = messages.length ? [{
    id: "alerts", tone: "bad", title: "The public site needs attention",
    text: messages.slice(0, 3).join(" ") + (messages.length > 3 ? ` There are ${messages.length - 3} more warnings like these.` : ""), wikis: [],
    next: [{action: "publication-recovery-audit", label: "Check publishing health", options: {}}],
  }] : [];
  const failure = unresolvedOperationFailure([...(status.adminOperations?.recent ?? []), ...(status.adminRuns?.recent ?? [])]);
  const global = failure && !failure.wiki ? [{
    id: `failed:${failure.requestId ?? failure.runId}`, tone: "bad", title: `${actionName(failure.action)} failed ${ago(failure.finishedAt ?? failure.updatedAt)}`,
    text: explainFailure(failure.remediationCode, failure.errorSummary ?? failure.error, failure.remediation), wikis: [],
    next: failure.retryable && failure.action !== "publish" ? [{action: failure.action, label: "Try again", options: {},
      ...(failure.action === "rebuild-compatibility-cohort" ? {confirm: {text: "Results that are already finished are reused."}} : {})}] : [],
  }] : [];
  const stale = Object.values(truth.wikis ?? {}).some(({quality}) => quality?.scrub?.stale) ? [{
    id: "verify", tone: "act", title: "Published files are due for verification", text: "This re-reads every public file and compares it with its recorded fingerprint.", wikis: [],
    next: [{action: "artifact-scrub", label: "Verify now", options: {}}],
  }] : [];
  const flagged = test => Object.entries(truth.wikis ?? {}).filter(([, {quality}]) => quality?.anomalies?.some(test)).map(([wiki]) => wiki);
  const mismatched = flagged(isFileProblem);
  const files = mismatched.length ? [{
    id: "files", tone: "bad", title: `Files that fail their check in ${languageList(mismatched)}`,
    text: "Some result files do not match the record made when they were calculated. Verify the published files before you publish again.", wikis: mismatched,
    next: [{action: "artifact-scrub", label: "Verify published files", options: {}}],
  }] : [];
  const odd = flagged(isUnusualNumber);
  const unusual = odd.length ? [{
    id: "unusual", tone: "act", title: `Unusual numbers in ${languageList(odd)}`,
    text: "Some values changed more than expected since the last publication. Open the language to compare them.", wikis: odd, next: [],
  }] : [];
  return [...alerts, ...global, ...publishingTasks(status, languages, work), ...files, ...languageTasks(status, languages), ...unusual, ...stale]
    .sort((a, b) => (a.tone === "bad" ? 0 : 1) - (b.tone === "bad" ? 0 : 1));
}
