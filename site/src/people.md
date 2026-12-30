---
title: Coming and going
---

<link rel="stylesheet" href="./people.css">

# Who comes, who stays, who moves on?

<div class="page-intro">

Behind every monthly total, people arrive, return, slow down and leave. This page follows them: from one year to the next, from one level of activity to another, and from one language to another.

</div>

```js
import * as Inputs from "npm:@observablehq/inputs"
import * as Plot from "npm:@observablehq/plot"
import {countAxis, createWikiPicker, editionName, fmtNum} from "./components/filters.js"
import {compactFilters} from "./components/filter-summary.js"
import {homeEdition, projectOf} from "./components/edition-home.js"
import {loadEditions} from "./components/edition-list.js"
import {fullEditionName} from "./components/edition-name.js"
import {withExport} from "./components/exports.js"
import {loadEditionPeople, loadProjectFile} from "./components/project-files.js"
import {coreSeries, countedOnce} from "./components/people-levels.js"
import {startGroups, startShares} from "./components/people-starts.js"
import {followedYears, kept, yearLater} from "./components/people-later.js"
import {alsoEnglish, exchanges, moves} from "./components/people-moves.js"
import {HIDDEN, LEAST, LEVELS, MOVES, PLACES} from "./components/people-words.js"

const {published} = await loadEditions()
const wikiInput = createWikiPicker(published, homeEdition(published))
const scopeInput = Inputs.radio(new Map([["Articles only", "articles"], ["All pages", "all_pages"]]), {label: "Edits to", value: "articles"})
const levelInput = Inputs.select([1, 2, 3, 0], {label: "Active means", value: 1, format: level => `${LEAST[level]} or more edits in a month`})
display(compactFilters([wikiInput, scopeInput, levelInput], id => editionName(id)))
```

```js
const wiki = Generators.input(wikiInput)
const scope = Generators.input(scopeInput)
const level = Generators.input(levelInput)
```

```js
const project = projectOf(wiki)
const reading = display(html`<p class="note" role="status">Reading the numbers…</p>`)
const [edition, together] = await Promise.all([loadEditionPeople(wiki), loadProjectFile("people", project)]).finally(() => reading.remove())
const name = fullEditionName(wiki)
const english = wiki.startsWith("en") && wiki === "en" + project.suffix
const percent = share => (100 * share).toFixed(share < .1 ? 1 : 0) + "%"
const yearAxis = {label: null, tickFormat: "d"}
const blues = [1, 2, 3, 4, 5, 6].map(step => `var(--step-${step})`)
```

```js
if (!edition) display(html`<div class="note" role="status"><strong>The people of ${name} are not counted yet.</strong> They appear here after the next monthly update.</div>`)
for (const part of document.querySelectorAll("[data-needs]")) part.hidden = part.dataset.needs === "edition" ? !edition : !together
```

<div class="chart-section" data-needs="edition" hidden>

## How many write, and how many write articles?

```js
const core = edition ? coreSeries(edition, level) : []
const now = core.at(-1)
if (now?.all) display(html`<p class="finding">In the last month, ${fmtNum(now.all)} people made ${LEAST[level]} or more edits. Counting articles only, ${fmtNum(now.articles)} did: ${percent(now.articles / now.all)}.</p>`)
if (core.length) display(withExport(Plot.plot({
  width, height: 320, marginLeft: countAxis.marginLeft,
  color: {legend: true, domain: ["All pages", "Articles only"], range: ["var(--gone)", "var(--step-3)"]},
  x: {type: "utc", label: null}, y: {...countAxis.y, zero: true, label: "People in a month"},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(core, {x: "date", y: "all", stroke: () => "All pages", strokeWidth: 1.5}),
    Plot.lineY(core, {x: "date", y: "articles", stroke: () => "Articles only", strokeWidth: 2}),
    Plot.tip(core, Plot.pointerX({x: "date", y: "all", title: d => `${d3.utcFormat("%B %Y")(d.date)}\nAll pages: ${fmtNum(d.all)}\nArticles only: ${fmtNum(d.articles)}`})),
  ],
}), core.map(d => ({...d, date: d.date.toISOString().slice(0, 7)})), "people_in_articles_and_all_pages"))
```

</div>

<div class="chart-section" data-needs="edition" hidden>

## Is the work carried by newcomers or by veterans?

