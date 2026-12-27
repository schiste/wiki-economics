import "./cohort-summary.mjs";
// Cheap, conservative checks before Knip and Clippy resolve full graphs.
import {sources} from "./boundaries.mjs";
import {globSync, readFileSync} from "node:fs";
import {editionName} from "../../site/src/components/edition-name.js";
import {homepageJavaScriptSyntaxErrors} from "./homepage-js.mjs";
import {
  invalidEditionRanking,
  missingRankedRoster,
  missingTop50CampaignProtocol,
  unsupportedEditionDatabases,
} from "./top50.mjs";

function fail(path, message) {
  console.error(`${path}: ${message}`);
  process.exitCode = 1;
}

// Catch reintroduction of known yanked versions before Rust tooling starts.
// The full cargo audit and cargo deny checks track newly published notices.
function yankedVersions(lock) {
  const retired = new Set(["pin-project-lite@0.2.17", "serde@1.0.229", "serde_core@1.0.229", "serde_derive@1.0.229"]);
  return [...lock.matchAll(/^name = "([^"]+)"\s+version = "([^"]+)"/gm)]
    .map(([, name, version]) => name + "@" + version)
    .filter(id => retired.has(id));
}
if (process.argv.includes("--probe") &&
    yankedVersions('name = "serde"\nversion = "1.0.229"')[0] !== "serde@1.0.229") {
  throw new Error("Missed yanked lockfile version");
}
for (const id of yankedVersions(readFileSync("Cargo.lock", "utf8"))) {
  fail("Cargo.lock", "Yanked dependency " + id);
}

// This binary crate uses conventional module paths throughout src/.
const modules = new Set(["src/main.rs"]);
function inventoryDropsErrors(source) {
  return /\.filter_map\(\s*\|entry\|\s*entry\.ok\(\)|\.filter_map\(\s*Result::ok\s*\)/.test(source);
}
if (process.argv.includes("--probe") && !inventoryDropsErrors("entries.filter_map(|entry| entry.ok())")) {
  throw new Error("Missed discarded inventory error");
}

function boundedValidation(source) {
  return /cache\.truncate\(MAX_VALIDATED_GENERATIONS\)/.test(source);
}
function exclusiveStaging(source) {
  return /File::create_new\(&temporary\)/.test(source);
}
if (process.argv.includes("--probe") &&
    (boundedValidation("cache.push_front(item);") || exclusiveStaging("File::create(&temporary)"))) {
  throw new Error("Missed unbounded cache or shared staging file");
}

const rustFiles = globSync("src/**/*.rs");
for (const path of rustFiles) {
  const source = readFileSync(path, "utf8");
  if (path === "src/storage.rs" && !boundedValidation(source)) fail(path, "Bound retained generation manifests");
  if (path === "src/atomic_json.rs" && !exclusiveStaging(source)) fail(path, "Create report staging files exclusively");
  if (inventoryDropsErrors(source)) fail(path, "Propagate directory entry errors");
  if (path === "src/patrol.rs" && (source.match(/static NAMED_DURATION:/g) ?? []).length > 1) {
    fail(path, "Share serialized duration matching between patrol readers");
  }
  if (path === "src/patrol/generation.rs" && /cfg_attr\(not\(test\), allow\(dead_code\)\)/.test(source)) {
    fail(path, "Compile test-only generation helpers under cfg(test)");
  }
  const base = path.replace(/\/(main|mod)\.rs$|\.rs$/, "");
  for (const [, name] of source.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gm)) {
    modules.add(`${base}/${name}.rs`);
    modules.add(`${base}/${name}/mod.rs`);
  }
}
for (const path of rustFiles) {
  if (!modules.has(path)) fail(path, "Rust file outside the module tree");
}

// An exported declaration with no mention in any other source is private.
// Knip handles aliases, barrel re-exports and unused imports.
for (const [path, source] of sources) {
  if (!path.startsWith("site/src/components/")) continue;
  const declarations = /^export (?:async )?(?:class|function|const|let|var) ([\w$]+)/gm;
  for (const [, name] of source.matchAll(declarations)) {
    if (!sources.entries().some(([other, text]) => path !== other && text.includes(name))) {
      fail(path, `unused export ${name}`);
    }
  }
}

