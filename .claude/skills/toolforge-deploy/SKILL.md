---
name: toolforge-deploy
description: Deploy wiki-economics to Toolforge production over SSH — normal binary release, image rebuild, on-demand ingest/compute/site jobs, and status checks. Use whenever the user asks to deploy, redeploy, rebuild the Toolforge image, or trigger a production refresh/compute/site build for this repo.
---

# Toolforge deploy (wiki-economics)

Full reference: `deploy/toolforge/README.md`. This skill is the fast path for the
actions an operator actually runs, plus the failure modes hit in practice.
When anything here disagrees with the README, trust the README — it's the
source of truth and gets updated more often than this file.

Production deployment is operator-driven over SSH. There is no auto-deploy:
GitHub Actions builds and retains the release artifact but never touches
Toolforge.

## Before touching anything: check for concurrent operators

This repo's Toolforge tool account can be operated by more than one agent at
once (another Claude session, a Codex session, a human). All of them share
the same `current` release symlink, the same built image, and the same
`.refresh-lock`. Before rebuilding the image or running a job:

1. `ListAgents` — any peer session that might also be working on this repo.
2. If Chau7 is available, check `mcp__chau7__chau7_state_snapshot` (or grep
   its saved output for `.tabs[]`) for another tab with
   `cwd: ".../wiki-economics"` and `status: running`. It may be running its
   own ad hoc one-off jobs (e.g. `wiki-econ-repair-<wiki>-<sha>`,
   `wiki-econ-publish-<sha>`) outside `jobs.yaml`.
3. If the `current` symlink or a running job doesn't match what you expect,
   don't guess who owns it — ask the user, and check with any peer session
   directly (`SendMessage`) before proceeding. A peer's own denial is
   informative but not proof; get the user to confirm ownership either way.
4. If someone else's deploy is a superset of the commit you care about
   (ahead on `main`, same feature included), the simplest correct move is
   often to let their run finish and verify the result — not to race it with
   your own.

## Normal binary release + deploy

