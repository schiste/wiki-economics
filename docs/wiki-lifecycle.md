# Wiki lifecycle management

Wiki publication, refresh scheduling, and physical retention are separate
decisions. The authoritative registry is
[`config/wiki-lifecycle.json`](../config/wiki-lifecycle.json). A wiki that is
not scheduled is not implicitly obsolete and must never be deleted merely
because it is absent from a refresh run.

The [generated lifecycle table](generated/stack-reference.md#published-wiki-lifecycle)
renders the current scheduled Toolforge datasets and paused imported datasets
directly from that registry.

## Lifecycle dimensions

`publication` controls whether merge may include a wiki:

- `published` — include its per-wiki metrics in merged dashboard artifacts.
- `hidden` — retain its files but exclude them from new merged artifacts.
- `retired` — no longer published or refreshable. Physical deletion remains a
  separate, explicit operator action.

`refresh` controls orchestration:

- `scheduled` — include the wiki in recurring refreshes and enforce its
  `freshness_sla_days`.
- `manual` — permit deliberate one-off work without adding it to the schedule.
- `paused` — preserve and publish the current generation without refreshing it.
- `qualification` — permit isolated correctness and capacity work only. It is
  valid exclusively with `publication=hidden`; qualification artifacts live
  outside the publisher's candidate namespace.

Retired wikis must use `refresh=paused`. Imported historical datasets use
`publication=published`, `refresh=paused`, `provenance=local-import`, and an
`imported_cutoff` field so the dashboard and operators can distinguish a valid
historical snapshot from a failed refresh.

An optional `fleet_resource_class` may pin `small`, `medium_large`, or
`isolated` for reviewed qualification evidence. Automatic classification is
preferred and uses measured workload signals rather than wiki names. Monthly
source layouts cannot be overridden out of `isolated`.

Every production entry may define an explicit `retention` policy. The policy
separates source recoverability from artifact lifetime:

- `source_recoverability` is `redownloadable` or `irreplaceable`;
- `history_input` and `patrol_source` are `retain` or `purge_after_ready`;
- `computed_rollback_generations` must currently be one. The field makes the
  retention contract explicit; accepting zero is deferred until publication
  recovery can guarantee a safe no-rollback transition.

An irreplaceable source is never eligible for input purging. For a
redownloadable source, `purge_after_ready` removes only the exact snapshot
generation and patrol-source paths after the published candidate, public
snapshot pointer, publication gate, source plan, and every output artifact
receipt agree. Compact plans, workload profiles, provenance, computed output,
and the rollback candidate remain.

`wiki-econ retention-audit WIKI...` is read-only. `retention-apply` first
writes an atomic authorization receipt, then removes its allowlisted paths and
marks the receipt applied. Interrupted cleanup is idempotent. A same-snapshot
run authenticates current algorithms and output receipts as a no-op; a
semantic algorithm change redownloads and rebuilds the input.

Retained candidates support receipt-backed migrations only while migrating
a retention-authorized candidate. Activity-tier v5 receipts may be reissued as
v6 after source receipts are authenticated and copied Parquet bytes are verified
unchanged. Patrol v5-to-v6 migration recalculates only the two coverage
percentages from authenticated retained integer counts, preserves every other
column, and binds the new stage receipt to the authenticated source output and
receipts. The migrated ready receipt records each migration path. Other stale
family algorithms still require their source inputs to be rebuilt.

## Runtime behavior

`scripts/wiki-lifecycle.cjs` validates the registry and provides the canonical
published and scheduled wiki lists. Toolforge resolves scheduled wikis in this
order:

1. `WIKI_ECON_REFRESH_WIKIS`, when set;
2. legacy `WIKI_ECON_ENABLED_WIKIS`, for backward compatibility;
3. entries whose registry refresh state is `scheduled`.

An environment override must agree with the registry. It may explicitly select
a published `manual` wiki for a deliberate one-off run, but it cannot activate
an unknown, hidden, retired, or paused wiki. A full publication run that adds a
manual wiki must still include every scheduled wiki. If both environment
variables are set, they must agree.

The Rust merge reads `WIKI_ECON_WIKI_LIFECYCLE_FILE` and excludes `hidden` and
`retired` wiki directories. `scripts/lib/wiki_econ.sh` exports the checked-in
registry path for normal script-driven runs. Direct library/test calls without
that variable retain the legacy discover-all behavior.

The admin status API exposes:

- `refreshWikis` and the backward-compatible `enabledWikis` alias;
- `publishedWikis`;
- the validated `wikiLifecycle` registry;
- `wikiStates`, including freshness, imported cutoff, and last publication
  timestamp when a per-wiki GDP artifact exists.

The generated manifest also embeds the lifecycle registry.

### Qualify a new wiki

Register the wiki with `publication=hidden`, `refresh=qualification`, and a
qualification provenance label. Run `wiki-econ qualify-wiki` only with
isolated data and output roots. Its receipt is written below
`_qualifications`, records `publication_eligible=false`, and is never scanned
by `publication-prepare-ready`.

An already-published imported dataset may remain `publication=published` and
`refresh=paused` while the same isolated qualification runs. This preserves
the public imported baseline until its replacement has passed qualification.
Scheduled and manual entries are not eligible for the qualification command.

Promotion is deliberately not automatic. After capacity, determinism,
semantic, rollover, and browser evidence passes, submit
`promote-qualification` for the exact snapshot, qualification run ID, and
optimistic lifecycle revision. The operation authenticates and preserves that
qualification, creates a ready candidate, then changes the wiki to
`publication=published` with its reviewed refresh and capacity policy. A
deploy between qualification and promotion does not require recomputation:
the immutable qualification and artifact receipts remain the authority. A
qualification is never selected directly, and any receipt or artifact change
blocks promotion.

### Onboard the top 50 editions

The authenticated admin page shows how many of the 50 largest editions are
public and one action, "Test the next one". It registers every missing edition as
`publication=hidden`, `refresh=qualification`, then queues the highest-ranked
edition that still needs processing. Each successful qualification queues only
the next edition. The admin queue checks for other work before advancing, so
another queued operation pauses the campaign until an operator resumes it. A
failed or invalid qualification stops the sequence at that edition. Cancelling
its active request also stops automatic advance.

Each qualification uses the latest completed dump available for that wiki and
a source window of two. Work goes through the existing 6 GiB, two-CPU
medium-worker pool. The resulting artifacts remain publication-ineligible and
hidden. Each registered edition then appears in the admin language table with its
current state, published month, and next step.

Qualification alone does not publish an edition. A missing or explicitly
ineligible capacity profile remains in capacity review until the operator
records the evidence required by [the capacity qualification procedure](benchmarking.md#toolforge-capacity-qualification)
and the publication gate passes. Promote only the reviewed edition. Choose
`scheduled` at promotion to include it in the recurring monthly fleet refresh;
the existing controller discovers scheduled editions during each dump release
window. The top-50 campaign never changes lifecycle state to published or
scheduled and never invokes the publisher.

`publication_contract.datasets` defines which published wikis each metric must
contain and its conservative `minimum_rows_per_wiki`. A dataset may add a
`minimum_rows_by_wiki` object for evidence-based scale exceptions; unspecified
wikis retain the conservative default. Override keys must belong to that
dataset's declared coverage and every threshold remains strictly positive. Use
`coverage=all_published` for core datasets and an explicit `wikis` array for a
specialized dataset such as patrol. The Rust
[publication gate](publication-gate.md) enforces this registry before the site
can switch, so lifecycle activation and dataset readiness stay one reviewed
contract.

## Safe transitions

### Reactivate an imported or paused wiki

1. Confirm Toolforge quota can hold its download, two warehouse generations,
   computed output, and patrol data at peak.
2. Change `refresh` from `paused` to `manual` and deploy the registry.
3. Run a one-off fetch, ingest, compute, patrol, merge, and site publication.
4. Validate row conservation, snapshot cutoff, peak memory, and published site
   data while the imported baseline remains recoverable.
5. Change `refresh` to `scheduled`, add `freshness_sla_days`, and deploy again.

For a large wiki, step 1 also requires the 256/512/1024 Toolforge capacity
reports described in [benchmarking](benchmarking.md). The selected variant
must retain at least 25% cgroup memory headroom, the NFS storage gate must
cover the raw transient plus a second immutable generation and scratch, and a
repeat run must produce the same output SHA-256. Frwiki satisfied this gate on
2026-08-24 and is fixed to 256 buckets. A successful run that merely avoids
OOM is not sufficient evidence for another large-wiki lifecycle transition.

### Pause a scheduled wiki

Change only `refresh` to `paused`. Keep `publication=published`. Its current
dataset remains merged and visible, while scheduled-freshness paging stops and
the UI can label the cutoff as paused.

### Retire a wiki

1. Change `publication` to `hidden` and `refresh` to `paused`.
2. Run merge and site publication; verify the wiki is absent publicly.
3. Retain its data for the agreed recovery period.
4. Change `publication` to `retired`.
5. Delete physical data only through a separately reviewed operator procedure.

The admin `cleanup` action is intentionally not a retirement operation. It
removes temporary files and invalid markers only.
