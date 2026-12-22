---
title: Experiments
toc: false
---

<link rel="stylesheet" href="./experiments.css">

```js
import {growthRingsExplorer} from "./components/growth-rings.js"
import {editionScore} from "./components/edition-score.js"
import {whoStays} from "./components/who-stays.js"

const experiments = await FileAttachment("experiments-data.json").json()
const requestedWiki = new URLSearchParams(location.search).get("wiki")
```

# Three ways to meet Wikipedia

<section class="experiment" id="rings">

## Cut a Wikipedia open and count its rings

Every year adds a ring. The ring is wide where the year was busy, and each direction is a month, with January at the top. Pick any edition from the forest.

```js
display(growthRingsExplorer(experiments, requestedWiki, {invalidation, onWiki: wiki => {
  const url = new URL(location.href)
  url.searchParams.set("wiki", wiki)
  history.replaceState(history.state, "", url)
}}))
```

</section>

<section class="experiment" id="score">

## Listen to 25 years of editing

Each line is an edition, tallest in its own busiest month. Large editions play low notes, small ones high notes. Choose a name to hear it alone.

```js
display(editionScore(experiments, {invalidation}))
```

</section>

<section class="experiment" id="stays">

## Guess who stays

Thousands of people try editing each year. Bet on how many are still around later, then watch the class of that year thin out.

```js
display(whoStays(experiments, requestedWiki, {invalidation}))
```

</section>

<details class="experiment-notes">
<summary>What the data counts</summary>

- **Rings and score:** monthly edits in all namespaces. “People” are registered, logged-out and temporary accounts; “bots” are accounts recognised as automated. Trees are scaled to their own size, so compare shapes, not diameters.
- **Page surges:** the 20 largest week-over-week jumps in edits recorded for each edition.
- **Who stays:** registered accounts by the year of their first edit. Someone “still edits” in a year if their last known edit is in that year or later. The unfinished current year is left out.

For exact figures, use [Content production](/gdp), [Edit variation](/edit-variation) and [Editor cohorts](/cohorts).

</details>
