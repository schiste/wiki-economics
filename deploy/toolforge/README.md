# Toolforge Deployment

wiki-economics can also run on Wikimedia Toolforge, as an alternative to the
Cloud VPS deployment documented in `docs/cloud-vps-deploy.md`. The shared
contract still applies: this changes orchestration, not pipeline logic —
`scripts/setup.sh`, `scripts/refresh.sh`, and `scripts/build-site.sh` are
reused unmodified.

Toolforge is a materially different platform from Cloud VPS: no root, no
systemd, no persistent VM. Containers run as Kubernetes Jobs/webservices,
and storage is NFS-backed under `/data/project/<tool>`. Toolforge's shared NFS
currently has no per-tool quota; its free space is shared capacity, not a
private reservation. Measure live headroom and keep reproducible data bounded.
The project has a binding no-expansion resource contract: see
[`docs/toolforge-resource-envelope.md`](../../docs/toolforge-resource-envelope.md).
Enwiki must fit the current 6 GiB/4-vCPU per-job and 24 GiB/16-vCPU namespace
ceilings; no quota increase is assumed or requested as part of onboarding.
The [generated lifecycle table](../../docs/generated/stack-reference.md#published-wiki-lifecycle)
is the source of truth for scheduled Toolforge datasets and paused imports.
The scheduled datasets are afwiki, arwiki, arzwiki, dewiki, elwiki, enwiki,
eswiki, frwiki, hawiki, itwiki, jawiki, nlwiki, ptwiki, svwiki, swwiki,
viwiki, yowiki, and zhwiki; the controller checks each on the monthly discovery schedule.
frwiki completed the measured capacity qualification documented in
[`docs/benchmarking.md`](../../docs/benchmarking.md) and uses the qualified
256-logical-bucket envelope through the adaptive `small` profile. dewiki and
enwiki were promoted to `published`/`scheduled` through the authenticated admin;
enwiki is pinned to the `isolated` resource class and its August 2026 promotion
receipts are recorded in the capacity policy. Discovery runs at midnight UTC on days 1–15 and 18, 21, 24, 27 and 30.
The isolated worker processes a complete
monthly enwiki snapshot sequentially within the existing per-job ceilings.

## Files

- No Dockerfile: Toolforge's Build Service still builds the Node runtime,
  the single root npm workspace and lockfile, repository scripts, and `Procfile` into its supported
  Cloud Native Buildpack image. `RustConfig` sets `RUST_SKIP_BUILD=1`, so the
  detected Rust buildpack does not repeat the expensive Cargo build. Set the
  build-only variable `WIKI_ECON_BUILD_RUST=1` for an emergency manual build.
  Refresh jobs reuse the image's root `node_modules`; production deliberately
  fails instead of running `npm ci` over the network.
  Root `package.json` pins Node.js and npm exactly; the generated
  [stack reference](../../docs/generated/stack-reference.md) renders the
  values used by CI and local version-manager files. Observable builds
  copy the reviewed cache under `site/vendor/observable-cache` into a clean
  source tree and run with network APIs disabled.
- `.github/workflows/ci.yml` builds the release binary on an x86-64 Ubuntu
  24.04 runner after the quality, site, coverage, and security jobs pass (the
  Rust-only ones — `quality-rust`, `coverage`, `security-rust` — are skipped
  rather than run when a change touches only site content, per
  [CI Structure](../../docs/development.md#ci-structure)). It validates
  the ELF format, dynamic libraries, and `--help`, produces three CycloneDX
  SBOMs, notices, checksums, provenance and a GitHub artifact attestation,
  uploads the sealed 30-day artifact, and leaves deployment to an operator
  using the Toolforge SSH bastion.
- The same workflow emits a much smaller, independently attested
  `wiki-econ-site-source-<git-sha>` artifact whenever public site sources
  change. It contains only the root npm manifests and the allowlisted
  `site/src`, `site/data-build`, configuration, and footer inputs. Every file
  has a deterministic receipt and SHA-256. Frontend-only changes install this
  artifact under `/data/project/wiki-economics/site-sources/releases/<git-sha>`
  and switch `site-sources/current`; they do not rebuild the Rust binary or
  Build Service image.
- `deploy-binary.sh` verifies the GitHub attestation and sealed release locally,
  uploads its single archive to a staging path, and calls
  `install-binary.sh` as the tool account. Releases live at
  `/data/project/wiki-economics/app/releases/<git-sha>/wiki-econ`; the stable
  runtime path is `/data/project/wiki-economics/app/current/wiki-econ`.
  Each immutable release also retains its SBOMs, complete notices,
  `SHA256SUMS`, and `release-provenance.json`, tying all identities to exact
  Node, npm, Rust, browser-package, lockfile, OS, and shared-library versions
  observed by CI.
  `deploy-binary.sh` also updates the tool-wide `WIKI_ECON_SOURCE_COMMIT` and
  `WIKI_ECON_BINARY_SHA256` values from the verified release before restarting
  the webservice, so runtime provenance guards follow `app/current`. The
  independently verified image identity remains unchanged by a binary-only
  deployment.
  `prune-releases.sh` verifies checksums and smoke tests before retaining the
  live release plus two known-good rollback releases. It also removes exact-SHA
  interrupted uploads after 24 hours. Both limits are configurable with
  `WIKI_ECON_RELEASE_RETENTION` and `WIKI_ECON_INCOMING_STALE_SECS`.
- `rollback-binary.sh` validates a retained release and atomically changes
  `current` without compiling or downloading anything.
- `rebuild-image.sh` rebuilds only the Toolforge image and restarts continuous
  processes. It uses detached JSON output and polls the exact build ID, so a
  disconnected log stream or concurrent build cannot produce a false result.
- `download-site-source.sh` and `deploy-site-source.sh` verify the successful
  workflow SHA, archive checksum, GitHub attestation, exact file inventory,
  per-file hashes, and content identity before the remote installer switches
  the immutable site-source symlink. The installer retains three compact
  source releases. The active Rust binary, Node image, and site source may
  therefore come from different commits; each is verified independently and
  all three identities are recorded in refresh run provenance.
- `jobs.yaml` — one Rust fleet controller, two fixed small-wiki workers, two
  fixed medium/large workers, one 6 GiB / 4-CPU monthly isolated worker, a
  512 MiB admin routing dispatcher, and the manual `wiki-econ-publish-ready` job, plus
  legacy recovery jobs and six on-demand large-wiki pipeline jobs. The
  controller resolves the scheduled wiki set. After successful ingestion, a
  medium or isolated worker publishes in its existing 6 GiB allocation.
  The manual publisher retains four CPUs and 6 GiB for operator recovery.
  The dashboard Parquet scan retains bounded 250,000-row batches. The
  controller represents every scheduled wiki declared by the lifecycle
  registry. Adding a wiki does not add a Toolforge Job definition. Monthly
  layouts remain isolated and are claimed by the fixed isolated worker.
  The full state machine and recovery boundary are documented in
  [per-wiki candidate preparation and publication](../../docs/candidate-publication.md).
  `wiki-econ-admin` serves `/admin*` and the built static site as a separate
  buildservice webservice. Authenticated actions are persisted under
  `output/_admin/operations`; `wiki-econ-admin-dispatcher` validates and routes
  them by priority and resource class every ten minutes. The fixed workers claim
  routed admin work before ordinary fleet work, so the dispatcher never retains
  6 GiB while downloading or computing. The lifecycle registry is likewise stored
  on NFS, so the admin can register a supported wiki as hidden qualification,
  manual, or scheduled without rebuilding the image.
  The public root is a lightweight portfolio homepage built entirely from
  Rust-generated all-wiki defaults. It makes no browser Parquet request and
  routes readers into concrete-wiki detail dashboards; `all` is deliberately
  absent from those dashboards' wiki pickers.
- `run-refresh-ingest.sh`, `run-refresh-pipeline-ingest.sh`,
  `run-refresh-compute.sh`, `run-refresh-site.sh`,
  and the six `run-refresh-{metrics,lifecycle,page-week,patrol,publish}.sh`
  wrappers — thin entry points that export `WIKI_ECON_REFRESH_STAGE` (and,
  for the six-stage path, enable the durable pipeline lease) before execing
  `run-refresh.sh` unmodified. Toolforge
  Jobs Framework CLI 0.3.9 has no per-job envvar support (`jobs run` takes no
  `--envvar`/`--envvars` flag; `toolforge envvars create` is tool-wide only),
  so `jobs.yaml` points each on-demand Job's `command:` at its wrapper
  instead of setting the stage through an `envvars:` field.
- `run-fleet-controller.sh`, `run-fleet-chain.sh`, `run-fleet-worker.sh`,
  `run-prepare-wiki.sh`,
  `run-admin-prepare.sh`, `run-admin-dispatcher.sh`,
  `run-with-lock.sh`, `run-publish-ready.sh`, and
  `publish-ready-transaction.sh` implement the production schedule. Long
  preparation holds a per-wiki NFS-safe heartbeat lock and never changes a
  live pointer. Publication alone holds the global lock while selecting ready
  candidates, merging, validating, building, and switching the site.
  Fleet and admin tasks use atomic NFS leases and heartbeats, bounded retries,
  quota-aware admission, and quarantine; see the
  [fleet scheduler](../../docs/fleet-scheduler.md). Admin history-source actions
  use a one-object transactional source window: download, validate, ingest,
  commit, then release the compressed input. Pinned admin preparation keeps
  the per-wiki lock for the full recovery; if its selected source generation is
  incomplete, it moves retained source inputs into a reusable candidate data
  root, validates the completed generation, and only then materializes it into
  the production data root.
- `run-refresh.sh` — wraps `scripts/refresh.sh` as an on-demand compatibility
  and recovery path; it is no longer the scheduled production path.
  Unlike Cloud VPS's `run-refresh.sh`, this does not keep a `releases/`
  history: retaining multiple full output generations consumes shared NFS
  unnecessarily. Parquet files are written to temporary siblings and
  renamed only after successful completion. The Observable site is built in
  a clean hidden sibling directory, then the stable `site-dist` symlink is
  atomically switched and the prior site release is removed. Raw `.bz2` dump
  cleanup happens inside the pipeline itself, not in this script. `wiki-econ
  run` processes up to `WIKI_ECON_SOURCE_WINDOW_SIZE` planned source IDs at a
  time (Toolforge accepts 1–4). The scheduled one-CPU refresh defaults to one;
  the publication-invisible enwiki qualification defaults to four on its
  existing 4-CPU / 6-GiB job. Each source task reserves its expected raw bytes
  and a bounded memory slice through download and ingest. A dynamic bounded
  queue refills a slot as soon as one source completes. The dump-server gate
  serializes source downloads by default; enwiki qualification may opt into at
  most two concurrent HTTP transactions, with retry and `Retry-After` handling,
  while its capacity receipt records the selected limit. Four simultaneous
  request streams previously triggered 429 responses. If live disk or memory
  headroom temporarily blocks admission, dispatch waits for active work to
  release its reservations and retries. Source IDs write independent Parquet
  parts and durable markers. Each source is downloaded to
  pipeline-owned staging, stream-ingested, validated, committed
  with an atomic strict marker, and immediately deleted. This bounds compressed
  raw storage to the selected window instead of retaining the whole wiki dump.
  Run-qualified partial files are adopted and resumed after interruption;
  completed source markers let a restart continue at the first unfinished
  source. The candidate generation is selected only after the exact plan,
  marker inventory, Parquet footers, and row totals all validate.
  After history ingest and core computation are durably receipted, patrol
  preflight pins the exact completed dated logging inventory covering the
  chosen snapshot. An incomplete upstream logging dump exits with code 75.
  Fleet workers translate that into an atomic deferred task without consuming
  a retry; admin operations display it as `waiting_upstream` and automatically
  schedule a later readiness check. The next attempt reuses the completed core
  work and resumes at patrol. Wikimedia can occasionally regenerate a logging
  dump after it first reports `done`; before a patrol generation commits, the
  pipeline refreshes that authoritative inventory and retries one changed
  size/checksum identity once. Downloaded bytes still fail closed against the
  refreshed SHA-1, while retained history metrics avoid repeating expensive
  computation. Compatibility-cohort repairs also checkpoint successful members
  by deployed binary and snapshot. A later retry revalidates those candidates
  through the normal planner instead of forcing their complete rebuild again.
  When retention has purged the selected snapshot's source inputs, the
  audited compatibility cohort uses `migrate-retained-candidate` to create a
  new immutable ready generation from the prior receipted candidate. It never
  re-ingests into the selected snapshot; migration lineage preserves retention
  authorization, and publication preflight rejects obsolete metric schemas
  before merge work begins.
  The [Rust resource governor](../../docs/resource-governor.md) independently
  caps concurrency and admits each source against cgroup memory, filesystem
  reserve, scratch, and file-descriptor signals. Thus a window of four is an
  upper bound, not a promise that four sources start when resources are tight.
  A new monthly snapshot is written beside the active generation and selected
  atomically. Candidate lifecycle receipts advance through `building`,
  `validated`, `ready`, `published`, `superseded`, and `retired`; the previous
  published candidate is retained as rollback material, while inactive input
  snapshots are removed only after the replacement site passes validation.
  This intentionally creates a bounded current-plus-candidate-plus-rollback
  storage peak during rollover. Malformed objects inside pipeline-owned
  staging namespaces are quarantined rather than deleted.
  `wiki-econ fetch` also
  preflights available disk space against the summed remote dump size
  before downloading anything, so insufficient shared headroom (e.g. for
  frwiki's ~31GB rollover estimate) fails fast instead of after partially
  downloading a large dump.
  Capacity benchmarks retain their compact JSON qualification report but
  remove isolated output and scratch data on exit. Refresh startup reaps only
  expired `capacity-*` staging directories, covering hard-killed benchmark
  pods that cannot run their exit trap.
  The executable performance, backup, rebuild, rollback, pointer, marker,
  compute, and site recovery procedures are in the
  [operations runbook](../../docs/operations-recovery.md). SLO and capacity
  thresholds come from versioned JSON policy rather than duplicated shell
  constants.
  Every refresh also carries a unique run ID through merge, semantic
  validation, and the two pre-publication receipt checks. The run ID is stored
  in `.refresh-status.json`, `.refresh-history.jsonl`, and
  `publication-gate.json`; see the [publication gate
  runbook](../../docs/publication-gate.md).
  Scheduled candidate jobs resolve the latest completed dump as a discovery
  step, compare it with current and ready-candidate fingerprints, and record
  `noOp: true` without downloading or computing when nothing changed. Partial
  fingerprint hits run only invalidated stages. The maximum
  fallback is controlled by `WIKI_ECON_MAX_SNAPSHOT_LAG_MONTHS` (default `2`);
  exceeding it fails closed. Receipt layout and invalidation rules are
  documented in [stage fingerprints](../../docs/stage-fingerprints.md).
  Completed source inventories are retained beside each snapshot plan, so a
  same-snapshot enwiki trigger probes only a possibly incomplete newest source
  and reuses the prior completed inventory instead of issuing hundreds of
  historical HEAD requests. The publisher consumes atomic per-wiki ready
  indexes and a receipt-backed publication digest; unchanged publication
  preparation returns before merge and site build.
  A separate `wiki-econ-artifact-scrub` job runs monthly under the publication
  lock and independently rereads every published Parquet, recomputes its
  semantic summary, and rehashes it against the canonical receipt. Reports and
  durable success/failure status are retained under `output/_scrubs/`; a failed
  or malformed status raises a public freshness alert and blocks later
  publication until a successful scrub. This job does not deploy or republish
  data.
  Candidate preparation also counts edits by direction for the growth rings
  on `/experiments` (stage `article_themes`). It reuses the edits already
  ingested, and reads only the subject of each article from the weekly search
  dump mounted under `/public/dumps`, plus the subject topics in
  `data/article-topics/2024-07/`. The report, `article_themes.json`, sits next to
  the edition's other results and is published or rolled back with them. It is
  written only when every month equals the article edits in `gdp.parquet`, for
  people and for bots. Wikipedia and Wikiquote are divided by topic, Wiktionary
  by the language names in `config/wiktionary-languages.json`, and Wikisource by
  the namespaces in `config/wikisource-sections.json`; Wikibooks has no trees.
  An edit to a redirect counts for the page it leads to. Edits to pages that no
  longer exist are reported apart, as `gone`. Wikiquote pages without a Wikidata
  item get the one of the Wikipedia article with the same title. The scheduled
  job `wiki-econ-match-quote-pages` looks these up on the 1st of each month and
  writes `matched-quote-pages.tsv` next to the subject topics.
  If the count fails, the edition is still published and
  keeps its previous themes; the admin page then shows a warning. Themes are
  defined in `config/article-themes.json`; after changing them, use "Rebuild
  everything" on each language.
  The same preparation counts new accounts per month (stage
  `account_creations`). It reads the history already ingested and the mounted
  logging dump. The report, `account_creations.json`, sits next to the
  edition's other results. A failed count is repeated once; after that the
  edition keeps its previous report and the admin page shows a warning.
  The job `wiki-econ-people` counts what each account did in every edition, and
  from that makes the tables about people (`_people`) and roles (`_roles`). It
  looks every night from the 3rd to the 20th until the dumps of the month are
  complete. The counts per account stay in `data/people`, for the tool only,
  and are deleted once newer tables exist.
  The daily `wiki-econ-log-trim` job shortens every `wiki-econ-*.out` and
  `wiki-econ-*.err` log above 10 MiB to its newest 2 MiB. Logs written to in the
  last three minutes wait until the next day. It also deletes job and run logs
  older than 60 days and temporary files abandoned for 7 days, and keeps the
  last 30 versions of the language list in `backups/wiki-lifecycle/`.
  Scheduled production refresh still defaults `RAYON_NUM_THREADS` and
  `POLARS_MAX_THREADS` to `1`, matching its one-CPU request. The isolated
  four-CPU pipeline wrappers set both pools and the governor thread ceiling to
  four. The enwiki page-week stage routes stable page-ID buckets in bounded
  parallel waves, then merges them in bucket order through one output writer;
  memory, scratch, and open-file reservations can reduce each wave below four.
  Sequential raw/hash I/O uses Linux cache-discard hints after completed reads
  so source files do not accumulate in the 6-GiB cgroup as page cache.
  `WIKI_ECON_WEEKLY_WORKERS` stays at `1` for the scheduled refresh and is set
  to the stage's four-CPU ceiling for the page-week pipeline job. T436614-1 raised the
  per-job ceiling from 3 to 4 CPUs, so the separate publication-invisible CPU
  matrix in `cpu-qualification-jobs.yaml` can now measure all 1/2/4-CPU
  profiles for nlwiki, ptwiki, and frwiki before any production default
  changes; see [benchmarking](../../docs/benchmarking.md#cpu-and-bounded-worker-qualification).
- `run-record.cjs` — the single atomic writer for live refresh status and the
  bounded terminal history. It folds Rust/site stage events together with
  cgroup, disk, deployment provenance, and publication-gate data.
- `qualification-receipt.cjs` — the per-stage evidence writer used by the six
  isolated qualification jobs. Each stage writes an immutable
  `output/_qualification/<pipeline-id>/<stage>.<run-id>.json` after its final resource
  sample and before the pipeline lease can be completed. The receipt joins the
  authenticated Rust stage/artifact identities (rows, bytes, SHA-256 and
  fingerprints) with wall/CPU time, cgroup memory peak, persistent and
  scratch storage high-water marks, configured/observed bucket-size
  distributions, and bounded warning, retry, recovery, and event evidence.
  A temporary `.start.json` is retained only while the stage is running; a
  missing or unfinalizable receipt makes a successful stage fail closed.
- Each refresh writes `output/logs/refresh/<run-id>.log`, disables ANSI and
  Observable telemetry, and ends with structured per-stage/run JSON summaries.
  Logs and terminal history retain 104 weekly entries by default.
- `/health/freshness.json` exposes a credential-free health assessment. A
  read-only GitHub schedule checks it every six hours; deployments and full
  refreshes remain manual SSH/Toolforge operations and are never retried by
  that workflow.

### Candidate and publication locks

Scheduled preparation uses one lock per wiki under
`output/_prepare-locks/<wiki>.lock`; publication alone uses
`output/.publication.lock`. Both are atomic directory locks with owner JSON,
heartbeats, stable owner tokens, double-checked stale recovery, and exit status
75 for contention. This allows long wiki builds to overlap without allowing
two writers for the same wiki or two public release switches.

See [the candidate publication runbook](../../docs/candidate-publication.md)
for transaction state, rollback, and inspection commands.

### Refresh admission locks

Every scheduled or manual Toolforge refresh must enter through
`deploy/toolforge/run-refresh.sh`. Scheduled and monolithic refreshes hold the
atomic NFS directory lock `$WIKI_ECON_OUTPUT_DIR/.refresh-lock`. Pipeline
stages hold `.refresh-lock-<stage>` locks. A short `.refresh-admission-lock`
serializes refresh-mode admission: a full refresh refuses to start while any
pipeline stage owns a lock, and pipeline stages refuse to start while a full
refresh owns its lock. Each pipeline stage also holds a live `pipeline` lease
in `_capacity-admission`, shared with fleet workers. Independent pipeline
stages can overlap within both the static capacity limit and live remaining
capacity; the coordinator rejects duplicates and keeps publish as a join
barrier. Monolithic/compatibility refreshes take an `isolated` lease, site-only
jobs take a `small` lease, and enwiki qualification takes the `qualification`
four-CPU lease.

A rejected run exits with status `75` and does not replace
`.refresh-status.json`, so monitoring continues to report the last run that
owned the publication path.

Each long-lived lock's `owner.json` records the run ID, UTC start time, PID,
Toolforge job identity, pod/process identity, selected snapshot, owner token,
and heartbeat. A staged ingest resolves the snapshot once; later stages read
that immutable snapshot and wiki set from `.pipeline-state.json`.

The heartbeat is updated every 60 seconds. A lock from another pod is eligible
for recovery only after six hours without a heartbeat, is observed stale a
second time, and retains the same owner token across both observations. A lock
owned in the current process scope also uses `kill(pid, 0)` to detect an exited
owner immediately. Missing or malformed metadata fails closed until the lock
directory itself exceeds the stale threshold. Inspect a live owner with:

```sh
become wiki-economics jq . /data/project/wiki-economics/output/.refresh-lock/owner.json
```

The safety windows can be tuned with
`WIKI_ECON_REFRESH_LOCK_HEARTBEAT_SECS`,
`WIKI_ECON_REFRESH_LOCK_STALE_SECS`, and
`WIKI_ECON_REFRESH_LOCK_RECHECK_SECS`. `WIKI_ECON_REFRESH_LOCK_DIR` is useful
only for isolated tests; leave it unset in production so the admission protocol
can distinguish pipeline stages from full refreshes.
`WIKI_ECON_JOB_IDENTITY` may provide a human-readable job label, while
`WIKI_ECON_PROCESS_IDENTITY` should remain unique to a pod or host if set.

Pipeline stage records live under `$WIKI_ECON_OUTPUT_DIR/.pipeline-status/`,
with per-stage histories under `.pipeline-history/`. The publish join mirrors
its record to the normal `.refresh-status.json` and updates successful
publication markers.

The same heartbeat publishes a schema-versioned live run record immediately
after lock acquisition, including current stage, resource/provenance data, and
the selected snapshot. Terminal records add validated data summaries, failure
context, and the published site generation; 104 compact weekly entries are
retained by default. See the [refresh run record](../../docs/run-record.md) for
the field contract and operator checks.

### Low-memory pipeline with parallel compute stages

For a large wiki such as enwiki, start ingest first. After it succeeds, the
metrics, lifecycle, page-week, and patrol stages can run independently. The
pipeline state coordinator derives the concurrent stage limit from
`config/toolforge-capacity.json`; with the current 16-CPU / 24-GiB namespace,
6-GiB job ceiling, and reserved service/admin/publisher resources, it admits two
compute stages at once. Each stage also takes a four-CPU/six-GiB lease in the
shared capacity ledger used by fleet workers, so active fleet jobs can reduce
that live limit below two. If admission returns status 75, no stage receipt is
created; retry after a worker lease is released. Run the remaining stages after
a slot becomes available. Publish is a join barrier and is rejected until all
four compute-stage receipts have succeeded:

1. `wiki-econ-pipeline-ingest` — fetch, ingest, and source cleanup.
2. Any two of `wiki-econ-pipeline-metrics`, `wiki-econ-pipeline-lifecycle`,
   `wiki-econ-pipeline-page-week`, and `wiki-econ-pipeline-patrol`.
3. The remaining compute stages after a worker slot frees.
4. `wiki-econ-pipeline-publish` — merge, publication validation, site build,
   and snapshot finalization.

Qualification wikis are hidden from the scheduled resolver. Before starting
stage 1, select one explicitly (the registry is checked and unregistered names
are rejected), for example the currently registered `dewiki` qualification
entry (use `enwiki` after it is added to the lifecycle registry):

```sh
become wiki-economics toolforge envvars create WIKI_ECON_PIPELINE_WIKIS dewiki
become wiki-economics toolforge jobs load --job wiki-econ-pipeline-ingest \
  /workspace/deploy/toolforge/jobs.yaml
```

Unset that tool-wide variable after the ingest job if the normal scheduled
fleet should remain unchanged. Later stages read the wiki set from
`.pipeline-state.json`; they do not re-resolve it.

The Jobs Framework has no dependency primitive, so `pipeline-state.cjs` is the
NFS-backed dependency gate. Ingest records the selected snapshot and wiki set;
each later job reads that exact state and refuses a different snapshot, wiki
set, unmet prerequisite, duplicate stage, or capacity overrun. A failed stage
can be retried after the same stage's receipt is inspected and all active
compute jobs have stopped. Each active stage refreshes its state heartbeat alongside the refresh-lock
heartbeat. Only a lease with no heartbeat for
`WIKI_ECON_PIPELINE_STALE_SECS` (six hours by default) is marked failed before
retry, which makes pod eviction recoverable without treating a long healthy job
as stale.

Inspect the coordinator from the tool account with:

```sh
become wiki-economics node /workspace/deploy/toolforge/pipeline-state.cjs \
  show --state /data/project/wiki-economics/output/.pipeline-state.json
```

The former `wiki-econ-refresh`, `wiki-econ-ingest`, `wiki-econ-compute`, and
`wiki-econ-site` entries remain compatibility/recovery jobs. The site-only job
still skips remote snapshot discovery and builds only from the authenticated
publication. `build-site.sh` re-verifies the publication gate before its
atomic site switch. A hidden qualification wiki can run stages 1–5 for
evidence, but publication remains blocked until its lifecycle entry is
promoted to `published`.

The scheduled-job loader deliberately removes these definitions after use.
Start the site stage as an isolated one-off against the current image:

```sh
become wiki-economics toolforge jobs run \
  --command /workspace/deploy/toolforge/run-refresh-site.sh \
  --image tool-wiki-economics/tool-wiki-economics:latest \
  --filelog --mem 2Gi --cpu 1 --mount all \
  wiki-econ-site
```

A short admission lock prevents pipeline stages from racing scheduled refreshes.
Independent compute stages may overlap within the capacity limit, while the
coordinator rejects duplicate work and holds publication until all receipts are
complete. Ingest owns stale-artifact and release cleanup before fan-out. Each
stage writes a separate record below `.pipeline-status/`; `.pipeline-state.json`
ties its receipts to one ingest→publish generation. Publish mirrors its final
record to `.refresh-status.json` for existing monitoring.

## Runbook

### Operator prerequisites

Production deployment is intentionally operator-driven over SSH. GitHub
Actions builds and retains the Linux release artifact, but has no Toolforge
credentials and does not deploy or restart services. The operator needs:

- an SSH identity registered with Wikimedia and membership in the
  `wiki-economics` tool, so `become wiki-economics` succeeds;
- GitHub CLI access to download the release artifact produced for the exact
  `main` commit being deployed.

The following tool-wide variables must exist before loading or running the
refresh Job (repeat `toolforge envvars create` to update an existing value):

```sh
become wiki-economics toolforge envvars create WIKI_ECON_BIN /data/project/wiki-economics/app/current/wiki-econ
become wiki-economics toolforge envvars create WIKI_ECON_DATA_DIR /data/project/wiki-economics/data
become wiki-economics toolforge envvars create WIKI_ECON_OUTPUT_DIR /data/project/wiki-economics/output
become wiki-economics toolforge envvars create WIKI_ECON_SITE_DIST_DIR /data/project/wiki-economics/site-dist
become wiki-economics toolforge envvars create WIKI_ECON_SITE_DIR /data/project/wiki-economics/site-sources/current/site
become wiki-economics toolforge envvars create WIKI_ECON_SITE_SOURCE_REQUIRED 1
become wiki-economics toolforge envvars create WIKI_ECON_REFRESH_SCHEDULE '0 3 * * 0'
```

`WIKI_ECON_REFRESH_WIKIS` is an optional operational override and must agree
with `config/wiki-lifecycle.json`. If it is absent, the scheduled entries in
that registry are used. The legacy `WIKI_ECON_ENABLED_WIKIS` name remains a
backward-compatible alias. Paused imported wikis remain published and are not
cleanup candidates; see [wiki lifecycle management](../../docs/wiki-lifecycle.md).

### Submit admin requests over SSH

`scripts/admin-request.sh` sends a request to the admin queue without a browser.
It runs `admin-request.cjs` in the webservice container, which calls the admin
page's own handler in its own process: the checks, queue and audit record are
the same, no port is opened, and the web login is unchanged. The audit names the
operator as `ssh-<user>`. Run it without arguments for the list of commands.

### Monitor admin operations

Admin operation records are nested under `output/_admin/operations/queued`,
`running`, `dispatched/<resource-class>`, and `history`; a listing of only the
operations directory itself will miss them. From the Toolforge bastion, list
recent records and the worker schedule with:

```sh
ops=/data/project/wiki-economics/output/_admin/operations
find "$ops" -mindepth 1 -maxdepth 3 -type f -name '*.json' \
  -printf '%TY-%Tm-%TdT%TH:%TM %p\n' | sort -r | head -20
toolforge jobs list
```

Inspect the matching request in its current state directory and follow its
`logPath` (normally under `operations/logs/`) for per-operation progress. For
the command below, set `request_id` to that request filename without `.json`.
Worker `.out` and `.err` file logs can contain older runs; check their
modification times and match the request or run ID before treating an old tail
error as a current failure:

```sh
stat -c '%y %s %n' "$ops/logs/$request_id.log" \
  /data/project/wiki-economics/wiki-econ-fleet-medium.out \
  /data/project/wiki-economics/wiki-econ-fleet-medium.err
tail -n 40 "$ops/logs/$request_id.log"
```

Published redownloadable wikis use per-project retention from
`config/wiki-lifecycle.json`. Audit before applying it manually:

```bash
wiki_econ_run_cli retention-audit --lifecycle "$WIKI_ECON_WIKI_LIFECYCLE_FILE" nlwiki
wiki_econ_run_cli retention-apply --lifecycle "$WIKI_ECON_WIKI_LIFECYCLE_FILE" nlwiki
```

The scheduled publisher runs the same apply step only after a committed
publication or verified no-op. Never delete generation directories manually;
imported or otherwise irreplaceable projects must use retained inputs.

### ptwiki production qualification

ptwiki joined the weekly schedule after the 2026-08-23 qualification against
snapshot `2026-07` completed under the normal 6 GiB / one-CPU Toolforge job:

- the complete refresh, publication gate, Observable build, and snapshot
  finalization succeeded in 75m30s with no OOM or OOM-kill event;
- `page_weekly_edits` produced 40,092,138 rows and conserved 72,037,971 edits
  from 2001-06-04 through 2026-07-27; its largest stable bucket was 169,249
  rows;
- patrol parsing produced 11,356,093 patrol events and 10,347 rights events;
  the computed patrol metric contained 11,519 rows through 2026-08;
- the cache-controlled release separately hashed the 6.35 GB snapshot and
  parsed the 781 MB multi-member patrol gzip inside a 1 GiB qualification pod,
  then ingested the largest 5,299,634-row yearly source inside another 1 GiB
  pod. Both jobs exited successfully with zero memory-pressure events.

The lifecycle registry is the production selector. Do not retain a duplicate
`WIKI_ECON_REFRESH_WIKIS` or legacy `WIKI_ECON_ENABLED_WIKIS` value unless an
operator is intentionally running a one-off subset.

### frwiki production qualification

frwiki joined the Toolforge lifecycle after the 2026-08-24 qualification
against snapshot `2026-07`. Two fresh 256-bucket containers produced the same
119,855,668-row output and identical SHA-256 with 36.1–38.2% memory headroom.
The 512-bucket alternative retained only 15.4% headroom and the 1024-bucket
alternative reached the 6 GiB cgroup limit, so `run-refresh.sh` fails closed
unless `WIKI_ECON_WEEKLY_BUCKET_COUNT=256`.

The first complete Toolforge refresh passed the publication gate and public
freshness checks on 2026-08-24. The scheduled current generation is now
`2026-07`; the checksummed imported `2026-03` backup remains a disaster-recovery
fallback rather than the live rollback boundary. Detailed measurements and the
resource rationale are preserved in the
[frwiki capacity report](../../docs/frwiki-capacity-report-2026-08-24.md).

### Publication-invisible wiki qualification

For a wiki registered as `publication=hidden`, `refresh=qualification`, or an
already-published imported wiki that remains `refresh=paused`, run a complete
isolated preparation with a one-off 6 GiB/1-vCPU job:

```sh
toolforge jobs run --image tool-wiki-economics/tool-wiki-economics:latest \
  --command 'deploy/toolforge/run-qualify-wiki.sh itwiki' \
  --filelog --mount all --mem 6Gi --cpu 1 wiki-econ-qualify-itwiki
```

For the frozen enwiki qualification, request its full current pod ceiling with
`--mem 6Gi --cpu 4`. The wrapper reads the cgroup CPU quota and defaults
Rayon, Polars, source, and page-week workers to that allocation; it rejects
pool settings above the job's quota. The resource governor can still reduce
concurrent waves when memory, disk, scratch, or file-descriptor headroom is low.

The wrapper writes only below
`/data/project/wiki-economics/capacity/qualifications`; it does not change a
production snapshot pointer, ready-candidate set, merged artifact, or site
symlink. Inspect `qualification.json` and the isolated run status before
starting capacity variants or considering lifecycle promotion.

The authenticated admin reads completed receipts from
`/data/project/wiki-economics/capacity/qualifications` through
`WIKI_ECON_QUALIFICATION_ROOT`. Select the exact wiki, snapshot, and run ID in
the admin page; the queued promotion validates that isolated receipt and
copies its receipted artifacts into production `output/_candidates` while
preserving the qualification run. `rebuild-image.sh` configures this root on
the webservice after an image update.

To measure the changed-one-wiki `publication_prepare` SLO independently from
a full migration or no-op, use an on-demand 6 GiB/1-vCPU job:

```sh
toolforge jobs run --image tool-wiki-economics/tool-wiki-economics:latest \
  --command 'deploy/toolforge/run-publication-qualification.sh elwiki' \
  --filelog --mount all --mem 6Gi --cpu 1 wiki-econ-qualify-publication-elwiki
```

This qualification uses a hard-linked, run-scoped copy and an authentic
retained rollback/current candidate pair. It never switches the public data or
site. The report is retained below
`capacity/publication-qualifications/reports`; the large workspace is removed
even when the qualification fails.

If the retained baseline predates a schema migration in exactly one metric,
name that metric explicitly as the third argument, for example
`run-publication-qualification.sh itwiki prepare-itwiki-20260825T202727Z-7
gdp_activity_tiers.parquet`. The isolated baseline then uses the current
schema-compatible artifact for that family, records the overlay in its report,
and still measures the genuinely changed remaining families. Never use an
overlay to bypass a semantic or gate failure.

### First cutover

1. Wait for the main-branch quality, coverage, security, and Toolforge release
   artifact jobs to pass. Deploy that exact commit using the normal-release
   commands below. The immutable binary is installed on NFS and
   `WIKI_ECON_BIN` remains
   `/data/project/wiki-economics/app/current/wiki-econ`.
2. Confirm the release and environment from the Toolforge bastion:

   ```sh
   become wiki-economics ls -l /data/project/wiki-economics/app/current
   become wiki-economics toolforge envvars show WIKI_ECON_BIN
   become wiki-economics /data/project/wiki-economics/app/current/wiki-econ --help
   become wiki-economics toolforge webservice status
   ```

3. Run `wiki-econ-refresh` manually, confirm the expected Parquet/site
   outputs, then run it a second time to verify marker-based idempotency.

### Normal releases

After CI passes, download and deploy the Linux artifact for the exact main
commit from an operator workstation:

```sh
release_sha=$(git rev-parse origin/main)
release_dir=$(mktemp -d)
deploy/toolforge/download-release.sh "$release_sha" "$release_dir"
TOOLFORGE_SSH_TARGET=login.toolforge.org \
  deploy/toolforge/deploy-binary.sh \
    "$release_dir/wiki-econ-release-$release_sha.tar.gz" \
    "$release_sha" \
    "$release_dir/wiki-econ-release-$release_sha.tar.gz.sha256"
```

The downloader requires a successful completed CI run whose `headSha` is the
requested commit. It discovers the archive through its strict `.sha256`
manifest and normalizes it into `release_dir`, so deployment does not depend
on the directory prefixes GitHub chooses while extracting a multi-root
artifact. Duplicate manifests, a missing declared archive, or a hash mismatch
fail before deployment begins. Pass a known workflow run ID as the optional
third argument when reproducing a specific run.

If online Sigstore root or attestation discovery is unavailable, download the
GitHub attestation bundle while the operator has network access and pass it as
the optional fourth argument. Verification remains fail-closed and covers the
same artifact digest and repository identity:

```sh
release_archive="$release_dir/wiki-econ-release-$release_sha.tar.gz"
(
  cd "$release_dir"
  gh attestation download "$release_archive" --repo schiste/wiki-economics
)
attestation_bundle=$(find "$release_dir" -maxdepth 1 -name 'sha256-*.jsonl' -print -quit)
TOOLFORGE_SSH_TARGET=login.toolforge.org \
  deploy/toolforge/deploy-binary.sh \
    "$release_archive" \
    "$release_sha" \
    "$release_archive.sha256" \
    "$attestation_bundle"
```

When Node dependencies or pins, the runtime server, vendored cache, Procfile,
RustConfig, or image/deployment plumbing changed, rebuild the lightweight image
from the exact release commit (Cargo remains skipped). Ordinary `site/src`,
site configuration, footer, and data-build generator changes use the separate
site-source release below.
Toolforge Build Service resolves named Git refs rather than detached commit
IDs, so publish a deterministic lightweight deployment tag. The helper
resolves that tag to the release SHA both before and after the build, then
verifies the completed build's source URL, ref, and immutable image digest
before restarting anything:

```sh
printf 'Aethyme session ID: '
read -r session_id
image_ref="toolforge-image-$release_sha"
aethyme broker advanced git --session "$session_id" \
  --repo schiste/wiki-economics \
  --scope refs/heads/main \
  --effect write \
  --reason "Fetch merged Toolforge image source into this session worktree" \
  -- git fetch origin main
git cat-file -e "$release_sha^{commit}"
aethyme broker advanced git --session "$session_id" \
  --repo schiste/wiki-economics \
  --scope "refs/tags/$image_ref" \
  --effect write \
  --reason "Create the immutable Toolforge image source tag for $release_sha" \
  -- git tag "$image_ref" "$release_sha"
aethyme broker advanced git --session "$session_id" \
  --repo schiste/wiki-economics \
  --scope "refs/tags/$image_ref" \
  --effect write \
  --reason "Publish the immutable Toolforge image source tag for $release_sha" \
  -- git push origin "refs/tags/$image_ref"
ssh login.toolforge.org \
  "become wiki-economics bash -s -- 'https://github.com/schiste/wiki-economics.git' '$image_ref' '$release_sha'" \
  < deploy/toolforge/rebuild-image.sh
```

Fetching `main` is necessary in a fresh broker worktree: CI may verify a merge
commit that is not yet present in the session's object database. If the broker
reports an unknown push outcome, inspect the exact remote tag and reconcile
the operation before retrying; do not blindly repeat the push.

Run `deploy/toolforge/load-scheduled-jobs.sh deploy/toolforge/jobs.yaml` when
the job definitions change. Do not bulk-load the YAML directly: Toolforge CLI
0.3.9 starts every unscheduled definition as a one-off. The allowlisted loader
keeps the legacy refresh/stage definitions absent until an operator deliberately
loads one with `toolforge jobs load --job <name> ...`. The YAML uses the field
names emitted by `jobs dump`; inspect a fresh dump when upgrading the CLI. The
release artifact and checksum are
retained in GitHub for 30 days. NFS storage is bounded to three
attestation- and envelope-verified, smoke-tested releases by default: the live target and two
rollback candidates. Cleanup fails closed if the live symlink is malformed or
incomplete and ignores every directory that is not an exact 40-character
commit SHA.

### Frontend-only releases

When CI classifies a commit as site-source-only, do not deploy a Rust release
and do not rebuild the image. Download and install the exact attested site
source, then run the existing on-demand site publisher:

```sh
site_sha=$(git rev-parse origin/main)
site_release_dir=$(mktemp -d)
deploy/toolforge/download-site-source.sh "$site_sha" "$site_release_dir"
TOOLFORGE_SSH_TARGET=login.toolforge.org \
  deploy/toolforge/deploy-site-source.sh \
    "$site_release_dir/wiki-econ-site-source-$site_sha.tar.gz" \
    "$site_sha" \
    "$site_release_dir/wiki-econ-site-source-$site_sha.tar.gz.sha256"
ssh login.toolforge.org \
  'become wiki-economics toolforge jobs run --command /workspace/deploy/toolforge/run-refresh-site.sh --image tool-wiki-economics/tool-wiki-economics:latest --filelog --mem 2Gi --cpu 1 --mount all wiki-econ-site'
```

The publisher verifies the independently installed site-source receipt, uses
the image's pinned Node dependencies and vendored Observable cache, rebuilds
into a staging directory, validates it, and switches the site atomically. A
package-lock, Node pin, runtime server, vendored dependency, `Procfile`, or
`RustConfig` change still requires an image rebuild. A Rust/Cargo input change
still requires the attested binary release. These invalidation boundaries are
reported by the CI `Detect changed areas` job.

Admin-only page changes do not rebuild public dashboards or dashboard
defaults. After installing the attested site-source release, build the
isolated admin bundle:

```sh
ssh login.toolforge.org \
  'become wiki-economics toolforge jobs run --command /workspace/deploy/toolforge/run-admin-site.sh --image tool-wiki-economics/tool-wiki-economics:latest --filelog --mem 512Mi --cpu 1 --mount all wiki-econ-admin-site'
```

The bundle is published atomically under `/admin-assets/`, records its own
receipt, and consumes only the published manifest. It never runs dashboard
materialization and cannot switch the public site generation. Restart the
authenticated webservice only when its Node runtime modules or admin-dist
configuration changed; updates to `site/src/admin.md`, `admin.css` and
`components/admin-*.js` need only the
isolated builder.

### Rollback

List retained SHAs, switch to one, and restart the webservice:

```sh
ssh login.toolforge.org 'become wiki-economics find /data/project/wiki-economics/app/releases -mindepth 1 -maxdepth 1 -type d -printf "%f\n"'
ssh login.toolforge.org 'become wiki-economics bash /workspace/deploy/toolforge/rollback-binary.sh <40-character-sha>'
ssh login.toolforge.org 'become wiki-economics toolforge webservice restart'
```

If `/workspace` does not contain the desired script version, stream the local
copy instead:

```sh
ssh login.toolforge.org 'become wiki-economics bash -s -- <40-character-sha>' \
  < deploy/toolforge/rollback-binary.sh
ssh login.toolforge.org 'become wiki-economics toolforge webservice restart'
```

For disaster recovery when the GitHub release artifact is unavailable, start
a manual Toolforge build with:

```sh
toolforge build start --envvar WIKI_ECON_BUILD_RUST=1 \
  --ref main https://github.com/schiste/wiki-economics.git
```

That restores the old cold-build behavior and is expected to take
substantially longer.

## Object storage was considered and rejected for now

Cloud VPS/Toolforge also offers an S3/Swift-compatible object storage
service (Ceph rados gateway,
https://wikitech.wikimedia.org/wiki/Help:Object_storage_user_guide) that
could in principle hold raw dumps or parquet outputs off NFS. It isn't used
here:

- As of this writing, "there's no specific way for Toolforge users to use
  the object storage service" — it's provisioned at the Cloud VPS *project*
  level via Keystone/OpenStack credentials (`openstack ec2 credential
  create` + an `object_storage` role), not per-Toolforge-tool. Using it
  would mean requesting a separate Cloud VPS project just to hold
  credentials, on top of the Toolforge tool account.
- Its own default quota is 4096 objects / 8GB total — smaller than nlwiki's
  own transient peak (≈8.71GB) and far smaller than frwiki's (≈31GB), so it
  wouldn't remove the need for a quota-increase request anyway.
- It isn't backed up and uses a less redundant erasure-coding scheme than
  Cinder/VM storage — acceptable here in principle since raw dumps and
  parquet outputs are both regenerable, but it doesn't reduce the
  Phabricator quota-request step, just moves it.

Revisit this if Wikimedia ships a dedicated Toolforge-native integration
for it — check the object storage user guide linked above for updates before
assuming shared NFS is still the only practical persistent-storage option.

## Open risks worth re-checking before relying on this

- **Runner/runtime ABI**: the GitHub job intentionally uses Ubuntu 24.04
  x86-64, matching the current Toolforge runtime and OpenSSL 3. Re-check the
  binary with `file`, `ldd`, and `--help` after either platform changes its
  base image; the workflow performs the same checks before every deploy.
- **Non-root UID**: buildpack-built images don't pin a specific UID/GID —
  Toolforge assigns this at the Kubernetes level. If file permissions on
  mounted NFS paths misbehave, this is the first place to look.
- **Toolforge Jobs YAML schema**: `jobs.yaml` round-trips the schema emitted
  by Toolforge CLI 0.3.9 (`mem`, not `memory`). Re-check `toolforge jobs dump`
  after CLI upgrades before loading it in production.
- **Admin-UI-triggered jobs**: `site/admin-server.cjs` can itself spawn
  `cargo run` / the compiled binary for on-demand fetch/ingest/compute runs
  from the admin UI. On Toolforge that spawns inside the `wiki-econ-admin`
  job's own container, competing for that job's (smaller) memory/CPU
  allocation rather than the refresh job's — confirm this is acceptable, or
  route admin-triggered runs through a separate one-off Toolforge Job.
