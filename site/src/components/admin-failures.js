/** What a known failure means and who can fix it, in plain words. */
const FAILURES = {
  artifact_scrub_schema_mismatch: "A published file no longer has the expected columns. Rebuild that language, verify the files again, then publish.",
  compatibility_cohort_partial: "Some languages were rebuilt and are kept. Try again to finish the others.",
  editor_identity_unavailable: "The history contains editors without an ID or a name. Trying again gives the same result; a developer has to change how the history is read.",
  fleet_lease_stale: "The worker disappeared before it finished. Restart it to continue.",
  fleet_task_quarantined: "Several automatic attempts failed, so they stopped. Open Advanced to see the message, fix the cause, then try again.",
  memory_budget_exceeded: "The job needs more memory than it may use. A developer has to raise the limit or change its job size.",
  memory_gate_closed: "Memory ran short during the job. Try again when other work has finished.",
  patrol_semantic_failure: "The patrol numbers did not add up, so they were rejected. Rebuild the patrol data; if that fails again, a developer has to look at the source.",
  patrol_source_missing: "The patrol log has not been downloaded yet. Rebuild the patrol data to fetch it.",
  patrol_source_republished: "Wikimedia replaced the patrol log during the download. Try again to fetch the new one.",
  publication_evidence_mismatch: "The records of the last publishing do not match its files. Check publishing health and verify the published files before you publish again.",
  publication_preflight_blocked: "The check before publishing found a problem. The public site has not changed.",
  snapshot_unavailable: "Wikimedia does not offer this month. Start an update without choosing a month.",
  stale_ready_index: "The finished result is older than the recorded one. Rebuild it.",
  storage_reserve_exhausted: "There is not enough free disk space. A developer has to make room, then try again.",
  upstream_logging_waiting: "Wikimedia has not finished this month's patrol log. The update continues by itself when it is available.",
  workload_profile_retry_ready: "The larger job size is now approved. Try again.",
  workload_profile_unqualified: "The job is larger than what the server is approved to run. A developer has to run the capacity test first; trying again does not help.",
  writer_limit_exceeded: "The job opened too many files at once. A developer has to deploy the current version, then try again.",
};

/** The plain explanation, or what the server says about a failure not listed here. */
export function explainFailure(code, summary, advice) {
  return FAILURES[code] ?? [summary, advice].filter(Boolean).join(" ");
}
