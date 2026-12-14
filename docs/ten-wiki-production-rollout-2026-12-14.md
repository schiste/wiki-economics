# Ten-wiki production rollout evidence — 2026-12-14

## Scope and status

The November 2026 snapshot was used to qualify the ten next-largest language
editions: Cebuano (`cebwiki`), Russian (`ruwiki`), Polish (`plwiki`),
Ukrainian (`ukwiki`), Waray (`warwiki`), Persian (`fawiki`), Chechen
(`cewiki`), Catalan (`cawiki`), Indonesian (`idwiki`), and Korean (`kowiki`).

Nine isolated qualifications completed. Their run and qualification receipts
remain under `/data/project/wiki-economics/capacity/qualifications`; each is
publication-ineligible. The Indonesian data fix is deployed, but `idwiki` is
not present in the persisted lifecycle registry, so its retry stopped before
fetching data. No lifecycle promotion or public-site publication is recorded
by this rollout note.

## Completed qualification measurements

All jobs used the 2026-11 snapshot, a 6 GiB memory ceiling, one CPU, and 256
weekly buckets. The page, GDP, labor, and patrol counts below are from each
run's authenticated qualification receipt. Compressed bytes are the input
archive total; peak memory is the run's cgroup peak.

| Wiki | Run | Sources | Compressed bytes | Duration (s) | Peak memory (bytes) | Page-weekly rows | GDP / labor-monthly rows | Patrol rows |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `plwiki` | `ten-plwiki-nov-1` | 26 | 7,021,743,854 | 4,565 | 1,302,540,288 | 49,692,353 | 15,337 / 15,337 | 14,654 |
| `ruwiki` | `ten-ruwiki-nov-2` | 25 | 13,970,518,554 | 8,513 | 3,266,768,896 | 74,929,125 | 17,013 / 17,013 | 16,372 |
| `cawiki` | `ten-cawiki-nov-1` | 26 | 3,071,135,002 | 2,308 | 932,614,144 | 26,768,097 | 12,857 / 12,857 | 12,304 |
| `fawiki` | `ten-fawiki-nov-1` | 24 | 3,593,515,980 | 2,673 | 991,137,792 | 26,085,997 | 13,388 / 13,388 | 12,805 |
| `ukwiki` | `ten-ukwiki-nov-2` | 24 | 3,929,817,420 | 2,730 | 1,308,831,744 | 29,798,480 | 11,803 / 11,803 | 11,223 |
| `warwiki` | `ten-warwiki-nov-1` | 1 | 469,021,758 | 449 | 511,881,216 | 7,223,524 | 3,875 / 3,875 | 3,665 |
| `cebwiki` | `ten-cebwiki-nov-1` | 22 | 2,245,244,106 | 1,763 | 784,306,176 | 34,394,455 | 4,811 / 4,811 | 4,537 |
| `cewiki` | `ten-cewiki-nov-1` | 1 | 1,408,337,778 | 1,145 | 1,794,641,920 | 22,824,354 | 4,610 / 4,610 | 4,327 |
| `kowiki` | `ten-kowiki-nov-1` | 25 | 3,278,718,922 | 2,306 | 663,605,248 | 23,909,727 | 13,394 / 13,394 | 12,792 |

Qualification receipt SHA-256 values:

| Wiki | Receipt SHA-256 |
| --- | --- |
| `plwiki` | `fdc88abeb676958a72d6116a7f1ff1e059dec2be8827def51e52dd6b1ee31cf5` |
| `ruwiki` | `e57c2c16440365ad9095a669008b7e5d85fc8d68fb4927fdca4504588966727b` |
| `cawiki` | `53ce5cbe3436ea0ae148e8edd6b1e5eff8303d7867e5816ddc0c3fec2b87d9df` |
| `fawiki` | `791897b29eed56816103e5ce9ae506e0b1c559ee8ab349c50a41994b05c6dc8d` |
| `ukwiki` | `aa813f0b6ec36a0ae148e8edd6b1e5eff8303d7867e5816ddc0c3fec2b87d9df` |
| `warwiki` | `ccf65ecf2a2d063a8b366d4956517eef4e2ac4ed7efb0a034f2f8b814829ee1d` |
| `cebwiki` | `fbc342b0a53b64fea40c30f1cc889a99b6358dd021376fc37e53e1875b6ef4ec` |
| `cewiki` | `77e2022c70d576650779098cb165b38b5bb68e5e5e131936900106f0ba71203f` |
| `kowiki` | `b4ab5815c93b6e7f6d6acff5b52aa19766dfecb2eb12b6179cfbc6086d7bde37` |

The full receipts are under
`capacity/qualifications/<wiki>/<run>/output/_qualifications/<wiki>/2026-11/<run>/qualification.json`.

## Row-floor review before promotion

The checked-in publication contract currently requires 30,000,000
`page_weekly_edits` rows, 5,000 `gdp`, 5,000 `labor_monthly`, and 5,000
`patrol` rows per wiki unless an explicit per-wiki minimum is recorded. Other
datasets in these nine receipts meet their current floors.

