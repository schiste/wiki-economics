---
name: onboard-language
description: Add new language editions of Wikipedia, Wiktionary, Wikisource, Wikiquote or Wikibooks ("projects" or "wikis") to wiki-economics on Toolforge, from choosing them to checking that they are live and scheduled for monthly updates. Use when the user asks to onboard, add, process or publish a language or project that is not on the site yet. For languages already on the site, use update-language.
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
2. Missing ones are registered by `onboard` in step 2.
3. Compare the history files in
   `/public/dumps/public/other/mediawiki_history/<month>/<wiki>/` with
   `YEARLY_SOURCE_POLICIES` in `src/snapshot_plan.rs`. An edition with yearly
   files that starts after 2001, or skips a year, needs an entry there first
   and that change must be deployed. Check two months; they should agree.

Editions of Wiktionary, Wikisource, Wikiquote and Wikibooks are listed in
`config/wikimedia-projects.json` and follow the same steps, under database names
such as `frwiktionary`. That file also says which namespaces hold their content.

## 2. Test privately

Requests go to the project's own queue over SSH. No browser is needed; it is
the same as using the admin page.

```sh
scripts/admin-request.sh onboard etwiki   # not registered yet
scripts/admin-request.sh test etwiki      # registered and hidden
scripts/admin-request.sh status
```

Registration is refused while a promotion or another change to the list of
languages runs; private tests do not block it. Name all new languages in one
`onboard`. New ones get a `medium_large` worker; add `size=small` for sources of
30 MB or less, so that the small workers take them. If a small one runs out of
memory, test that size before sending more.

Send them all at once if you like: workers take them one after another
and start a fresh container when memory fills up or a test fails. Do not run several
languages in one container of your own: the disk cache of the first ones counts
as used memory and the memory guard then refuses the next.

If one fails, read its log in
`/data/project/wiki-economics/output/_admin/operations/logs/<request>.log`, fix
the cause and send `test` again. After some failures, such as too much memory,
the admin refuses to repeat the same work: once you know the cause and it is gone,
add `cause=fixed`.

## 3. Check the test on Toolforge

```sh
scripts/check-toolforge-wikis.sh tested etwiki kkwiki
```

Every language must say `OK`. The check compares each result file with its
receipt, and looks for all statistics, the newest month and, for Wikipedias,
the article themes. Other projects have none.
Then judge what it cannot:

- Row counts that make sense next to a live language of similar size.
- `minimums_to_set`: the row minimums needed at promotion, about 90% of what
  was measured. A small language legitimately has fewer rows. A large one with
  few rows has a data problem, so do not hide it with a lower minimum.

## 4. Allow it to update by itself

Skip this step for a Wiktionary, Wikisource, Wikiquote or Wikibooks that tested
as `small`: `smaller_editions` in `config/capacity-qualification.json` already
covers every listed edition that is no bigger than the one measured there. A
bigger one is refused until it has its own entry.

Otherwise add each language that passed to `wikis` in
`config/capacity-qualification.json`, using the `size` that the check printed
as its workload profile (copy the `rowiki` entry for `small`). This file is
compiled into the program, so it must be merged **and** deployed: without it
the monthly update refuses the language.

Open a pull request, let CI pass, ask the user, then follow
`toolforge-deploy`. The image and the program both carry this file, so update
both. A deploy after the test does not require testing again.

## 5. Promote

Ask the user, naming the languages. First give production the edit-review
source files of the runs that were checked. The publisher needs them, and
promoting without them stops publication for **every** language:

```sh
scripts/add-review-sources.sh etwiki=<run> kkwiki=<run>
```

Then promote the exact run that was checked, with the row minimums from step 3,
one language after another:

```sh
scripts/admin-request.sh promote etwiki run=<run> page_weekly_edits=4000000 wait
```

This publishes the language and schedules its monthly updates. Wait for each
one to succeed: a promotion changes the registry, so one that was queued at the
same time is refused. For many, `scripts/promote-languages.sh` reads one line per
language (`etwiki run=<run> gdp=400`) from its input, does exactly that, and stops
at the first failure.

A promotion does not start the publisher. It runs by itself at half past every
even hour (UTC). Do not let it overlap with promotions: a run that sees the
list of languages change stops and restores the site, and the next run
publishes them. `~/output/logs/publication/` has one log per run.

If the publisher says `ready index fields do not match the candidate receipt`,
the sources were added after the promotion. Send
`scripts/admin-request.sh prepare etwiki <month>` for each language: it
recomputes nothing and renews the index entry.

## 6. Prove it is live

```sh
scripts/check-toolforge-wikis.sh live etwiki kkwiki
```

Run it once more without names: every other language must still say `OK`. The
scheduler counts new languages only after its next run (midnight UTC, daily
from the 1st to the 15th, then every third day), so say so if that line is
still open. The same job can also be started by hand (`run-fleet-controller.sh`
with the image and memory from `jobs.yaml`). Finally open a new language on the public site and look at a chart.

## 7. Clean up

Delete scratch files that you created, on Toolforge and on the Mac. Once a language is live, its test run under
`~/capacity/qualifications/<wiki>/<run>` can lose its bulky files (`.parquet`,
`.tmp`, `.download`), but keep `qualification.json` and the logs: the project's
records refer to them. Look before deleting anything you did not create.

## Report

Say which languages are live, which are not and why, what the check printed,
and what was not checked. Never report "done" from a job's exit code.
