# Repository audit protocol

## Execution Rules

1. **Audit first.** Report each finding with file and line, root cause, confidence and risk before editing.
2. **Preserve public contracts.** Keep API schemas, routes and database columns stable unless explicitly authorized.
3. **Verify the baseline.** Run the existing type checks and tests before and after each refactor. Identify pre-existing failures separately.
4. **Enforce the gate immediately.** Commit a regression check alongside each fix. Inject a minimal violation and verify rejection within two seconds. Report timing overruns.

Use the four phases below for each audit. Run one domain at a time in the order shown. Start from the Rust binary, Node server, deployment scripts, Observable configuration and Markdown cells. Include the standalone admin build. Follow dynamic imports, implicit Observable globals and source readers before removing a symbol.

Run `node scripts/static/preflight.mjs --probe` from the repository root before installing dependencies. The probes exercise the boundary checks on invalid input. Knip, Stylelint, the IndexedDB test and the full suites run separately. Treat lexical checks as an early warning and confirm reachability and behavior in the source. The gate column includes checks to run during an audit, including manual checks where automation is incomplete.

| Domain | Discovery | Exclusions | Remediation | Fastest CI Gate |
| --- | --- | --- | --- | --- |
| 4. Dead code | Trace module declarations, exports, selectors, fixtures, and CLI dispatch. | Preserve source-scraped constants, generated assets, tests and framework bindings. | Delete unreachable helpers and narrow private exports. | Check Rust module paths and JS consumers, then run Knip and Stylelint. |
| 13. Dependencies | Compare manifests and locks to runtime imports and initial browser chunks. | Retain format readers, cryptography and implicit JSX dependencies. | Isolate analysis tools, remove unused packages and defer heavy imports. | Reject dashboard barrels and misplaced tools. Verify existing chunk budgets on built fixtures. |
| 11. Configuration | Trace flags, ports, schedules, timeouts, browser substitutions and log fields. | Keep non-sensitive public defaults and intentional CLI overrides. | Parse settings at startup. Keep private values out of the browser and logs. | Check client environment reads and reject direct parsing of admin settings. |
| 5. Type safety | Trace JSON, storage, paths, identifiers, byte counts and hashes from ingestion to use. | Keep runtime guards at boundaries and skip vendor code. | Reject malformed records before touching a cache or decoder. | Check the browser index parser call and exercise malformed partitions. |
| 12. Defensive checks | Trace repeated checks of normalized records and empty defaults for required data. | Preserve nullable fields, missing optional data and guest states. | Establish invariants once and rely on them downstream. | Reject silent empty defaults for validated metric groups. |
| 14. Layers | Walk server and dashboard imports and inspect cycles and deep imports. | Allow page composition and explicit build adapters. | Keep policies pure and move I/O into adapters. | Walk relative module imports and reject server dependencies in the client. |
| 1. State | Trace status flags, exit codes, retries, timer ownership and cancellation. | Keep independent toggles and old records without named states. | Use explicit phases and one rule for interpreting outcomes. | Reject duplicated exit-code predicates and probe stopped, pending and restarted polls. |
| 7. Errors | Inspect ignored results, skipped directory entries, HTTP failures and detached promises. | Allow documented optional cache misses and specific cleanup failures. | Preserve causes, surface failures and reset rejected work. | Assert failed response handling and test error recovery. |
| 8. Races | Overlap identical commands, delayed responses, cache writes and worker heartbeats. | Allow idempotent local display toggles. | Lock before dispatch, isolate request lifetimes and transact writes. | Check command guards and use ten simultaneous submissions in tests. |
| 9. Duplicates | Compare success predicates, duration parsers, formatters and retry behavior. | Keep distinct units, rounding and unrelated record shapes. | Share the smallest common policy and test conflicting inputs. | Reject local outcome predicates and repeated admin formatter construction. |
| 2. Cleanup | Follow file streams, listeners, timers, object URLs and database ownership through failure and cancellation. | Preserve declarative bindings and managed singletons. | Use pipelines, cancellation, disposal and finally blocks. | Reject raw response pipes and missing object URL teardown. |
| 3. I/O | Trace independent reads, re-fetches, decoding and serial request chains. | Preserve OAuth dependencies, lock ordering and memory-limited decoding. | Batch independent reads with deterministic output order and share concurrent misses. | Check bounded reads and assert request starts overlap within 15 ms in the loader test. |
| 6. Payloads | Inspect full row materialization, browser metadata scans and artifact selection. | Preserve raw downloads and full source reads needed for calculations. | Select only required shards and keep payloads separate from metadata. | Reject payload scans and intermediate table copies. |
| 10. CPU | Inspect repeated membership scans, sorting, synchronous file reads and repeated DOM updates. | Keep simple leaf rendering and startup-only work. | Use sets and indexed metadata, avoid repeated copies and batch costly work. | Reject known nested scans and synchronous metric reads. |
| 15. Caches | Test oversized writes, repeated evictions, version changes, account switches, logout and failed fills. | Preserve immutable public data keyed by content. | Bound retention, share reads, purge private state and refresh index metadata. | Check storage adapters, atomic cache writes and logout cleanup. Test two tabs against one byte budget. |

## Running the checks

Run `node scripts/static/preflight.mjs --probe` from the repository root before tests.
For the full source checks, run `npm ci`, then `npm ci --prefix scripts/static --ignore-scripts`
and `scripts/static/check.sh`. The latter runs jscpd on production sources with
a 60-token minimum and a 2% ceiling, then Knip, Stylelint and the two-tab cache test.
CI runs Gitleaks with redaction on a clean checkout before dependency installation.
Review individual fixture fingerprints when line numbers change. Keep new matches visible.
