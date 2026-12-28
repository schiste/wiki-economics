---
title: Experiments
toc: false
---

<link rel="stylesheet" href="./experiments.css">

```js
import {growthRingsExplorer} from "./components/growth-rings.js"
import {editionScore} from "./components/edition-score.js"
import {sunflower} from "./components/sunflower.js"
import {tugOfWar} from "./components/tug-of-war.js"
import {sharedEdition, sharedState} from "./components/share-link.js"
import {whoStays} from "./components/who-stays.js"

const experiments = await FileAttachment("experiments-data.json").json()
const shared = id => sharedState(id, location.href)
// Choosing an edition in one experiment shows it in the others too.
const editions = sharedEdition(wiki => {
  const url = new URL(location.href)
  url.search = ""
  url.searchParams.set("wiki", wiki)
  history.replaceState(history.state, "", url)
})
```

# Five ways to meet Wikipedia

Pick an edition once and the tree, the tug of war and the sunflower all follow it. Every view has its own link to share.

<nav class="exp-jump" aria-label="Experiments on this page">
  <a href="#rings">Tree rings</a>
  <a href="#tug">Tug of war</a>
  <a href="#flower">Sunflower</a>
  <a href="#score">Score</a>
  <a href="#stays">Guess who stays</a>
</nav>

<section class="experiment" id="rings">

## Cut a Wikipedia open and count its rings

Every year adds a ring, and each direction is a theme. The more article edits a theme received, the more wood it grew there, so a tree leans towards what its editors write about. Pick an edition from the list or from the forest below.

```js
display(editions.join(growthRingsExplorer(experiments, shared("rings"), {invalidation, onWiki: editions.pick})))
```

</section>

<section class="experiment" id="tug">

## Watch eight themes pull at every Wikipedia

Every edition is pulled towards the themes it edits more than the average edition does, and stands where the forces balance. In the middle, nothing stands out. Choose an edition to see its ropes and the path it took.

```js
display(editions.join(tugOfWar(experiments, shared("tug"), {invalidation, onWiki: editions.pick})))
```

</section>

<section class="experiment" id="flower">

## Count the seeds of a sunflower

Every seed is a person who edited that month. The heart is the smallest group that made half of the edits.

```js
display(editions.join(sunflower(experiments, shared("flower"), {invalidation, onWiki: editions.pick})))
```

</section>

<section class="experiment" id="score">

## Listen to 25 years of editing

Each line is one of the 40 largest editions, tallest in its own busiest month. Large editions play low notes, small ones high notes. Choose a name to hear it alone.

```js
display(editionScore(experiments, {invalidation}))
```

</section>

<section class="experiment" id="stays">

## Guess who stays

A quick game. Thousands of people try editing Wikipedia every year, and most soon stop. Can you tell how many stay?

```js
display(whoStays(experiments, shared("stays").wiki, {invalidation}))
// The experiments above have only now taken their full height.
if (location.hash) requestAnimationFrame(() => document.getElementById(location.hash.slice(1))?.scrollIntoView())
```

</section>

<details class="experiment-notes">
<summary>What the data counts</summary>

- **Rings:** edits to articles only. The area grown in each direction follows the number of edits. Trees are scaled to their own size, so compare shapes, not diameters.
- **Themes:** seven groups of the topics that Wikimedia's [article topic model](https://meta.wikimedia.org/wiki/Machine_learning_models/Production/Language_agnostic_link-based_article_topic) predicts, shared between the language versions of a subject. An edit to an article with several themes is split equally between them. [See every topic](/tree-rings#which-topics-make-up-each-theme). “Places” includes articles known only by their region. “Other” holds articles without a topic, disambiguation pages, redirects and deleted articles. Past edits use the topics known today.
- **Tug of war:** a pull of 2× means the theme's share of article edits is twice the average share across editions that year. Very different mixes can balance at the same spot, so check the figures beside the chart. Dots that would overlap are moved slightly apart, and editions with fewer than 500 edits that year are left out.
- **Sunflower:** registered accounts that edited in any namespace during the month shown, without recognised bots. A very small heart can include automated accounts that are not marked as bots.
- **Score:** monthly edits in all namespaces.
- **People and bots:** “people” are registered, logged-out and temporary accounts; “bots” are accounts recognised as automated.
- **Page surges:** the 20 largest week-over-week jumps in edits recorded for each edition.
- **Who stays:** registered accounts by the year of their first edit. Someone “still edits” in a year if their last known edit is in that year or later. The unfinished current year is left out, and so are groups of fewer than 100 newcomers. Each person your guess is off costs 5 of the 100 points.

For exact figures, use [Content production](/gdp), [Edit variation](/edit-variation), [Edit distribution](/inequality) and [Editor cohorts](/cohorts).

</details>
