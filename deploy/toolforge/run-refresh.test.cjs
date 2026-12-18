const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawn, spawnSync} = require("node:child_process");
const {after, test} = require("node:test");

const repoRoot = path.resolve(__dirname, "../..");
const wrapper = path.join(repoRoot, "deploy", "toolforge", "run-refresh.sh");
// Derived from the registry rather than hardcoded, so promoting a wiki does not
// require editing a positional argument assertion in this file.
const scheduledWikis = require(path.join(repoRoot, "scripts", "wiki-lifecycle.cjs"))
  .loadWikiLifecycle(repoRoot, {});
const scheduledWikiArgs = (() => {
  const {resolveRefreshWikis} = require(path.join(repoRoot, "scripts", "wiki-lifecycle.cjs"));
  return resolveRefreshWikis(scheduledWikis, {}).join(" ");
})();
const runRecordHelper = path.join(repoRoot, "deploy", "toolforge", "run-record.cjs");
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-refresh-lock-"));

after(() => fs.rmSync(fixtureRoot, {recursive: true, force: true}));

function writeExecutable(file, contents) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, contents, {mode: 0o755});
}

function createFixture(name) {
  const root = path.join(fixtureRoot, name);
  const output = path.join(root, "output");
  const siteDist = path.join(root, "site", "dist");
  const ready = path.join(root, "driver-ready");
  const release = path.join(root, "driver-release");
  const driverArgs = path.join(root, "driver-args");
  const driverEnv = path.join(root, "driver-env");
  const fakeBinary = path.join(root, "bin", "wiki-econ");
  const fakeDriver = path.join(root, "bin", "refresh-driver");
  fs.mkdirSync(output, {recursive: true});

  writeExecutable(
    fakeBinary,
    `#!/bin/sh
set -eu
case " $* " in
  *" cleanup-stale "*) printf '%s\\n' '{"removed":[]}' ;;
  *" snapshot-resolve "*)
    if [ -n "\${FAKE_SNAPSHOT_CALLS:-}" ]; then
      printf '%s\\n' called >> "$FAKE_SNAPSHOT_CALLS"
    fi
    if [ "\${FAKE_SNAPSHOT_LOG:-0}" = "1" ]; then
      printf '%s\\n' 'run_id=fake-run INFO snapshot resolver diagnostic=visible'
    fi
    printf '%s\\n' "\${FAKE_SNAPSHOT:-2026-07}" ;;
  *) echo "unexpected fake wiki-econ invocation: $*" >&2; exit 2 ;;
esac
`,
  );

  writeExecutable(
    fakeDriver,
    `#!/bin/sh
set -eu
node "$FAKE_RUN_RECORD_HELPER" event started fake_pipeline "" "" ""
if [ -n "\${FAKE_DRIVER_ARGS:-}" ]; then
  printf '%s\n' "$*" > "$FAKE_DRIVER_ARGS"
fi
if [ -n "\${FAKE_DRIVER_ENV:-}" ]; then
  printf '%s\n%s\n%s\n%s\n%s\n' \
    "$RAYON_NUM_THREADS" \
    "$POLARS_MAX_THREADS" \
    "$WIKI_ECON_SOURCE_WORKERS" \
    "$WIKI_ECON_REQUIRE_QUALIFIED_PROFILE" \
    "\${WIKI_ECON_WEEKLY_BUCKET_COUNT:-unset}" > "$FAKE_DRIVER_ENV"
fi
if [ -n "\${FAKE_DRIVER_READY:-}" ]; then
  : > "$FAKE_DRIVER_READY"
fi
while [ -n "\${FAKE_DRIVER_RELEASE:-}" ] && [ ! -f "$FAKE_DRIVER_RELEASE" ]; do
  sleep 0.05
done
if [ "\${FAKE_REFRESH_EXIT:-0}" -ne 0 ]; then
  node "$FAKE_RUN_RECORD_HELPER" event failed fake_pipeline "" 10 "fake pipeline failure"
  exit "$FAKE_REFRESH_EXIT"
fi
mkdir -p "$WIKI_ECON_OUTPUT_DIR" "$WIKI_ECON_SITE_DIST_DIR"
for artifact in \\
  manifest.json defaults_business.json defaults_gdp.json defaults_inequality.json \\
  defaults_labor.json defaults_patrol.json defaults_edit_variation.json \\
  business_funnel.parquet gdp.parquet gdp_activity_tiers.parquet \\
  gdp_user_type_share.parquet inequality.parquet labor_churn.parquet \\
  labor_cohorts.parquet labor_cohort_activity.parquet labor_monthly.parquet patrol.parquet
do
  if [ "$artifact" = "labor_cohort_activity.parquet" ] && [ "\${FAKE_OMIT_COHORT_ACTIVITY:-0}" = "1" ]; then
    continue
  fi
  : > "$WIKI_ECON_OUTPUT_DIR/$artifact"
done
for page in business.html gdp.html inequality.html labor.html cohorts.html patrol.html edit-variation.html; do
  : > "$WIKI_ECON_SITE_DIST_DIR/$page"
done
node "$FAKE_RUN_RECORD_HELPER" event completed fake_pipeline "" 10 ""
`,
  );

  const env = {
    ...process.env,
    WIKI_ECON_BIN: fakeBinary,
    WIKI_ECON_DATA_DIR: path.join(root, "data"),
    WIKI_ECON_ENV: "test",
    WIKI_ECON_IMAGE_SOURCE_COMMIT: "b".repeat(40),
    WIKI_ECON_IMAGE_SOURCE_REF: `toolforge-image-${"b".repeat(40)}`,
    WIKI_ECON_IMAGE_DIGEST: `registry/image@sha256:${"c".repeat(64)}`,
    WIKI_ECON_JOB_IDENTITY: "test-toolforge-job",
    WIKI_ECON_PROCESS_IDENTITY: "test-toolforge-process",
    WIKI_ECON_OUTPUT_DIR: output,
    WIKI_ECON_REFRESH_DRIVER: fakeDriver,
    WIKI_ECON_REFRESH_LOCK_HEARTBEAT_SECS: "1",
    WIKI_ECON_REFRESH_LOCK_RECHECK_SECS: "0",
    WIKI_ECON_REFRESH_LOCK_STALE_SECS: "3600",
    WIKI_ECON_REFRESH_LOG_TEE: "0",
    WIKI_ECON_ROOT: root,
    WIKI_ECON_SITE_DIST_DIR: siteDist,
    WIKI_ECON_SITE_DIR: path.join(root, "site"),
    WIKI_ECON_SOURCE_COMMIT: "a".repeat(40),
    WIKI_ECON_TOOLFORGE_APP_ROOT: path.join(root, "app"),
    WIKI_ECON_WIKI_LIFECYCLE_FILE: path.join(repoRoot, "config", "wiki-lifecycle.json"),
    FAKE_RUN_RECORD_HELPER: runRecordHelper,
  };
  return {driverArgs, driverEnv, env, output, ready, release};
}