```js
const starts = edition ? startShares(edition, scope, level) : []
const groups = startGroups(starts)
const veterans = starts.filter(d => d.year === starts.at(-1)?.year && d.started !== HIDDEN && d.started < "2011")
if (veterans.length) display(html`<p class="finding">In ${veterans[0].year}, people who started here before 2011 are ${percent(d3.sum(veterans, d => d.share))} of the active people.</p>`)
if (starts.length) display(withExport(Plot.plot({
  width, height: 340, marginLeft: countAxis.marginLeft,
  color: {legend: true, domain: groups, range: groups.map((started, i) => started === HIDDEN ? "var(--hidden)" : blues[Math.min(5, groups.filter(d => d !== HIDDEN).length - 1 - i)])},
  x: {...yearAxis, interval: 1}, y: {grid: true, percent: true, label: "Share of active people (%)"},
  marks: [
    Plot.barY(starts, {x: "year", y: "share", fill: "started", order: groups, insetLeft: .5, insetRight: .5}),
    Plot.ruleY([0]),
    Plot.tip(starts, Plot.pointer(Plot.stackY({z: "started", x: "year", y: "share", order: groups, title: d => `${d.year}\nStarted ${d.started}: ${percent(d.share)}`}))),
  ],
}), starts, "active_people_by_start_year"))
```

<p class="note">The colour is the year of the first edit in this edition. Someone active in every month of a year counts twelve times. The faintest part stands for groups of fewer than 25 people.</p>

</div>

<div class="chart-section" data-needs="edition" hidden>

## Where are they one year later?

```js
const followed = edition ? followedYears(edition, scope) : []
const yearInput = Inputs.range([followed[0] ?? 2001, followed.at(-1) ?? 2002], {label: "Active in", step: 1, value: followed.at(-1), format: d => String(d)})
const from = followed.length > 1 ? view(yearInput) : followed[0]
```

```js
const later = followed.includes(from) ? yearLater(edition, scope, from) : []
const top = later.find(d => d.from === LEVELS[3] && d.place === PLACES[5])
if (top) display(html`<p class="finding">Of those with 100 or more edits in a month of ${from}, ${percent(top.share)} were at that level again twelve months later.</p>`)
if (later.length) display(withExport(Plot.plot({
  width, height: 270, marginLeft: 96,
  color: {legend: true, domain: [...PLACES, HIDDEN], range: ["var(--gone)", "var(--paused)", ...blues.slice(0, 4), "var(--hidden)"]},
  x: {percent: true, label: "Share of them twelve months later (%)"}, y: {domain: LEVELS, label: "Edits in the month"},
  marks: [
    Plot.barX(later, {y: "from", x: "share", fill: "place", order: [...PLACES, HIDDEN], insetTop: 2, insetBottom: 2}),
    Plot.tip(later, Plot.pointer(Plot.stackX({z: "place", y: "from", x: "share", order: [...PLACES, HIDDEN], title: d => `${d.from} edits in ${from}\n${d.place}: ${percent(d.share)}`}))),
  ],
}), later, "one_year_later"))
else display(html`<p class="note">Nobody can be followed for a full year yet.</p>`)
```

<p class="note">“Stopped” means no edit in all the twelve months after. “Paused” means edits in between, but none in the twelfth month. Someone who stopped may still have come back later.</p>

```js
const holding = edition ? kept(edition, scope, level) : []
if (holding.length > 1) display(withExport(Plot.plot({
  width, height: 260, marginLeft: countAxis.marginLeft,
  x: {...yearAxis}, y: {grid: true, percent: true, zero: true, label: `Of people with ${LEVELS[level]} edits, as active or more after a year (%)`},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(holding, {x: "year", y: "still", stroke: "var(--step-3)", strokeWidth: 2}),
    Plot.tip(holding, Plot.pointerX({x: "year", y: "still", title: d => `${d.year}\nAs active or more: ${percent(d.still)}`})),
  ],
}), holding, "as_active_after_a_year"))
```

</div>

```js
display(together ? html`<h2 class="together">Between languages</h2>` : "")
```

<div class="chart-section" data-needs="project" hidden>

## Do people move to another language?

```js
const moved = together ? moves(together, wiki) : []
const lastMove = moved.filter(d => d.year === moved.at(-1)?.year)
const stayed = lastMove.find(d => d.move === MOVES[0])
if (stayed) display(html`<p class="finding">${fmtNum(stayed.all)} people edited mostly in ${editionName(wiki)} in ${stayed.year}. A year later ${percent(stayed.share)} still did.</p>`)
if (moved.length) display(withExport(Plot.plot({
  width, height: 320, marginLeft: countAxis.marginLeft,
  color: {legend: true, domain: [...MOVES, HIDDEN], range: ["var(--step-3)", "var(--to-english)", "var(--to-other)", "var(--paused)", "var(--gone)", "var(--hidden)"]},
  x: {...yearAxis, interval: 1}, y: {grid: true, percent: true, label: "Share in the following year (%)"},
  marks: [
    Plot.barY(moved, {x: "year", y: "share", fill: "move", order: [...MOVES, HIDDEN], insetLeft: .5, insetRight: .5}),
    Plot.ruleY([0]),
    Plot.tip(moved, Plot.pointer(Plot.stackY({z: "move", x: "year", y: "share", order: [...MOVES, HIDDEN], title: d => `${d.year}\n${d.move}: ${percent(d.share)}\n${fmtNum(d.people)} of ${fmtNum(d.all)} people`}))),
  ],
}), moved, "movement_between_languages"))
else display(html`<p class="note">Too few people edit mostly in this language to follow them.</p>`)
```

