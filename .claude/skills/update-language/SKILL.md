---
name: update-language
description: Update Wikipedia language editions ("projects" or "wikis") that are already on wiki-economics to a new monthly snapshot, rebuild one after a code change, or check that the monthly update covered them all, on Toolforge. Use when the user asks to refresh, update, reprocess or verify existing languages, or asks why a language is behind. For languages not on the site yet, use onboard-language.
---

# Update an existing language

Existing languages update by themselves each month. Usually the job is to prove
that this happened, and to step in only where it did not.

## Rules

- All fetching, processing and comparing of data happens on Toolforge, small
  one-off lookups and waiting loops included. Tests run in GitHub CI. The Mac
  is only for editing code, Git and starting remote work.
- Merging, deploying and starting a rebuild that will be published need the
  user's yes in the chat.
- Never edit `config/wiki-lifecycle.json`, the queues, locks or published files
  by hand, and never lower an integrity check to get an update through.

## 1. See where things stand

```sh
scripts/check-toolforge-wikis.sh live
```

Add names to look at only some languages. All `OK` means that everything shows
the newest month, matches its receipts and may update by itself; stop there and
report it.

## 2. How the monthly update works

1. The scheduler runs at midnight UTC, daily from the 1st to the 15th and then
   every third day. It queues each `published` and `scheduled` language when
   Wikimedia has finished the new month's files.
2. Workers take one language at a time, by size: small, medium_large, isolated.
3. Each finished language is published without waiting for the others, with its
   article themes and new accounts.

So a language that is behind early in the month is normally waiting. Find out
which step it is at before doing anything:

| Look at (under `/data/project/wiki-economics`) | It tells you |
|---|---|
| `/public/dumps/public/other/mediawiki_history/` | whether the new month exists |
| last `{"scheduled"` line of `wiki-econ-fleet-controller.out` | what the scheduler saw |
| `output/_fleet/pending`, `leases`, `deferred`, `quarantine` | waiting, running, waiting for Wikimedia, failed |
| `output/_ready-index` | finished and waiting to be published |
| `/health/freshness.json` on the site | the last publication and any alerts |

Log files keep old runs. Match the run ID and time before believing an error.

## 3. Step in only where needed

- **Waiting for Wikimedia or a worker:** do nothing; say when it runs next.
- **In quarantine:** read the recorded error, fix the cause, then retry it:
  `scripts/admin-request.sh retry <wiki> <task>`.
- **"no production capacity qualification" or "not publication-eligible":** the
  deployed program lacks an entry; do step 4 of `onboard-language`.
- **A yearly file is missing:** compare the folder with `YEARLY_SOURCE_POLICIES`
  in `src/snapshot_plan.rs`. Add an exception only if Wikimedia really does not
  publish that file.
- **Fewer rows than the minimum:** treat it as a data problem until you have
  shown why the drop is real.
- **A rebuild after a code change:** deploy first (`toolforge-deploy`), then
  `scripts/admin-request.sh rebuild <wiki>.. month=<month> wait`. (`prepare`
  keeps results that are already there.) Try one small language and check
  it before starting the rest.

Before a rebuild, note the language's current rows and run from
`output/publication-gate.json`. Check free room with `kubectl get pods`: 24 GB
for everything, 6 GB per worker.

## 4. Prove the result

Run the check from step 1 again, for the updated languages and then for all.
For each update also compare with the numbers you noted:

- The run and, for a new month, the month have changed.
- History rows grew or stayed; a drop needs an explanation.
- Earlier months barely move. If a rebuild was meant to change nothing, compare
  the figures themselves on Toolforge, not only the file hashes.

Then open one updated language on the public site and look at a chart.

## 5. Clean up and report

Remove only scratch files and jobs you created. The project keeps one earlier
version of each language for rollback; leave it.

Say which languages are up to date, which are waiting and for what, and which
failed. Include what the check printed and anything you did not check. Never
report "done" from a job's exit code.
