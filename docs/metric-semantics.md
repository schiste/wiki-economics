# Metric aggregation semantics

This document is the normative contract for composing published metric rows.
When a requested view cannot be reconstructed exactly from the stored
sufficient statistics, publication and browser code must return an unavailable
value rather than a weighted approximation.

## Population identity

An editor identity is the canonical local MediaWiki user ID when available, or
the historical actor text for legacy IP actors. The grouping key is internal
and is never published. Identities are local to a wiki, so a fleet-wide count
is explicitly a count of **editor–wiki observations**, not global people.

A distinct count is valid only at the grain where it was computed. It may be
summed across wikis because those local identity spaces are treated as disjoint.
It must not be summed across time periods or namespaces. Period-aware activity
and inequality metrics assign each identity one deterministic user type per
period, making those particular type strata disjoint and safely composable.

`gdp.unique_editors` and `labor_monthly.unique_editors` therefore describe one
wiki × month × namespace × user-type row and are non-additive outside that
grain. Exact wiki-wide month, quarter, and year populations come from
`gdp_activity_tiers`, where each identity is classified once per period.

## GDP

- Gross output is the sum of positive revision byte differences.
- Net output is the sum of all revision byte differences.
- Bytes per edit is `net_bytes / total_edits`.
- Bytes per editor is `net_bytes / exact distinct editors at the stated grain`.
- Revert rate is `reverted_edits / total_edits`.

Gross output is never the numerator of a productivity ratio. Ratios are always
recomputed from their additive numerator and denominator after a valid merge;
precomputed ratios are never averaged.

## Inequality

For each wiki, user type, and fixed calendar month, quarter, or year, revisions
are first reduced to one edit total per canonical editor identity. Gini, Theil
T, Palma, fragility, total editors, and total edits are then computed directly
from that period distribution. An identity active in several constituent
months is counted once.

Gini, Palma, and fragility cannot be reconstructed from grouped summaries and
are unavailable after combining populations. Theil may be composed only across
populations known to be disjoint. The all-wiki Theil uses disjoint local
editor–wiki populations. Within a period, every identity receives one user type
using the precedence bot, temporary, anonymous, then registered, so those rows
also form disjoint populations.

## Patrol

Patrol events, new-page patrols, diff patrols, patrolled revisions,
autopatrolled revisions, and total revisions are additive. Coverage rates are
recomputed from the summed revision counts.

Unique patrollers, median latency, P90 latency, top-patroller concentration,
and minimum patrollers responsible for 50% are non-additive. They are exact at
one wiki × month × namespace × user-type row only and become unavailable when
multiple rows are combined. A weighted average of quantiles or concentration
statistics is not a pooled statistic.

## Activity-tier denominators

Activity tiers aggregate an identity's edits across the complete selected
calendar period before assigning the tier. Period thresholds scale by one,
three, or twelve months. Counts and per-editor ratios derived from this family
therefore use exact period populations rather than sums of monthly distinct
counts.

## People

`wiki-econ people count` keeps, for every account and month, the number of edits to articles and to all pages. `wiki-econ people tables` turns them into `_people/<wiki>.json` and `_people/all.json`.

- **People** are registered accounts, joined over editions by their shared login. Bots, temporary accounts, visitors, and edits on deleted pages are left out.
- **Levels** are 1 to 4, 5 to 24, 25 to 99, and 100 or more edits in a month. They are shown in full.
- **Start years** use the first edit, in this edition (`here`) or in any (`anywhere`). A year adds up its months, so someone active in all of them counts twelve times.
- **Changes** compare a month with the one 1, 3 or 12 months later. "Stopped" means no edit in between and none in the later month, "paused" means edits in between only. Both may still come back.
- **Movement** compares the edition in which someone made most edits in a year with that of the next year, for people with at least 5 or 60 edits a year.
- **Small numbers.** Where people are followed, groups below 25 are `null`. If one of them could be worked out from a total, another one is withheld too. A pair of editions is given only if it tells no more than the movement table. The page gets people with five or more edits a year only, because the difference to those with 60 could be small.

The page reads one file per edition, `people-data/<wiki>.json`, which `publish-people-data.mjs` writes during the site build.

## Roles

`wiki-econ people count` keeps the role changes and the admin work of an edition while it reads the history for the tables about people. `wiki-econ people roles` turns them into `_roles/<wiki>.json` and `_roles/all.json`.

- **Holding a role** in a month means having it at the end of the month. Changes come from the `altergroups` events of the history. The history does not tell when a role given for a limited time ran out, so that date is read from the public log and joined by event number.
- **Before the log.** Role changes are logged since the end of 2004. An admin of today without a log entry counts from their first edit, at the earliest January 2005, and not as an arrival. Admins from that time who had left before the log are unknown.
- **Left out:** accounts of the software, which never edited, bots in every role except bot roles, and roles that everyone gets automatically.
- **Used the tools** counts deleting and restoring pages, blocking, and changing roles, by an account that was admin at that moment. Protecting pages is not counted.
- **Half of the work** is the smallest number of people who together made half of these actions in a year.
- **Months before** is the time from the first edit in that edition to the first logged appointment as admin.
- **Small numbers.** Counts within one edition are shown in full, because each wiki publishes its role holders, their logged actions and their edits. Medians need five people. In `all.json`, which follows people between editions and over the years, groups below 25 people are withheld.