1. Wait for CI on the target commit to pass, including `toolforge-release`
   (it's skipped if `coverage` or another quality gate fails — check the run,
   don't assume).
2. Download the release artifact:
   ```sh
   gh run download <run-id> --repo <owner>/wiki-economics --name wiki-econ-linux-x86_64-<full-40-char-sha> --dir <dir>
   ```
   The tarball lands nested: `<dir>/wiki-economics/wiki-economics/target/release/wiki-econ-release-<sha>.tar.gz`
   — `find`/`ls` for it rather than assuming it's directly under `<dir>`.
   If `gh run download` or `download-site-source.sh` cannot connect to
   `api.github.com`, retry that official command with network access enabled
   for the shell. Keep the checksum and attestation verification in the
   deploy script; do not substitute a direct artifact URL or skip verification.
3. Deploy it:
   ```sh
   TOOLFORGE_SSH_TARGET=<target> deploy/toolforge/deploy-binary.sh <bundle.tar.gz> <full-40-char-sha> <bundle.tar.gz.sha256>
   ```
   This verifies checksum, file manifest, `gh attestation verify`, and ELF
   arch locally before it ever opens an SSH connection, then installs,
   prunes old releases (keeps 3 by default), and restarts the webservice.
4. Confirm: `readlink -f /data/project/wiki-economics/app/current` should
   resolve to a `releases/<the-sha>` directory.

## Image rebuild

The built container image is a **separate artifact** from the binary deploy
and must be rebuilt to match, or `scripts/lib/wiki_econ.sh`'s runtime guard
fails closed with `Binary and image source commits disagree` on every job
run. Rebuild after every binary deploy that changes the commit:

1. Push an immutable tag first — the rebuild script verifies via
   `git ls-remote` that this ref resolves to the expected commit, both before
   and after the build:
   ```sh
   git tag toolforge-image-<full-40-char-sha> <sha> && git push origin toolforge-image-<full-40-char-sha>
   ```
2. Run `deploy/toolforge/rebuild-image.sh <repo-url> <ref> <sha>`.
3. **The Toolforge Build Service is sometimes down** (`BuildClientError: The
   build service seems to be down`). This is a real, external, sometimes
   30+-minute outage — not a one-off flake after 2+ consecutive identical
   failures. Retry on a ~5 minute interval rather than giving up; don't
   escalate to the user as broken until you've done a few retries.
4. On success the script restarts `wiki-econ-admin` and any `continuous*`
   jobs itself — no separate restart needed.

## On-demand pipeline and site jobs

Pipeline jobs such as `wiki-econ-pipeline-ingest` are not kept loaded. Load
only the specific pipeline stage needed by the current sequence:

```sh
become wiki-economics toolforge jobs load --job <pipeline-stage> /workspace/deploy/toolforge/jobs.yaml
```

Loading starts the selected stage; `--job <name>` creates only that job. The
legacy `wiki-econ-refresh`, `wiki-econ-ingest`, `wiki-econ-compute`, and
`wiki-econ-site` entries remain compatibility/recovery definitions. Do not
load those entries for normal pipeline work.

For a frontend-only release, install the verified `wiki-econ-site-source`
artifact as described in the README, then publish the current data with this
site-only job. It does not rerun ingest or compute:

```sh
become wiki-economics toolforge jobs run --command /workspace/deploy/toolforge/run-refresh-site.sh --image tool-wiki-economics/tool-wiki-economics:latest --filelog --mem 2Gi --cpu 1 --mount all wiki-econ-site
```

Stage order matters: `wiki-econ-site` builds only against whatever a prior
`wiki-econ-compute` last published — it does **not** regenerate data. If a
new binary produces a new/renamed output artifact, `wiki-econ-site` will fail
with something like `Not found: /data/<new-artifact>.json` until
`wiki-econ-compute` runs again with the new binary. `wiki-econ-compute`
itself assumes a prior `wiki-econ-ingest` already populated the generation —
its stage-fingerprint checks fail closed otherwise.

`wiki-econ-compute`/`wiki-econ-ingest` can also fail with `qualified
production compute requires a persisted workload profile for <wiki>`. This
means `data/snapshots/<wiki>/<snapshot>/workload-profile.json` is missing —
only the `ingest` stage's `governed_snapshot_with_sizes` path persists it. If
markers/source data are already on disk this is cheap (no re-download):
running `wiki-econ-ingest` alone backfills the profile.

## Monthly discovery and new-edition qualification

Treat the fleet controller's daily checks as polling cadence, not as evidence
that a new source snapshot is published daily. Confirm availability from the
resolved snapshot and publication records, and cross-check the freshness
endpoint and controller log; a pending-looking scheduler listing alone does
not establish that processing is stuck.

Before qualifying a new edition, confirm that it is registered in the
persisted production wiki lifecycle. A workload profile does not register a
wiki. Use the authenticated admin onboarding operation, then rerun the
qualification; do not edit the runtime lifecycle file or durable queue by
hand. Follow only source-specific, reviewed empty-history policies: a
header-only archive or missing year is acceptable only for the wiki and years
explicitly covered by that policy.

A successful qualification is not publication approval. Keep the edition
hidden and publication-ineligible while reviewing its measured row counts.
Preserve existing publication floors unless an authenticated admin review
explicitly approves per-edition minima, then promote through the lifecycle
workflow.

## Verify a newly added dashboard metric

A fleet completion only proves candidate preparation. For forced work, check
the pinned snapshot and actual `prepare-wiki --rebuild` invocation, including
the isolated worker. Compare the candidate's `ready.json` with
`output/publication-gate.json` at `wiki_proofs[wiki].artifacts[metric]`.
Confirm the selected run, rows and file SHA-256, then check the live browser
partition and filtered totals. If publication stops, inspect that run's
`.preflight.json`. Compare the complete family's file hashes before assuming
changed receipt identifiers mean changed values. Keep integrity checks enabled.

## Checking job state and logs

- `become wiki-economics toolforge jobs list` — state (`Running for Ns`,
  `Failed`, or gone entirely once a one-off completes and gets swept).
- Logs are `filelog: true`, i.e. plain files at
  `/data/project/wiki-economics/<job-name>.out` / `.err` — **not**
  retrievable via `toolforge jobs logs <name>` for this job type.
- These log files persist across runs, so a `.err` tail may be historical.
  Check each file's modification time, then match the newest
  `wiki_econ_run_summary.runId` in `.out` to the current job start. Confirm
  that summary's `state`, `failingStage`, and (for site jobs)
  `publishedSiteGeneration` before declaring the run's result. Treat `.err`
  lines older than the current job as historical; if the current run has no
  matching summary, correlate the job status and report the outcome as unknown
  rather than inferring it from a stale tail.
- Always inspect the current `.out`/`.err` evidence before declaring success or
  failure. A Monitor/poll loop reporting "SUCCESS" from a piped command
  without `set -o pipefail` is checking `tee`'s exit code, not the real one —
  seen once in practice, silently wrong.

## Scripting gotchas hit in production use

- **Never name a shell variable `status` in a script that might run under
  zsh** — it's a read-only special variable there and assignment crashes the
  script (`read-only variable: status`). Use `job_status` or similar.
- When piping a remote command's output through `tee` for logging, add
  `set -o pipefail` (or skip the pipe and redirect directly with `>>` then
  check `$?`) — otherwise `if cmd | tee file; then` always sees success.
- A `run_in_background: true` Bash call with a manually-appended `&` inside
  the command double-backgrounds and returns almost instantly; it does not
  kill the real process, but it's confusing to reason about — don't add your
  own `&` when the tool already backgrounds the command.

## Verifying the deploy actually landed

Don't declare success from job exit status alone:

```sh
curl -s -o /dev/null -w "HTTP %{http_code}\n" https://wiki-economics.toolforge.org/
curl -s https://wiki-economics.toolforge.org/ | grep -o '<marker-string-from-the-new-feature>'
```

and cross-check `readlink -f /data/project/wiki-economics/site-dist` against
the `publishedSiteGeneration` value in the job's terminal
`wiki_econ_run_summary` JSON line.