function runFixture(fixture, extraEnv = {}) {
  return spawnSync(wrapper, [], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {...fixture.env, ...extraEnv},
  });
}

async function waitForFile(file, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForStatus(output, predicate, timeoutMs = 60000) {
  const statusFile = path.join(output, ".refresh-status.json");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
      if (predicate(status)) return status;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for matching status in ${statusFile}`);
}

function collectChild(child) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status, signal) => resolve({status, signal, stdout, stderr}));
  });
}

test("an active refresh owns metadata, rejects overlap, and releases cleanly", async () => {
  const fixture = createFixture("active");
  const first = spawn(wrapper, [], {
    cwd: repoRoot,
    env: {
      ...fixture.env,
      FAKE_DRIVER_ARGS: fixture.driverArgs,
      FAKE_DRIVER_ENV: fixture.driverEnv,
      FAKE_DRIVER_READY: fixture.ready,
      FAKE_DRIVER_RELEASE: fixture.release,
      WIKI_ECON_RUN_ID: "active-run",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const firstResult = collectChild(first);
  await waitForFile(fixture.ready);

  const lockDir = path.join(fixture.output, ".refresh-lock");
  const owner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"));
  assert.equal(owner.run_id, "active-run");
  assert.equal(owner.job_identity, "test-toolforge-job");
  assert.equal(owner.process_identity, "test-toolforge-process");
  assert.equal(owner.selected_snapshot, "2026-07");
  assert.ok(Number.isSafeInteger(owner.pid) && owner.pid > 0);
  assert.doesNotThrow(() => process.kill(owner.pid, 0));
  assert.match(owner.started_at, /^\d{4}-\d{2}-\d{2}T/);

  const liveStatus = await waitForStatus(
    fixture.output,
    (status) => status.selectedSnapshot === "2026-07" && status.currentStage === "fake_pipeline",
  );
  assert.equal(liveStatus.state, "running");
  assert.equal(liveStatus.runId, "active-run");
  assert.equal(liveStatus.exitCode, null);
  assert.match(liveStatus.heartbeatAt, /^\d{4}-\d{2}-\d{2}T/);

  const second = runFixture(fixture, {WIKI_ECON_RUN_ID: "overlapping-run"});
  assert.equal(second.status, 75, `${second.stdout}\n${second.stderr}`);
  assert.match(
    fs.readFileSync(path.join(fixture.output, "logs", "refresh", "overlapping-run.log"), "utf8"),
    /Another wiki-economics refresh is already running/,
  );
  const statusAfterOverlap = JSON.parse(fs.readFileSync(path.join(fixture.output, ".refresh-status.json"), "utf8"));
  assert.equal(statusAfterOverlap.runId, "active-run");
  assert.equal(statusAfterOverlap.state, "running");

  fs.writeFileSync(fixture.release, "release\n");
  const completed = await firstResult;
  assert.equal(completed.status, 0, `${completed.stdout}\n${completed.stderr}`);
  assert.equal(fs.existsSync(lockDir), false);
  const status = JSON.parse(fs.readFileSync(path.join(fixture.output, ".refresh-status.json"), "utf8"));
  assert.equal(status.runId, "active-run");
  assert.equal(status.selectedSnapshot, "2026-07");
  assert.equal(status.exitCode, 0);
  assert.equal(status.state, "succeeded");
  assert.equal(status.currentStage, null);
  assert.equal(status.stageDurationsMs.fake_pipeline, 10);
  assert.equal(status.provenance.sourceCommit, "a".repeat(40));
  assert.equal(status.logFile, "active-run.log");
  const runLog = fs.readFileSync(path.join(fixture.output, "logs", "refresh", "active-run.log"), "utf8");
  assert.match(runLog, /refresh start run_id=active-run/);
  assert.match(runLog, /"type":"wiki_econ_stage_summary"/);
  assert.match(runLog, /"type":"wiki_econ_run_summary"/);
  assert.match(runLog, /refresh end run_id=active-run exit_code=0/);
  assert.doesNotMatch(runLog, /\u001b\[/);
  assert.equal(
    fs.readFileSync(fixture.driverArgs, "utf8").trim(),
    `--version 2026-07 ${scheduledWikiArgs}`,
  );
  assert.equal(fs.readFileSync(fixture.driverEnv, "utf8"), "1\n1\n1\n1\nunset\n");
});

test("toolforge refresh forces adaptive profile qualification", () => {
  const fixture = createFixture("qualified-profile");
  const result = runFixture(fixture, {
    FAKE_DRIVER_ENV: fixture.driverEnv,
    WIKI_ECON_REQUIRE_QUALIFIED_PROFILE: "0",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(fs.readFileSync(fixture.driverEnv, "utf8"), "1\n1\n1\n1\nunset\n");
});

test("production refresh rejects an unknown stage", () => {
  const fixture = createFixture("unknown-stage");
  const result = runFixture(fixture, {WIKI_ECON_REFRESH_STAGE: "bogus"});
  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /requires WIKI_ECON_REFRESH_STAGE to be all, ingest, metrics, lifecycle, page-week, patrol, publish, compute, or site/);
  assert.equal(fs.existsSync(path.join(fixture.output, ".refresh-lock")), false);
});

test("an on-demand stage is passed through to the refresh driver", () => {
  const fixture = createFixture("stage-passthrough");
  const result = runFixture(fixture, {
    WIKI_ECON_REFRESH_STAGE: "ingest",
    FAKE_DRIVER_ARGS: fixture.driverArgs,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(
    fs.readFileSync(fixture.driverArgs, "utf8").trim(),
    `--version 2026-07 ${scheduledWikiArgs} --stage ingest`,
  );
});

test("the staged ingest job records a resumable pipeline lease", () => {
  const fixture = createFixture("pipeline-ingest");
  const result = runFixture(fixture, {
    WIKI_ECON_REFRESH_STAGE: "ingest",
    WIKI_ECON_PIPELINE_MODE: "1",
    WIKI_ECON_RUN_ID: "pipeline-ingest-run",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const state = JSON.parse(fs.readFileSync(path.join(fixture.output, ".pipeline-state.json"), "utf8"));
  assert.equal(state.pipeline_id, "pipeline-ingest-run");
  assert.equal(state.snapshot, "2026-07");
  assert.equal(state.current_stage, null);
  assert.equal(state.stages.ingest.status, "succeeded");
  assert.equal(state.stages.metrics.status, "pending");
  const qualificationReceipt = JSON.parse(fs.readFileSync(
    path.join(fixture.output, "_qualification", "pipeline-ingest-run", "ingest.pipeline-ingest-run.json"),
    "utf8",
  ));
  assert.equal(qualificationReceipt.status, "succeeded");
  assert.equal(qualificationReceipt.stage, "ingest");
  assert.ok(qualificationReceipt.wall_time_ms >= 0);
  assert.ok(qualificationReceipt.resources.cgroup);
});

test("queued pipeline ingest uses its pinned snapshot without resolving again", () => {
  const fixture = createFixture("pipeline-ingest-pinned-snapshot");
  const snapshotCalls = path.join(fixture.output, "snapshot-resolve-calls.txt");
  const result = runFixture(fixture, {
    WIKI_ECON_REFRESH_STAGE: "ingest",
    WIKI_ECON_PIPELINE_MODE: "1",
    WIKI_ECON_PIPELINE_WIKIS: "enwiki",
    WIKI_ECON_PREPARE_SNAPSHOT: "2026-09",
    WIKI_ECON_RUN_ID: "pipeline-ingest-pinned-run",
    FAKE_DRIVER_ARGS: fixture.driverArgs,
    FAKE_SNAPSHOT_CALLS: snapshotCalls,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(
    fs.readFileSync(fixture.driverArgs, "utf8").trim(),
    "--version 2026-09 enwiki --stage ingest",
  );
  assert.equal(fs.existsSync(snapshotCalls), false);
  const state = JSON.parse(fs.readFileSync(
    path.join(fixture.output, ".pipeline-state.json"), "utf8"));
  assert.equal(state.snapshot, "2026-09");
});

test("the staged ingest job permits an explicitly registered qualification wiki", () => {
  const fixture = createFixture("pipeline-qualification-ingest");
  const result = runFixture(fixture, {
    WIKI_ECON_REFRESH_STAGE: "ingest",
    WIKI_ECON_PIPELINE_MODE: "1",
    WIKI_ECON_PIPELINE_WIKIS: "dewiki",
    WIKI_ECON_RUN_ID: "pipeline-qualification-ingest-run",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const state = JSON.parse(fs.readFileSync(path.join(fixture.output, ".pipeline-state.json"), "utf8"));
  assert.deepEqual(state.wikis, ["dewiki"]);
});

test("snapshot resolver logs do not corrupt the machine-readable version", () => {
  const fixture = createFixture("snapshot-resolver-logs");
  const result = runFixture(fixture, {
    FAKE_SNAPSHOT_LOG: "1",
    WIKI_ECON_RUN_ID: "snapshot-resolver-logs-run",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const status = JSON.parse(fs.readFileSync(path.join(fixture.output, ".refresh-status.json"), "utf8"));
  assert.equal(status.state, "succeeded");
  assert.equal(status.selectedSnapshot, "2026-07");
  assert.match(
    fs.readFileSync(path.join(fixture.output, "logs", "refresh", "snapshot-resolver-logs-run.log"), "utf8"),
    /snapshot resolver diagnostic=visible/,
  );
});

test("a site-only refresh cannot discover or select a newer snapshot", () => {
  const fixture = createFixture("site-without-discovery");
  const result = runFixture(fixture, {
    WIKI_ECON_REFRESH_STAGE: "site",
    FAKE_DRIVER_ARGS: fixture.driverArgs,
    FAKE_SNAPSHOT: "invalid-if-resolved",
    WIKI_ECON_RUN_ID: "site-only-run",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(fs.readFileSync(fixture.driverArgs, "utf8").trim(), "--stage site");

  const status = JSON.parse(fs.readFileSync(path.join(fixture.output, ".refresh-status.json"), "utf8"));
  assert.equal(status.state, "succeeded");
  assert.equal(status.selectedSnapshot, null);
  assert.equal(status.stages.some((stage) => stage.stage === "snapshot_resolve"), false);
});

test("a site-only refresh accepts missing optional current-year cohort activity", () => {
  const fixture = createFixture("site-without-cohort-activity");
  const result = runFixture(fixture, {
    WIKI_ECON_REFRESH_STAGE: "site",
    FAKE_OMIT_COHORT_ACTIVITY: "1",
    WIKI_ECON_RUN_ID: "site-without-cohort-activity-run",
  });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const status = JSON.parse(fs.readFileSync(path.join(fixture.output, ".refresh-status.json"), "utf8"));
  assert.equal(status.state, "succeeded");
  assert.equal(status.failingStage, null);
});

test("a demonstrably stale cross-job lock is recovered", () => {
  const fixture = createFixture("stale");
  const lockDir = path.join(fixture.output, ".refresh-lock");
  fs.mkdirSync(lockDir, {recursive: true});
  fs.writeFileSync(path.join(lockDir, "owner-token"), "abandoned-token\n");
  fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({
    schema_version: 1,
    run_id: "abandoned-run",
    started_at: "2020-01-01T00:00:00Z",
    start_epoch: 1,
    pid: 999999,
    job_identity: "abandoned-toolforge-pod",
    process_identity: "abandoned-toolforge-pod",
    owner_token: "abandoned-token",
    selected_snapshot: "2020-01",
    heartbeat_at: "2020-01-01T00:00:00Z",
    heartbeat_epoch: 1,
  }));

  const result = runFixture(fixture, {
    WIKI_ECON_REFRESH_LOCK_STALE_SECS: "1",
    WIKI_ECON_RUN_ID: "recovery-run",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(
    fs.readFileSync(path.join(fixture.output, "logs", "refresh", "recovery-run.log"), "utf8"),
    /Recovered demonstrably stale refresh lock/,
  );
  assert.equal(fs.existsSync(lockDir), false);
});

test("a recent malformed lock fails closed instead of being stolen", () => {
  const fixture = createFixture("malformed");
  const lockDir = path.join(fixture.output, ".refresh-lock");
  fs.mkdirSync(lockDir, {recursive: true});

  const result = runFixture(fixture, {WIKI_ECON_RUN_ID: "blocked-run"});
  assert.equal(result.status, 75, `${result.stdout}\n${result.stderr}`);
  assert.match(
    fs.readFileSync(path.join(fixture.output, "logs", "refresh", "blocked-run.log"), "utf8"),
    /Active lock has no readable owner metadata/,
  );
  assert.equal(fs.existsSync(lockDir), true);
  assert.equal(fs.existsSync(path.join(fixture.output, ".refresh-status.json")), false);
});

test("failure records status and never strands the owned lock", () => {
  const fixture = createFixture("failure");
  const result = runFixture(fixture, {
    FAKE_REFRESH_EXIT: "9",
    WIKI_ECON_RUN_ID: "failed-run",
  });
  assert.equal(result.status, 9, `${result.stdout}\n${result.stderr}`);
  assert.equal(fs.existsSync(path.join(fixture.output, ".refresh-lock")), false);
  const status = JSON.parse(fs.readFileSync(path.join(fixture.output, ".refresh-status.json"), "utf8"));
  assert.equal(status.runId, "failed-run");
  assert.equal(status.selectedSnapshot, "2026-07");
  assert.equal(status.exitCode, 9);
  assert.equal(status.state, "failed");
  assert.equal(status.failingStage, "fake_pipeline");
  assert.equal(status.error, "fake pipeline failure");
});

test("a staged failure is retained in the pipeline coordinator", () => {
  const fixture = createFixture("pipeline-failure");
  const result = runFixture(fixture, {
    WIKI_ECON_REFRESH_STAGE: "ingest",
    WIKI_ECON_PIPELINE_MODE: "1",
    WIKI_ECON_RUN_ID: "pipeline-failed-run",
    FAKE_REFRESH_EXIT: "9",
  });
  assert.equal(result.status, 9, `${result.stdout}\n${result.stderr}`);
  const state = JSON.parse(fs.readFileSync(path.join(fixture.output, ".pipeline-state.json"), "utf8"));
  assert.equal(state.current_stage, null);
  assert.equal(state.state, "failed");
  assert.equal(state.stages.ingest.status, "failed");
  assert.match(state.stages.ingest.error, /fake pipeline failure|command exited 9|status 9/);
});