```js
const traded = together ? exchanges(together, wiki, 2015) : []
const flows = traded.flatMap(d => [{wiki: d.wiki, way: "Arrived from there", people: d.arrived}, {wiki: d.wiki, way: "Left for there", people: -d.left}])
if (traded.length) display(withExport(Plot.plot({
  width, height: 70 + 24 * Math.min(15, traded.length), marginLeft: 130,
  color: {legend: true, domain: ["Arrived from there", "Left for there"], range: ["var(--step-3)", "var(--gone)"]},
  x: {grid: true, label: "People who changed their main language since 2015", tickFormat: d => fmtNum(Math.abs(d))},
  y: {label: null, domain: traded.slice(0, 15).map(d => d.wiki), tickFormat: id => editionName(id)},
  marks: [
    Plot.barX(flows.filter(d => traded.slice(0, 15).some(row => row.wiki === d.wiki)), {y: "wiki", x: "people", fill: "way", insetTop: 2, insetBottom: 2}),
    Plot.ruleX([0]),
    Plot.tip(traded.slice(0, 15), Plot.pointerY({y: "wiki", x: "arrived", title: d => `${editionName(d.wiki)}\nArrived: ${fmtNum(d.arrived)}\nLeft: ${fmtNum(d.left)}\nYears counted: ${d.years}`})),
  ],
}), traded, "languages_exchanged"))
else display(html`<p class="note">In no year did at least 25 people move each way between this language and another one.</p>`)
```

<p class="note">The main language is the one with the most edits in a year. Only people with five or more edits in the year are followed. Between two languages, only years with at least 25 people each way count, so small exchanges are missing.</p>

</div>

<div class="chart-section" data-needs="project" hidden>

## Who also edits in English?

```js
const both = together && !english ? alsoEnglish(together, wiki) : []
const lately = both.at(-1)
if (lately) display(html`<p class="finding">In ${lately.year}, ${percent(lately.share)} of the people who mostly edit in ${editionName(wiki)} also made five or more edits in English.</p>`)
if (both.length > 1) display(withExport(Plot.plot({
  width, height: 260, marginLeft: countAxis.marginLeft,
  x: {...yearAxis}, y: {grid: true, percent: true, zero: true, label: "Also made five or more edits in English (%)"},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(both, {x: "year", y: "share", stroke: "var(--to-english)", strokeWidth: 2}),
    Plot.tip(both, Plot.pointerX({x: "year", y: "share", title: d => `${d.year}\n${percent(d.share)}: ${fmtNum(d.also)} of ${fmtNum(d.people)} people`})),
  ],
}), both, "also_in_english"))
else if (together) display(html`<p class="note">${english ? "This is the English edition. Choose another language to see how many of its people also write in English." : "Too few people to tell."}</p>`)
```

</div>

<div class="chart-section" data-needs="project" hidden>

## How many people is that, counted once?

```js
const once = together ? countedOnce(together, scope, LEAST[level]).filter(d => d.people != null) : []
const newest = once.at(-1)
if (newest) display(html`<p class="finding">Adding up every language of ${project.name} gives ${fmtNum(newest.sum)} active people. They are ${fmtNum(newest.people)} different people: ${fmtNum(newest.several)} were active in several languages.</p>`)
if (once.length) display(withExport(Plot.plot({
  width, height: 300, marginLeft: countAxis.marginLeft,
  color: {legend: true, domain: ["Sum of all languages", "Different people"], range: ["var(--gone)", "var(--step-3)"]},
  x: {type: "utc", label: null}, y: {...countAxis.y, zero: true, label: "People in a month"},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(once, {x: "date", y: "sum", stroke: () => "Sum of all languages", strokeWidth: 1.5}),
    Plot.lineY(once, {x: "date", y: "people", stroke: () => "Different people", strokeWidth: 2}),
    Plot.tip(once, Plot.pointerX({x: "date", y: "sum", title: d => `${d3.utcFormat("%B %Y")(d.date)}\nSum: ${fmtNum(d.sum)}\nDifferent people: ${fmtNum(d.people)}\nIn several languages: ${fmtNum(d.several)}`})),
  ],
}), once.map(d => ({...d, date: d.date.toISOString().slice(0, 7)})), "people_counted_once"))
else display(html`<p class="note">Too few people are active in several languages to publish the number.</p>`)
```

</div>

<details>
<summary>What the data counts</summary>

People are registered accounts. Bots, temporary accounts and visitors without an account are left out, and so are edits on pages that were deleted later. An account that works in several languages is recognised by its shared login; the few old accounts without one count as separate people.

Groups of fewer than 25 people are withheld when people are followed from one time to another or from one language to another. Where one number could be worked out from the others, more are withheld. Numbers for small languages therefore have large gaps. How many people were active in a month is shown in full.

Someone who only reads another language, or edits it without logging in, does not appear as moving there.

</details>
