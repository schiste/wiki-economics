---
name: onboard-language
description: Add new Wikipedia language editions ("projects" or "wikis") to wiki-economics on Toolforge, from choosing them to checking that they are live and scheduled for monthly updates. Use when the user asks to onboard, add, process or publish a language or project that is not on the site yet. For languages already on the site, use update-language.
---

# Onboard a language

A language is onboarded when its figures are on the live site **and** the
monthly schedule will refresh it. A job that ended without an error proves
neither. `scripts/check-toolforge-wikis.sh` does; report its result.

## Rules

- All fetching, processing and comparing of data happens on Toolforge, small
  one-off lookups and waiting loops included. Tests run in GitHub CI. The Mac
  is only for editing code, Git and starting remote work.
- Merging, deploying and promoting each need the user's yes in the chat.
- Never edit `config/wiki-lifecycle.json` or the queues on Toolforge by hand,
  and never lower an integrity check to get a language through.
- Do not deploy while test runs are going: a run whose program changes stops.

Run remote commands as:

```sh
ssh -o BatchMode=yes login.toolforge.org 'become wiki-economics bash -s' < script.sh
```

## 1. Choose and register

1. Read the live registry, `/data/project/wiki-economics/config/wiki-lifecycle.json`.
   The copy in Git is only the starting version. Languages waiting for a test
   have `publication=hidden` and `refresh=qualification`.
2. Register missing ones on the admin page
   (`https://wiki-economics.toolforge.org/admin`).
3. Compare the history files in
   `/public/dumps/public/other/mediawiki_history/<month>/<wiki>/` with
   `YEARLY_SOURCE_POLICIES` in `src/snapshot_plan.rs`. An edition with yearly
   files that starts after 2001, or skips a year, needs an entry there first
   and that change must be deployed. Check two months; they should agree.

## 2. Test privately

Check the room first with `kubectl get pods`: the account has 24 GB, a lane
uses 6 GB, and the hourly registrations and the publisher need 6 GB too. Keep
to two lanes, or one while another heavy job runs.

```sh
ssh -o BatchMode=yes login.toolforge.org 'become wiki-economics bash -c "mkdir -p ~/scratch/onboard && cat > ~/scratch/onboard/new.sh && chmod +x ~/scratch/onboard/new.sh && mv ~/scratch/onboard/new.sh ~/scratch/onboard/lane.sh"' \
  < .claude/skills/onboard-language/scripts/lane.sh
# then, as the tool account, once per lane (a, b) with the same list:
toolforge jobs run onboard-a --image tool-wiki-economics/tool-wiki-economics:latest \
  --command "/data/project/wiki-economics/scratch/onboard/lane.sh a 2026-11 etwiki kkwiki" \
  --mem 6Gi --cpu 2 --mount all --no-filelog
```

Keep the `mv`: writing over a script that a lane is running breaks that lane.

Results are in `~/scratch/onboard/results`, one line per language. For a
failure, read the end of
`~/capacity/qualifications/<wiki>/<run>/logs/qualification.log`, fix the cause,
remove `claims/<wiki>` and run it again.

## 3. Check the test on Toolforge

```sh
scripts/check-toolforge-wikis.sh tested etwiki kkwiki
```

Every language must say `OK`. The check compares each result file with its
receipt, and looks for all statistics, the newest month and the article themes.
Then judge what it cannot:

- `exit=0` in `results`, and no `oom_kill` in the job.
- Row counts that make sense next to a live language of similar size.
- `minimums_to_set`: the row minimums needed at promotion, about 90% of what
  was measured. A small language legitimately has fewer rows. A large one with
  few rows has a data problem, so do not hide it with a lower minimum.

## 4. Allow it to update by itself

Add each language that passed to `wikis` in
`config/capacity-qualification.json`, using the `size` that the check printed
as its workload profile (copy the `rowiki` entry for `small`). This file is
compiled into the program, so it must be merged **and** deployed: without it
the monthly update refuses the language.

Open a pull request, let CI pass, ask the user, then follow
`toolforge-deploy`. The image and the program both carry this file, so update
both. A deploy after the test does not require testing again.

## 5. Promote

Ask the user, naming the languages. On the admin page open each language and
promote the exact run that was checked, as published and **scheduled**, with
the row minimums from step 3. If a login is needed, the user does it.

The publisher then runs by itself; registrations follow at 48 minutes past the
hour. Expect a few hours for several languages.

## 6. Prove it is live

```sh
scripts/check-toolforge-wikis.sh live etwiki kkwiki
```

Run it once more without names: every other language must still say `OK`. The
scheduler counts new languages only after its next run (midnight UTC, daily
from the 1st to the 15th, then every third day), so say so if that line is
still open. Finally open a new language on the public site and look at a chart.

## 7. Clean up

Delete `~/scratch/onboard`, the finished `onboard-*` jobs, and your own files
on the Mac. Once a language is live, its test run under
`~/capacity/qualifications/<wiki>/<run>` can lose its bulky files (`.parquet`,
`.tmp`, `.download`), but keep `qualification.json` and the logs: the project's
records refer to them. Look before deleting anything you did not create.

## Report

Say which languages are live, which are not and why, what the check printed,
and what was not checked. Never report "done" from a job's exit code.