| Wiki | Below the current floor | Measured rows |
| --- | --- | ---: |
| `cawiki` | `page_weekly_edits` | 26,768,097 |
| `fawiki` | `page_weekly_edits` | 26,085,997 |
| `ukwiki` | `page_weekly_edits` | 29,798,480 |
| `warwiki` | `page_weekly_edits`, `gdp`, `labor_monthly`, `patrol` | 7,223,524; 3,875; 3,875; 3,665 |
| `cebwiki` | `gdp`, `labor_monthly`, `patrol` | 4,811; 4,811; 4,537 |
| `cewiki` | `page_weekly_edits`, `gdp`, `labor_monthly`, `patrol` | 22,824,354; 4,610; 4,610; 4,327 |
| `kowiki` | `page_weekly_edits` | 23,909,727 |

`plwiki` and `ruwiki` meet the current floors. The admin promotion screen now
requires these floors to be reviewed and records explicit per-wiki minima with
the promotion receipt. This report does not lower any minimum automatically.

The capacity policy records all nine successful editions as `small`, 256
buckets, one source worker, and `publication_eligible: false`. This allows the
measured profile to be selected for hidden preparation while keeping each wiki
blocked from scheduled production compute and publication until the authenticated
lifecycle promotion is complete.

## Indonesian retry blocker

The initial `ten-idwiki-nov-1` run used the prior binary and failed on
`2026-11.idwiki.2001.tsv.bz2`, which is a valid header-only archive. Release
`fe79405d784b7adf0959b96716a40b03a6c80fe9` now treats the reviewed empty
`idwiki` years 2001 and 2002 as sparse and starts row processing at 2003.

The retry `ten-idwiki-nov-2` used that binary and the pinned November snapshot,
but the CLI rejected the wiki before any stage because the persisted
`/data/project/wiki-economics/config/wiki-lifecycle.json` does not register
`idwiki`. It produced no qualification receipt. Add the wiki through the
authenticated admin onboarding operation, then rerun the isolated qualification
with `WIKI_ECON_SOURCE_WINDOW_SIZE=1`; do not edit the persisted lifecycle file
or queue directly.

## Monthly input cadence and current processing status

The fleet controller checks at 00:00 UTC daily on days 1–15 and again on days
18, 21, 24, 27, and 30. It resolves only a complete shared Wikimedia snapshot;
those checks are for monthly dump availability, not evidence that new data are
published every day.

On 2026-12-14 the controller selected snapshot `2026-11` (one month behind),
then reported 0 newly scheduled wikis, 18 unchanged, 0 leased, 0 replaced,
0 recovered, 0 quarantined, and no snapshot-resolution failures. The next
scheduled check is 2026-12-15 00:00 UTC.

At 2026-12-14 11:57 UTC, the public `/health/freshness.json` endpoint reported
`healthy` with no alerts. All 18 scheduled editions were published on
`2026-11`; its latest successful run was
`publish-20261213T195823Z-134`, and its last publication was
`publish-20261213T134127Z-7`.

The durable fleet queue held 81 completed task records, 34 failed-attempt
records, 10 quarantined tasks, no pending tasks, and no active leases. The
failed-attempt total includes retries: the `2026-11` tasks for `enwiki`,
`arwiki`, and `dewiki` later completed on 2026-12-13, 2026-12-12, and
2026-12-12 respectively. All 10 remaining quarantines are older snapshots
from `2026-08` through `2026-10`, each marked `retry_limit_exhausted`; none is
for the selected `2026-11` snapshot. No active refresh or prepare lock was
present. `toolforge jobs list` displayed scheduled jobs as pending at the time
of inspection, while the controller log showed its 2026-12-14 run completed.
Keep monitoring the controller log, the per-wiki
`capacity/qualifications/_status/<wiki>.json` records, and the quarantine
directory for new snapshots, completed runs, and failed stages.

## Deployed runtime identity

The capacity-policy update was merged as PR #117 at main commit
`c703f8c905e1fe98259c2a51e92e96a4cf08546c`; main CI run `49277122812` passed
and produced the attested release. The deployed binary checksum is
`42d72e88533b347433796328b7ce886d87c460909fd0df0d76c0c0cb0b71eebd`. The
Toolforge Build Service run
`wiki-economics-buildpacks-pipelinerun-qvsnj` used the matching immutable tag
and produced image
`tools-harbor.wmcloud.org/tool-wiki-economics/tool-wiki-economics:latest@sha256:61e232a91ffc9462dfbd7511ee445c7f46e7b69e87b8467b4cc5cb68da85af08`.

No browser source changed in this follow-up, so the existing site-source
release and admin static bundle remain from `fe79405d784b7adf0959b96716a40b03a6c80fe9`.
The site-source content checksum is
`4fad4268379b5532743da0ddba90ca55625fa30ea59c935a4d23d035aefba7b4`; the
isolated admin build `admin-site-20261214T105329Z-7` recorded that same source
commit. The admin webservice now runs the rebuilt `c703f8c` image. An
unauthenticated request to `/admin` redirects to `/admin/login` (HTTP 302),
and the login page responds with HTTP 200. The public freshness endpoint is
healthy, and the deployed binary resolves to the `c703f8c` release directory.