// A fleet claim prepares a hidden candidate. Only the publisher can switch
// the active site or snapshot. Legacy refresh stages write into live output.
const isolated = "deploy/toolforge/run-fleet-isolated-prepare.sh";
function unsafeWorker(source) {
  return /run-refresh[^\s]*\.sh/.test(source) ||
    !(source.includes("run-prepare-wiki.sh") || source.includes("run-admin-prepare.sh"));
}
if (process.argv.includes("--probe") && !unsafeWorker("run-prepare-wiki.sh\nrun-refresh-page-week.sh")) {
  throw new Error("Missed live output write from isolated worker");
}
if (process.argv.includes("--probe") && unsafeWorker("run-admin-prepare.sh")) {
  throw new Error("Rejected the lock-held admin wrapper for isolated candidate preparation");
}
if (unsafeWorker(readFileSync(isolated, "utf8"))) fail(isolated, "Use candidate preparation only");
const policy = JSON.parse(readFileSync("config/capacity-qualification.json", "utf8"));
const registry = JSON.parse(readFileSync("config/wiki-lifecycle.json", "utf8"));

// Catch lifecycle contract drift before Rust compilation. Runtime may fill
// contracts missing from a persistent Toolforge registry, but the canonical
// repository config must describe every metric shipped by the binary.
const metricRegistrySource = readFileSync("src/metric_registry.rs", "utf8");
const metricDefinitionsStart = metricRegistrySource.indexOf("pub(crate) const METRIC_DEFINITIONS");
const metricDefinitionsEnd = metricRegistrySource.indexOf("\npub(crate) fn definitions", metricDefinitionsStart);
const metricDefinitions = metricDefinitionsStart < 0 || metricDefinitionsEnd < 0
  ? ""
  : metricRegistrySource.slice(metricDefinitionsStart, metricDefinitionsEnd);
const metricNames = [...metricDefinitions.matchAll(/^\s*name:\s*"([^"]+)",/gm)]
  .map(([, name]) => name);
const contractNames = Object.keys(registry?.publication_contract?.datasets ?? {});
const contractDrift = [
  ...(metricDefinitions ? [] : ["could not locate metric definitions"]),
  ...(metricNames.length ? [] : ["no metric definitions found"]),
  ...[...new Set(metricNames.filter((name, index) => metricNames.indexOf(name) !== index))]
    .map(name => `duplicate metric: ${name}`),
  ...metricNames.filter(name => !contractNames.includes(name)).map(name => `missing contract: ${name}`),
  ...contractNames.filter(name => !metricNames.includes(name)).map(name => `unknown contract: ${name}`),
];
if (process.argv.includes("--probe")) {
  const syntheticMissingContracts = contractNames.filter(name => name !== "labor_cohort_activity");
  if (!metricNames.filter(name => !syntheticMissingContracts.includes(name))
    .includes("labor_cohort_activity")) {
    throw new Error("Missed a missing lifecycle dataset contract");
  }
}
if (contractDrift.length) {
  fail("config/wiki-lifecycle.json", "Publication contract drift: " + contractDrift.join(", "));
}

for (const [wiki, entry] of Object.entries(registry.wikis)) {
  if (entry.refresh === "scheduled" && entry.publication === "published" &&
      (!policy.wikis[wiki] || policy.wikis[wiki].publication_eligible === false)) {
    fail("config/capacity-qualification.json", "Missing production capacity profile for " + wiki);
  }
}

const orchestrationPath = "src/orchestration.rs";
const orchestrationSource = readFileSync(orchestrationPath, "utf8");
const discoveryStart = orchestrationSource.indexOf("pub(crate) fn handle_fleet_discovery(");
const discoveryEnd = orchestrationSource.indexOf("\npub(crate) fn ", discoveryStart + 1);
const discoverySource = discoveryStart < 0 || discoveryEnd < 0
  ? ""
  : orchestrationSource.slice(discoveryStart, discoveryEnd);
