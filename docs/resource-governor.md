# Rust resource governor

Production Toolforge runs are permanently bounded by the current
[Toolforge resource envelope](toolforge-resource-envelope.md): 6 GiB per job,
4 vCPU per job, 24 GiB namespace memory, and 16 vCPU namespace CPU. The
non-production fallback below must never be used to justify a larger enwiki
production request.

The `wiki-econ run` orchestrator admits work from an explicit resource budget.
It does not rely on the number of visible host CPUs, which is not a reliable
description of a Toolforge job's CPU or memory quota.

## Admission model

At snapshot start, Rust resolves the compressed size of every pending source.
The run fails before downloading data unless free persistent storage can hold:

1. the configured safety reserve;
2. the bounded scratch reserve;
3. the rollback-generation reserve;
4. a conservative candidate-generation estimate equal to all pending
   compressed sources; and
5. the largest concurrently active source window.

The current published generation is already charged to filesystem usage, so it
is not counted again as free space. The explicit rollback reserve keeps room for
one superseded publication while a candidate is built. The scratch reserve is
an admission floor, while `WIKI_ECON_SCRATCH_LIMIT_BYTES` remains the hard
runtime ceiling.

Each source then executes as an independent transaction: admit, download,
validate, ingest immutable fragments, commit its strict marker, and release its
reservation. Admission is serialized. The storage check includes reservations
held by other workers, preventing concurrent workers from all claiming the same
free bytes. A bounded dynamic queue refills a worker slot as soon as a source
finishes instead of waiting for the slowest source in a fixed batch. If a
runtime gate temporarily closes, dispatch pauses while admitted transactions
finish, then retries; if one source still cannot be admitted with no work
in flight, the run fails closed.

Weekly page aggregation validates every logical month before collecting it.
The production `256 x 1` layout writes stable primary-bucket row groups through
one staging writer and reads one primary bucket at a time. Larger workloads can
use two levels: monthly staging is compacted into 64 or 128 primary files in
writer-bounded batches, then one primary is streamed by Parquet row group into
16 or 32 secondary files. One or two independently admitted reconciliation
units may be loaded, sorted, and grouped at a time. Each worker writes an
immutable result artifact; the main thread appends those artifacts in explicit
logical-bucket order and immediately reclaims completed scratch. Primary
scratch is deleted after its validated secondary fragments are durable. The
run directory is reclaimed as one state transition.

Both levels use non-overlapping bits from the same stable page hash. Traversal
is primary-major then secondary-major, so repeated runs of one configuration
produce deterministic bytes. Row and edit totals are checked after monthly
reduction, primary routing, secondary routing, and final reconciliation.

## Configuration

All byte values are integer bytes.

| Environment variable | Meaning | Rust default |
| --- | --- | ---: |
| `WIKI_ECON_MEMORY_CEILING_BYTES` | Absolute process/cgroup memory budget | detected cgroup limit; Toolforge production is fixed at 6 GiB |
| `WIKI_ECON_MEMORY_RESERVE_BYTES` | Memory that admission must keep unused | 25% of ceiling |
| `WIKI_ECON_PERSISTENT_STORAGE_RESERVE_BYTES` | Free persistent bytes retained after admitted work | 0 |
| `WIKI_ECON_BOUNDED_SCRATCH_RESERVE_BYTES` | Free bytes reserved for the current bounded scratch unit | 0 |
| `WIKI_ECON_ROLLBACK_GENERATION_RESERVE_BYTES` | Free bytes reserved for one rollback publication | 0 |
| `WIKI_ECON_SCRATCH_LIMIT_BYTES` | Maximum pipeline-owned scratch bytes | 64 GiB |
| `WIKI_ECON_MAX_OPEN_FILES` | File-descriptor admission ceiling | 512 |
| `WIKI_ECON_SOURCE_WORKERS` | Concurrent source transactions | 1 |
| `WIKI_ECON_FETCH_MAX_PARALLELISM` | Concurrent source-window HTTP transactions; defaults to one and is policy-capped | 1 |
| `WIKI_ECON_THREAD_LIMIT` | Upper bound for Rayon and Polars pools | configured pool size, otherwise 1 |
| `WIKI_ECON_MAX_LOGICAL_PARTITION_BYTES` | Largest month accepted by compute | 8 GiB |
| `WIKI_ECON_MAX_ACTIVE_PARQUET_WRITERS` | Parquet writers allowed at once | 16 |
| `WIKI_ECON_WEEKLY_WORKERS` | Independently admitted weekly reconciliation workers; must not exceed the thread limit | 1 |
| `WIKI_ECON_WORKLOAD_PROFILE` | Manual `small`/`large` override for isolated qualification only | unset |
| `WIKI_ECON_REQUIRE_QUALIFIED_PROFILE` | Reject manual or unqualified profiles | false outside production; true in Toolforge wrappers |
| `WIKI_ECON_WEEKLY_BUCKET_COUNT` | Legacy flat primary count; cannot be combined with the next two settings | 256 |
| `WIKI_ECON_WEEKLY_PRIMARY_BUCKET_COUNT` | Primary count for an explicit one- or two-level layout: 32, 64, 128, 256, 512, or 1024 | 256 |
| `WIKI_ECON_WEEKLY_SECONDARY_BUCKET_COUNT` | Secondary count per primary: 1, 8, 16, or 32 | 1 |

