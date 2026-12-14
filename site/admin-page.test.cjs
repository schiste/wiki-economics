"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "src", "admin.md"), "utf8");

test("publication workbench exposes one prerequisite-aware compatibility repair action", () => {
  assert.match(source, /Repair candidate compatibility/);
  assert.match(source, /runCommand\("rebuild-compatibility-cohort"\)/);
  assert.match(source, /compatibilityRepairAllowed/);
  assert.match(source, /unresolvedProfileAdmission/);
});

test("publication workbench leads with one ordered recovery plan and collapses raw evidence", () => {
  assert.match(source, /class=\$\{`admin-recovery-plan/);
  assert.match(source, /Public data is safe while the next generation is repaired/);
  assert.match(source, /Rebuild incompatible candidates with one binary/);
  assert.match(source, /Verify the complete candidate set/);
  assert.match(source, /Operational evidence \(\$\{operationalAlerts\.length\} current findings\)/);
  assert.match(source, /Resolved by later success/);
});
const consoleSource = fs.readFileSync(path.join(__dirname, "src", "components", "admin-console.js"), "utf8");

test("admin uses authoritative metric completeness instead of an artifact-count threshold", () => {
  assert.doesNotMatch(source, /metrics\s*\|\|\s*\[\]\)\.length\s*>=\s*\d+/);
  assert.match(source, /metricCompletenessForMilestone/);
  assert.match(source, /missing \$\{metricTruth\.missing\.join/);
});

test("admin separates public, pipeline, and infrastructure health", () => {
  assert.match(source, /<dt>Public data<\/dt>/);
  assert.match(source, /<dt>Update pipeline<\/dt>/);
  assert.match(source, /<dt>Infrastructure<\/dt>/);
  assert.match(source, /operationalTruth\.public/);
  assert.match(source, /operationalTruth\.pipeline/);
  assert.match(source, /operationalTruth\.infrastructure/);
});

test("admin exposes atomic publication and never labels merge as publication", () => {
  assert.match(source, />Publish ready candidates<\/button>/);
  assert.match(source, /runCommand\("publish"\)/);
  assert.match(source, />Regenerate merged artifacts(?: only)?<\/button>/);
  assert.doesNotMatch(source, />Publish site data<\/button>/);
});

test("project status shows available, candidate, and published snapshots together", () => {
  assert.match(source, /Latest available/);
  assert.match(source, /Candidate/);
  assert.match(source, /Published \/ cutoff/);
  assert.match(source, /Published \$\{snapshots\.published/);
});

test("hidden qualifications and shared blockers have explicit human states", () => {
  assert.match(source, /Qualification ready/);
  assert.match(source, /Qualification completed and remains hidden/);
  assert.match(source, /passed \$\{qualification\?\.artifactCount/);
  assert.match(source, /Evidence location/);
  assert.match(source, /Isolated Toolforge run/);
  assert.match(source, /One setup constraint affects/);
  assert.match(source, /not \$\{blocker\.affectedWikis\?\.length \|\| 0\} separate data failures/);
  assert.match(source, /Automatic retry is disabled because unchanged inputs would fail again/);
  assert.doesNotMatch(source, /quarantined: "Needs intervention"/);
});

test("control room makes live work, unresolved failures, and pending decisions explicit", () => {
  assert.match(source, /Add a language edition/);
  assert.match(source, /Idle is normal/);
  assert.match(source, /deriveOperatorSituation/);
  assert.match(source, /Do this next/);
  assert.match(source, /Retry compatibility repair/);
  assert.match(source, /Review row floors/);
  assert.match(source, /Review exact qualification/);
  assert.match(source, /Inspect evidence/);
  assert.match(source, /The request is durable and resumable/);
});

test("language onboarding, qualification review, and publication are directly linked from the control room", () => {
  const rolloutIndex = source.indexOf("id=\"admin-language-rollout\"")
  const workIndex = source.indexOf("## Work and decisions")
  assert.ok(rolloutIndex >= 0 && rolloutIndex < workIndex, "rollout guide appears before secondary work panels")
  assert.match(source, /Add and publish a language edition/);
  assert.match(source, /Choose language/);
  assert.match(source, /Review qualifications/);
  assert.match(source, /Open publish controls/);
  assert.match(source, /showAdminArea\("overview", "admin-publication-workbench"\)/);
  assert.match(consoleSource, /label: "Languages"/);
});

test("sign-in is linked from the initial admin view", () => {
  assert.match(source, /auth\?\.enabled && auth\?\.authenticated === false/);
  assert.match(source, /href=\$\{auth\.loginUrl \|\| "\/admin\/login"\}/);
  assert.match(source, /Sign in to add a language/);
});

test("admin run details expose timelines, resource evidence, and specific next actions", () => {
  assert.match(source, /class="admin-run-sheet"/);
  assert.match(source, /class="admin-run-timeline"/);
  assert.match(source, />Memory peak</);
  assert.match(source, />CPU time</);
  assert.match(source, />Diagnosis</);
  assert.match(source, /selectedRunTruth\.allowedActions/);
  assert.match(source, /searchParams\.set\("run"/);
});

test("publication controls require a current preflight and expose the change plan", () => {
  assert.match(source, />Run publication preflight</);
  assert.match(source, /preflightCanPublish/);
  assert.match(source, /Run a current, passing publication preflight first/);
  assert.match(source, /class="admin-change-plan"/);
  assert.match(source, />Will rebuild</);
  assert.match(source, />Will reuse</);
});

test("recovery workbench exposes audit, fleet recovery, quarantine retry, and scrub", () => {
  assert.match(source, />Audit publication recovery</);
  assert.match(source, />Recover stale fleet leases</);
  assert.match(source, />Scrub published artifacts</);
  assert.match(source, /quarantine-retry/);
});

test("quality ledger exposes receipt evidence, candidate deltas, and anomaly signals", () => {
  assert.match(source, /## Data quality/);
  assert.match(source, /admin-quality-table/);
  assert.match(source, /Published evidence/);
  assert.match(source, /Candidate evidence/);
  assert.match(source, /Schema \$\{evidence\.schema/);
  assert.match(source, /Algorithm \$\{evidence\.algorithmMatches/);
  assert.match(source, /receipt \$\{qualityHash/);
  assert.match(source, /quality\.signals/);
  assert.match(source, /quality\.anomalies/);
});

test("lifecycle console exposes safe policy, promotion, rebuild, and retirement controls", () => {
  assert.match(source, /Approve exact qualification/);
  assert.match(source, /Pause scheduling/);
  assert.match(source, /Resume scheduling/);
  assert.match(source, /Save resource &amp; SLA policy/);
  assert.match(source, /Save resource, SLA &amp; row floors/);
  assert.match(source, /Minimum \$\{label\} rows/);
  assert.match(source, /page-week edits/);
  assert.match(source, /Per-wiki minimum row floors/);
  assert.match(source, /minimumRowsByDataset: minimumRowsByDataset\(\)/);
  assert.match(source, /Rebuild exact snapshot/);
  assert.match(source, /Retire unpublished candidate/);
  assert.match(source, /openTypedApproval/);
  assert.match(source, /lifecycleRevision/);
  assert.match(source, /qualificationRunId/);
  assert.match(source, /candidateRunId/);
});

test("typed approvals stay in-app and show the authenticated request receipt", () => {
  assert.match(source, /<dialog class="admin-approval-dialog"/);
  assert.match(source, /role="status" aria-live="polite"/);
  assert.match(source, /Registering approval/);
  assert.match(source, /Approval not registered/);
  assert.match(source, /approval registered/);
  assert.match(source, /View in Runs & logs/);
  assert.match(source, /result\.requestId/);
  assert.match(source, /function requestCompatibilityRepair/);
  assert.match(source, /onApprove: \(\) => runCommand\("rebuild-compatibility-cohort"\)/);
  assert.doesNotMatch(source, /Rebuild every incompatible candidate with the current pinned binary\?/);
  assert.doesNotMatch(source, /function typedOperatorConfirmation/);
  assert.doesNotMatch(source, /\bprompt\s*\(/);
});

test("operator audit ledger exposes authenticated immutable lifecycle evidence", () => {
  assert.match(source, /## Operator audit/);
  assert.match(source, /Append-only, content-addressed evidence/);
  assert.match(source, /lifecycleAudit\.invalid/);
  assert.match(source, /event\.eventSha256/);
  assert.match(source, /Registry revision/);
});

test("admin is split into keyboard-addressable focused views", () => {
  assert.match(source, /createAdminViewNavigation/);
  for (const view of ["overview", "wikis", "runs", "quality"]) {
    assert.match(source, new RegExp(`id="admin-view-${view}"`));
    assert.match(source, new RegExp(`data-admin-view="${view}"`));
  }
  assert.match(source, /\.admin-view-navigation button:focus-visible/);
  assert.match(source, /@media \(max-width: 760px\)[\s\S]*\.admin-view-navigation/);
});

test("operator outcomes use durable inline receipts instead of blocking alerts", () => {
  assert.match(source, /receiptSession\.select\(authState\.value\)/);
  assert.match(source, /receiptSession\.save/);
  assert.match(source, /onclick=\$\{signOut\}/);
  assert.match(source, /role="log" aria-live="polite"/);
  assert.match(source, /Admin authentication is required/);
  assert.doesNotMatch(source, /\balert\s*\(/);
});

test("admin uses one adaptive poll with no fixed polling intervals", () => {
  assert.match(source, /createAdaptivePoll/);
  assert.match(source, /hasActiveAdminWork/);
  assert.doesNotMatch(source, /setInterval\s*\(/);
  assert.doesNotMatch(source, /pollTimer|bgTimer/);
});

test("admin consumes Observable Mutable values without dereferencing their unwrapped values", () => {
  assert.match(source, /^const apiStatus = apiAvailable$/m);
  assert.match(source, /^const job = jobStatus$/m);
  assert.match(source, /^const auth = authState$/m);
  assert.match(source, /^const currentManifest = liveManifest \|\|/m);
  assert.match(source, /^const operationReceipts = operationReceiptState$/m);
  assert.match(source, /wikiNames\.includes\(selectedWikiState\) \? selectedWikiState : null/);
  assert.match(source, /^const selectedRunId = selectedRunState$/m);
  assert.doesNotMatch(source, /^const (?:apiStatus|job|auth|currentManifest|operationReceipts|selectedRunId) = [^\n]*\.value$/m);
});

test("project dossiers expose receipt-backed controls for every pipeline stage", () => {
  assert.match(source, /deriveProjectPipelineStages/);
  assert.match(source, /class="admin-stage-ledger"/);
  for (const label of [
    "Select snapshot", "Fetch history", "Ingest metric input", "Compute core metrics",
    "Fetch patrol history", "Compute patrol metrics", "Validate candidate", "Publish",
  ]) assert.match(`${source}\n${consoleSource}`, new RegExp(label));
  assert.match(source, /Buttons are disabled when an upstream invariant makes the action unsafe/);
  assert.match(source, /Processing is complete/);
  assert.match(source, /promoteQualification/);
  assert.doesNotMatch(source, /Advanced stage controls/);
});