if (process.argv.includes("--probe")) {
  const staleSnapshotOnlyDiscovery = "if fleet::ready_index_contains_snapshot(output, wiki, snapshot) { return unchanged }";
  if (/ready_index_has_current_core_receipts\s*\(/.test(staleSnapshotOnlyDiscovery)
      || !/ready_index_contains_snapshot\s*\(/.test(staleSnapshotOnlyDiscovery)) {
    throw new Error("Missed snapshot-only fleet discovery no-op");
  }
  const incompleteReceiptGuard = "if publication::ready_index_has_current_core_receipts(data, output, wiki, snapshot) { return unchanged }";
  if (!/ready_index_has_current_core_receipts\s*\(/.test(incompleteReceiptGuard)
      || /ready_index_contains_snapshot\s*\(/.test(incompleteReceiptGuard)) {
    throw new Error("Missed current-core receipt discovery guard");
  }
  const staleCompletionSkip = "if current_receipts_missing { fleet::enqueue(queue, wiki, snapshot) }";
  const staleCompletionRequeue = "if current_receipts_missing { fleet::enqueue_for_stale_core_receipts(queue, wiki, snapshot) }";
  if (/enqueue_for_stale_core_receipts\s*\(/.test(staleCompletionSkip)
      || !/enqueue_for_stale_core_receipts\s*\(/.test(staleCompletionRequeue)) {
    throw new Error("Missed stale-completion requeue path");
  }
}
if (!/ready_index_has_current_core_receipts\s*\(/.test(discoverySource)
    || /ready_index_contains_snapshot\s*\(/.test(discoverySource)
    || !/enqueue_for_stale_core_receipts\s*\(/.test(discoverySource)) {
  fail(orchestrationPath, "Require current receipts before skipping discovery and bypass stale completion evidence when missing");
}

const fleetPath = "src/fleet.rs";
const fleetSource = readFileSync(fleetPath, "utf8");
const identityStart = fleetSource.indexOf("fn task_identity(");
const identityEnd = fleetSource.indexOf("\nfn previous_task_identity_v2(", identityStart + 1);
const taskIdentitySource = identityStart < 0 || identityEnd < 0
  ? ""
  : fleetSource.slice(identityStart, identityEnd);
if (process.argv.includes("--probe")
    && ("fn task_identity(wiki, snapshot) { hash(wiki, snapshot) }".includes("MetricFamily::CORE")
      && "fn task_identity(wiki, snapshot) { hash(wiki, snapshot) }".includes("family.base_algorithm_version()")
      && "fn task_identity(wiki, snapshot) { hash(wiki, snapshot) }".includes("family.metrics()"))) {
  throw new Error("Missed a synthetic queue identity without core algorithms");
}
if (!taskIdentitySource.includes("MetricFamily::CORE")
    || !taskIdentitySource.includes("family.base_algorithm_version()")
    || !taskIdentitySource.includes("family.metrics()")) {
  fail(fleetPath, "Include the core metric set and algorithm versions in queue identity");
}

const isolatedPath = "deploy/toolforge/run-fleet-isolated-prepare.sh";
const isolatedRebuild = /^rebuild=\$\{WIKI_ECON_PREPARE_REBUILD:-0\}$/m;
if (process.argv.includes("--probe") && isolatedRebuild.test("rebuild=0")) throw new Error("Missed discarded rebuild marker");
if (!isolatedRebuild.test(readFileSync(isolatedPath, "utf8"))) fail(isolatedPath, "Forward the isolated worker rebuild marker");

const fleetWorkerPath = "deploy/toolforge/run-fleet-worker.sh";
const fleetWorkerSource = readFileSync(fleetWorkerPath, "utf8");
const forcePrepareReadySkip = /if\s+\[\s*"\$force_prepare"\s*!=\s*true\s*\]\s*&&\s*ready_index_matches\s+"\$wiki"\s+"\$snapshot"\s*;\s*then/;
const forcePrepareRebuild = /if\s+\[\s*"\$force_prepare"\s*=\s*true\s*\];\s*then\s+export\s+WIKI_ECON_PREPARE_REBUILD=1\s+else\s+export\s+WIKI_ECON_PREPARE_REBUILD=0\s+fi/;
if (process.argv.includes("--probe")) {
  const guardedSkip = 'if [ "$force_prepare" != true ] && ready_index_matches "$wiki" "$snapshot"; then';
  const unguardedSkip = 'if ready_index_matches "$wiki" "$snapshot"; then';
  if (!forcePrepareReadySkip.test(guardedSkip) || forcePrepareReadySkip.test(unguardedSkip)) {
    throw new Error("Missed a synthetic worker ready-index force-prepare regression");
  }
  const rebuildMarker = 'if [ "$force_prepare" = true ]; then\n    export WIKI_ECON_PREPARE_REBUILD=1\n  else\n    export WIKI_ECON_PREPARE_REBUILD=0\n  fi';
  const missingRebuildMarker = 'if [ "$force_prepare" = true ]; then\n    echo forced\n  fi';
  if (!forcePrepareRebuild.test(rebuildMarker) || forcePrepareRebuild.test(missingRebuildMarker)) {
    throw new Error("Missed a synthetic worker forced-rebuild marker regression");
  }
}
if (!forcePrepareReadySkip.test(fleetWorkerSource)) {
  fail(fleetWorkerPath, "Force recomputation for stale core receipts before honoring a matching ready index");
}
if (!forcePrepareRebuild.test(fleetWorkerSource)) {
  fail(fleetWorkerPath, "Pass forced stale-receipt work to prepare-wiki --rebuild");
}

const homepage = "site/src/index.md";
const loadsDetail = /FileAttachment\(\s*["'`].*defaults_/;
if (process.argv.includes("--probe") && !loadsDetail.test('FileAttachment("data/defaults_gdp.json")')) {
  throw new Error("Missed detail attachment on portfolio");
}
if (loadsDetail.test(readFileSync(homepage, "utf8"))) fail(homepage, "Use the compact portfolio attachment");

// A reusable generation must participate in the lookup before a worker can
// declare a no-op. A valid older index alone cannot establish freshness.
const publication = readFileSync("src/publication.rs", "utf8");
const driftPath = "src/publication/drift.rs";
const driftSource = readFileSync(driftPath, "utf8");
const requiredComparisons = ["sha256", "path", "bytes", "rows"].map(field => `a.${field} == b.${field}`);
if (process.argv.includes("--probe")) {
  const missingHash = driftSource.replace("a.sha256 == b.sha256", "true");
  if (requiredComparisons.every(check => missingHash.includes(check))) throw new Error("Missed unchecked rebuild");
}
if (!driftSource.includes("f.metrics().iter().all(") || !requiredComparisons.every(check => driftSource.includes(check))) {
  fail(driftPath, "Require identical verified files for every metric in a rebuilt family");
}
const planner = publication.slice(publication.indexOf("pub(crate) fn plan_wiki_preparation("),
  publication.indexOf("pub(crate) fn plan_wiki_qualification_preparation("));
const indexOnly = /indexed_latest_ready_candidate\s*\(|lookup_ready_candidate\s*\([^)]*\bNone\b/;
if (process.argv.includes("--probe") && !indexOnly.test("lookup_ready_candidate(data, out, wiki, None)")) {
  throw new Error("Missed unqualified candidate lookup");
}
if (indexOnly.test(planner)) fail("src/publication.rs", "Check the reusable path during candidate lookup");

const dashboard = readFileSync("src/dashboard.rs", "utf8");
const bypassesSummary = /for wiki in dashboard_wikis\s*\{\s*let scope = scan_variation_partition\(/;
if (process.argv.includes("--probe") && !bypassesSummary.test("for wiki in dashboard_wikis { let scope = scan_variation_partition(dir, wiki)")) {
  throw new Error("Missed unconditional weekly scan");
}
if (bypassesSummary.test(dashboard)) fail("src/dashboard.rs", "Use receipt-checked weekly summaries");

function unsafeCarryForward(source) {
  return !source.includes("!context.refresh_wikis.contains(wiki)") ||
    !source.includes("old.artifacts == new.artifacts") ||
    !source.includes("old.ready_receipt_sha256 == new.ready_receipt_sha256");
}
const snapshots = publication.slice(publication.indexOf("fn validate_snapshots("), publication.indexOf("pub fn validate("));
if (process.argv.includes("--probe") && !unsafeCarryForward("if age_days > sla { continue; }")) {
  throw new Error("Missed unconditional stale pointer bypass");
}
if (unsafeCarryForward(snapshots)) fail("src/publication.rs", "Require matching prior evidence for overdue editions");

const retention = readFileSync("src/main.rs", "utf8").split("Commands::RetentionApply { lifecycle, wikis } =>")[1]?.split("Commands::")[0];
const skipsReconciliation = source => !source?.includes("publication::reconcile_retained_index(");
if (process.argv.includes("--probe") && !skipsReconciliation("retention::audit_or_apply(data, auth, true)?;")) {
  throw new Error("Missed retention without ready index reconciliation");
}
if (skipsReconciliation(retention)) fail("src/main.rs", "Reconcile retained receipts before leaving publication");

const unsafePatrolPurge = source => !source.includes("crate::patrol::generation_dir(data_dir, wiki, snapshot)") ||
  /paths\.push\(\s*data_dir\.join\("patrol"\)\.join\(wiki\)\s*\)/.test(source);
if (process.argv.includes("--probe") && !unsafePatrolPurge('paths.push(data_dir.join("patrol").join(wiki));')) {
  throw new Error("Missed destructive wiki-wide patrol cleanup");
}
const purge = readFileSync("src/retention.rs", "utf8").split("fn purge_paths(")[1].split("fn path_bytes(")[0];
if (unsafePatrolPurge(purge)) fail("src/retention.rs", "Restrict cleanup to the authorized patrol generation");

const missesWeeklySummary = source => !source.includes("self.variation.observe(");
const rendersNull = /earlierEditions\.length[^\n]*:\s*null\s*}/;
if (process.argv.includes("--probe") && (!missesWeeklySummary("self.semantics.observe(df)?;") ||
    !rendersNull.test("earlierEditions.length ? notice : null}"))) throw new Error("Missed portfolio regression");
const weekly = "src/compute/weekly/mod.rs";
if (missesWeeklySummary(readFileSync(weekly, "utf8"))) fail(weekly, "Summarize weekly rows while writing each batch");
if (rendersNull.test(readFileSync(homepage, "utf8"))) fail(homepage, "Render an empty notice when every edition is current");

const jobsFile = "deploy/toolforge/jobs.yaml";
function monthlySchedule(source) {
  const job = name => source.split("- name: wiki-econ-" + name + "\n")[1]?.split("\n- name:", 1)[0];
  const publisher = job("publish-ready");
  return job("fleet-controller")?.includes('schedule: "0 0 1-15,18,21,24,27,30 * *"') &&
    publisher && !/^\s*schedule:/m.test(publisher);
}
const jobs = readFileSync(jobsFile, "utf8");
if (!monthlySchedule(jobs)) fail(jobsFile, "Require monthly discovery and on-demand publication");
if (process.argv.includes("--probe") && monthlySchedule(jobs.replace("wiki-econ-publish-ready\n", 'wiki-econ-publish-ready\n  schedule: "30 */2 * * *"\n'))) {
  throw new Error("Missed unconditional scheduled publication");
}

const rankingPath = "site/src/top-wikipedias.json";
const invalidRankingProbe = {source: "https://meta.wikimedia.org/wiki/List_of_Wikipedias", rankedOn: "2026-12-16", editions: [{rank: 1, code: "en", name: "English"}]};
if (process.argv.includes("--probe") && !invalidEditionRanking(invalidRankingProbe)) {
  throw new Error("Missed incomplete Wikipedia edition ranking");
}
const ranking = JSON.parse(readFileSync(rankingPath, "utf8"));
if (invalidEditionRanking(ranking)) fail(rankingPath, "Require 50 ordered, uniquely coded Wikipedia editions with names");

const databaseSource = readFileSync("src/fetch.rs", "utf8");
if (process.argv.includes("--probe") && unsupportedEditionDatabases({editions: [{code: "codexprobeunknown"}]}, databaseSource).length !== 1) {
  throw new Error("Missed Wikipedia edition missing from the importer inventory");
}
const unsupportedDatabases = unsupportedEditionDatabases(ranking, databaseSource);
if (unsupportedDatabases.length) fail(rankingPath, "Editions missing from the importer inventory: " + unsupportedDatabases.join(", "));

if (process.argv.includes("--probe") && homepageJavaScriptSyntaxErrors("```js\nconst =\n```").length === 0) {
  throw new Error("Missed invalid homepage JavaScript cell syntax");
}
if (process.argv.includes("--probe") && !missingRankedRoster("const portfolio = {}")) {
  throw new Error("Missed missing top-50 homepage roster");
}
const homepageSource = readFileSync(homepage, "utf8");
if (missingRankedRoster(homepageSource)) {
  fail(homepage, "Render the ranked roster and derive availability from published data");
}
for (const error of homepageJavaScriptSyntaxErrors(homepageSource)) {
  fail(homepage, `Parse homepage JavaScript before the site build: ${error}`);
}
const editionNamePath = "site/src/components/edition-name.js";
/** Editions shown by their code, or by another name than in the ranking. */
const misnamedEditions = (nameOf, wikis, editions) => [
  ...wikis.filter(wiki => !/^\p{Lu}[\p{L} '-]+$/u.test(nameOf(wiki))),
  ...editions.filter(({code, name}) => nameOf(code.replaceAll("-", "_") + "wiki") !== name).map(({code}) => code),
];
if (process.argv.includes("--probe") && misnamedEditions(wiki => wiki, ["cebwiki"], [{code: "sh", name: "Serbo-Croatian"}]).length !== 2) {
  throw new Error("Missed an edition without its name");
}
const misnamed = misnamedEditions(editionName, Object.keys(registry.wikis), Array.isArray(ranking.editions) ? ranking.editions : []);
if (misnamed.length) fail(editionNamePath, "Name these editions: " + misnamed.join(", "));

const adminServerPath = "site/admin-server.cjs";
const adminDispatcherPath = "deploy/toolforge/admin-dispatcher.cjs";
const qualificationWrapperPath = "deploy/toolforge/run-qualify-wiki.sh";
const adminPagePath = "site/src/components/admin-app.js";
const campaignSources = {
  server: readFileSync(adminServerPath, "utf8"),
  dispatcher: readFileSync(adminDispatcherPath, "utf8"),
  qualificationWrapper: readFileSync(qualificationWrapperPath, "utf8"),
  admin: readFileSync(adminPagePath, "utf8"),
  homepage: readFileSync(homepage, "utf8"),
};
if (process.argv.includes("--probe")) {
  const broken = missingTop50CampaignProtocol({
    ...campaignSources,
    dispatcher: campaignSources.dispatcher.replace('childEnvironment.WIKI_ECON_SOURCE_WINDOW_SIZE = "1"', 'childEnvironment.WIKI_ECON_SOURCE_WINDOW_SIZE = "2"'),
  });
  if (!broken.includes("resource-governed qualification wrapper")) {
    throw new Error("Missed a synthetic top-50 qualification resource-window regression");
  }
  const homepageBroken = missingTop50CampaignProtocol({
    ...campaignSources,
    homepage: campaignSources.homepage.replace("```js\n", '```js\nimport * as Plot from "npm:@observablehq/plot"\n'),
  });
  if (!homepageBroken.includes("homepage roster renders independently of chart modules")) {
    throw new Error("Missed a synthetic top-50 homepage chart-coupling regression");
  }
}
for (const missing of missingTop50CampaignProtocol(campaignSources)) {
  fail(adminServerPath, `Top-50 onboarding safety invariant missing: ${missing}`);
}