`RAYON_NUM_THREADS` and `POLARS_MAX_THREADS` must not exceed
`WIKI_ECON_THREAD_LIMIT`. Environment parsing and contradictory budgets are
fail-closed. The weekly bucket variables remain available to `capacity-bench`
and legacy standalone commands; normal snapshot preparation persists and
consumes an adaptive profile instead.

## Adaptive workload profiles

At snapshot start Rust resolves one immutable
`data/snapshots/<wiki>/<snapshot>/workload-profile.json`. Selection uses the
canonical source plan's source count, exact total compressed bytes obtained
from strict markers or remote metadata, the last validated generation's rows
and fragment count, historical memory and scratch peaks, and conservative
observed throughput. Prior rows divided by the worst non-zero throughput
estimate the next runtime. It never branches on a wiki name.

| Profile | Preferred source workers | Primary buckets | Secondary buckets | Logical buckets |
| --- | ---: | ---: | ---: | ---: |
| `small` | 2 | 32 | 8 | 256 |
| `large` | 4 | 64 | 32 | 2,048 |

`small` is selected only at or below 64 GiB compressed, 64 sources, five
billion prior measured rows, 2,048 fragments, 4.5 GB historical memory, 8 GiB
historical scratch, and a six-hour throughput-derived runtime. Exceeding any
known boundary selects `large`. Missing source sizes fail closed. A missing
historical measurement is allowed for a first generation because the source
inventory and compressed bytes still bound the decision.

Preferred source workers are capped by `WIKI_ECON_SOURCE_WORKERS` and the
source window. Production checks the resulting concurrency and logical bucket
count against the per-wiki profile and layout allowlists in
`config/capacity-qualification.json`. A manual profile override, an unknown
wiki, or a profile/layout pair absent from those allowlists is rejected when
`WIKI_ECON_REQUIRE_QUALIFIED_PROFILE=1`. The `large` profile is admitted only
for frwiki, itwiki, nlwiki, ptwiki, and svwiki at the exact 2,048-bucket layout;
the recorded decision and rollback controls are in
`docs/evidence/toolforge-large-workload-profile-admission-2026-09-09.json`.
An edition of another project that has no entry of its own uses the entry of
`smaller_editions.measured_wiki`, as long as it is listed in
`config/wikimedia-projects.json`, selected `small` automatically, and has no more
compressed bytes and source files than that edition had when it was measured.
Its own private qualification and the live memory, scratch and storage checks
still apply. Anything bigger fails closed.
Qualification jobs may explicitly override a profile with the production gate
disabled, but publishing still requires checked-in admission, candidate
validation, and a current publication preflight.

The Toolforge wrapper pins a 6 GiB ceiling, 1.5 GiB memory reserve, 10 GiB
safety reserve, 8 GiB bounded-scratch reserve, 8 GiB rollback reserve, one
effective source worker, and one compute thread for the existing job. The
adaptive `small` profile prefers two workers, but the checked-in production
capacity policy currently admits only the one-worker cap. These are operational
defaults, not enwiki qualification results.

Before a weekly worker starts, it reserves a conservative in-memory expansion
estimate plus result scratch. Admission proves that current cgroup memory,
existing worker reservations, the new estimate, and the mandatory reserve fit
below the ceiling. Scratch and file descriptors are checked the same way. A
closed gate rejects new work before Polars materializes the bucket; already
admitted workers finish and release their reservations through RAII even on an
error path.

Worker counts are physical admission limits, not computation versions.
`config/determinism-contract.json` pins the partition hash and every ordering
rule, while the compute algorithm version includes that contract plus the
selected primary/secondary topology. Qualification must compare exact
artifact SHA-256 values across at least two worker counts with topology held
constant; see `wiki-econ determinism-verify` in
[deterministic builds](deterministic-builds.md).

## enwiki monthly production profile

Enwiki's August 2026 candidate was promoted through the authenticated admin and
is the live published generation. The capacity entry in
`config/capacity-qualification.json` records the hashes and identities of that
ready receipt and its source qualification receipt. The recurring isolated
worker pins each newly completed monthly snapshot, runs the six stages
sequentially, and uses the qualified 64 x 32 page-week layout (2,048 logical
buckets). It retains the 250 GiB persistent-storage reserve for rollover and
retention checks. Source admission can reduce concurrency when live memory or
disk headroom requires it. The fetch gate stays at two, with bounded retry and
`Retry-After` handling; the worker's receipt records the selected limit.

The Toolforge envelope is binding: 6 GiB and 4 vCPU per job, within the
existing 24 GiB/16-vCPU namespace quota. No future capacity increase is
assumed; a larger-memory profile is not a valid fallback. The existing
`run-qualify-wiki.sh enwiki` path remains available for isolated correctness
and recovery evidence. The benchmark wrapper's `2048` variant expands to
exactly `--weekly-buckets 64 --weekly-secondary-buckets 32`.

## Telemetry

Every admission, source completion, reduced partition, and reconciled bucket
records a structured JSON sample in the Rust log. Samples include:

- RSS plus cgroup current, peak, and limit memory;
- cgroup CPU user/system/total time, scheduling periods, throttled periods, and
  throttled time;
- RSS, cgroup current/recorded peak, and cgroup page-cache peak;
- process read/write bytes and derived throughput;
- scratch bytes and persistent-filesystem used/free bytes;
- open file descriptors plus active source and weekly-bucket workers;
- reserved source bytes plus bucket memory and scratch; and
- cumulative download bytes, ingested rows, durations, and throughput.

Linux production fails closed if memory or persistent-space telemetry needed
for a gate is unavailable. Non-Linux development hosts can run deterministic
tests without cgroup files, while still enforcing all available signals.
