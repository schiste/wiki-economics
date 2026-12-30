---
title: Roles
---

<link rel="stylesheet" href="./roles.css">

# Who holds the keys?

<div class="page-intro">

Some editors can do what others cannot: delete a page, block a person, see hidden data. Most wikis choose them themselves. This page follows how many there are, what they do with their tools, and how long they stay.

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
import {keyBoard} from "./components/key-board.js"
import {loadProjectFile} from "./components/project-files.js"
import {keyStates, monthName, openRoles, roleSeries} from "./components/role-history.js"
import {roleName} from "./components/role-names.js"
import {compareEditions, duration, keptCurves, roleList} from "./components/role-summaries.js"
import {arrivals, roleMoves, roleYears} from "./components/role-years.js"
import {roleTable} from "./components/role-table.js"

const {published} = await loadEditions()
const wikiInput = createWikiPicker(published, homeEdition(published))
display(compactFilters([wikiInput], id => editionName(id)))
```

```js
const wiki = Generators.input(wikiInput)
```

```js
const project = projectOf(wiki)
const reading = display(html`<p class="note" role="status">Reading the numbers of ${project.name}…</p>`)
const data = openRoles(await loadProjectFile("roles", project).finally(() => reading.remove()))
const known = Boolean(data?.editions[wiki])
const name = fullEditionName(wiki)
const states = known ? keyStates(data, wiki) : []
const years = known ? roleYears(data, wiki) : []
const whole = years.filter(d => d.complete)
const brass = "var(--key-used)"
const grey = "var(--key-silent)"
const yearAxis = {label: null, tickFormat: "d"}
```

```js
if (!known) display(html`<div class="note" role="status"><strong>${data ? `${name} has never had an administrator of its own.` : "Roles are not counted yet."}</strong> ${data ? "Volunteers from other wikis look after it. Choose another edition to see its roles." : "They appear here after the next monthly update."}</div>`)
```

```js
for (const part of document.querySelectorAll("[data-needs]")) part.hidden = part.dataset.needs === "edition" ? !known : !data
```

```js
if (states.length) display(keyBoard(states, name, {width, invalidation}))
```

<p class="note" data-needs="edition" hidden>Each key is an administrator. Tools here means deleting or restoring pages, blocking people and changing roles. Protecting pages and reading hidden data leave no trace in this source, so a resting key is not proof of idleness.</p>

<div class="chart-section" data-needs="edition" hidden>

## Every role, from the most trusted down

```js
if (known) display(roleTable(roleList(data, wiki), data.editions[wiki].active.at(-1)))
```

</div>

<div class="chart-section" data-needs="edition" hidden>

## Is there one administrator for ten active editors, or for a thousand?

```js
const roleInput = Inputs.select(known ? roleList(data, wiki).map(({role}) => role) : ["sysop"], {label: "Role", format: roleName, value: "sysop"})
const role = known ? view(roleInput) : "sysop"
```

```js
const series = known ? roleSeries(data, wiki, role) : []
const now = series.at(-1)
const peak = series.reduce((best, d) => d.people > (best?.people ?? 0) ? d : best, null)
if (now) display(html`<p class="role-finding">${roleName(role)}: ${fmtNum(now.people)} now, at most ${fmtNum(peak.people)} in ${peak.period.slice(0, 4)}. ${now.active_per_person == null ? "" : `That is one for every ${fmtNum(Math.round(now.active_per_person))} people who made five or more edits in the last month.`}</p>`)
```

```js
if (series.length) display(withExport(Plot.plot({
  width, height: 300, marginLeft: countAxis.marginLeft,
  x: {...yearAxis}, y: {...countAxis.y, label: `People with the role`, zero: true},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(series, {x: "year", y: "people", stroke: brass, strokeWidth: 2, curve: "step-after"}),
    Plot.tip(series, Plot.pointerX({x: "year", y: "people", title: d => `${d.period}\n${fmtNum(d.people)} people\n${fmtNum(d.edited)} of them edited that month`})),
  ],
}), series, "role_people"))
```

```js
const rated = series.filter(d => d.active_per_person != null)
if (rated.length) display(withExport(Plot.plot({
  width, height: 260, marginLeft: countAxis.marginLeft,
  x: {...yearAxis}, y: {...countAxis.y, label: "Active editors for each person with the role", zero: true},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(rated, {x: "year", y: "active_per_person", stroke: brass, strokeWidth: 2}),
    Plot.tip(rated, Plot.pointerX({x: "year", y: "active_per_person", title: d => `${d.period}\nOne for ${fmtNum(Math.round(d.active_per_person))} active editors`})),
  ],
}), rated, "role_active_editors_per_person"))
```

</div>

<div class="chart-section" data-needs="edition" hidden>

## Are new administrators still arriving?

```js
const recent = whole.slice(-5)
if (recent.length) display(html`<p class="role-finding">${arrivals(recent)}</p>`)
const stepInput = Inputs.radio(new Map([["Per year", "year"], ["Per month", "month"]]), {label: "Show", value: "year"})
const step = known ? view(stepInput) : "year"
```

```js
const moves = known ? roleMoves(data, wiki, role, step) : []
const both = moves.flatMap(({start, gained, lost}) => [{start, change: "Got the role", people: gained}, {start, change: "Lost it", people: -lost}])
const when = d3.utcFormat(step === "year" ? "%Y" : "%B %Y")
if (moves.length) display(withExport(Plot.plot({
  width, height: 300, marginLeft: countAxis.marginLeft,
  color: {legend: true, domain: ["Got the role", "Lost it"], range: [brass, grey]},
  x: {type: "utc", label: null}, y: {grid: true, label: roleName(role), tickFormat: d => fmtNum(Math.abs(d))},
  marks: [
    Plot.rectY(both, {x: "start", y: "people", interval: step, fill: "change", inset: step === "year" ? 1 : 0}),
    Plot.ruleY([0]),
    Plot.tip(moves, Plot.pointerX({x: "start", y: "gained", title: d => `${when(d.start)}\nGot the role: ${fmtNum(d.gained)}\nLost it: ${fmtNum(d.lost)}`})),
  ],
}), moves.map(({start, ...people}) => ({period: start.toISOString().slice(0, step === "year" ? 4 : 7), ...people})), "roles_gained_and_lost"))
```

<p class="note">This chart follows the role chosen above.</p>

</div>

<div class="chart-section" data-needs="edition" hidden>

## How few people do half of the work?

```js
const busy = whole.filter(d => d.actions > 0)
const hands = busy.flatMap(d => [{year: d.year, who: "Did half of it", people: d.half_done_by, actions: d.actions}, {year: d.year, who: "Did any of it", people: d.admins_at_work, actions: d.actions}])
const latest = busy.at(-1)
if (latest) display(html`<p class="role-finding">In ${latest.year}, ${latest.admins_at_work === 1 ? "one person" : `${fmtNum(latest.admins_at_work)} people`} made ${fmtNum(latest.actions)} deletions, blocks and role changes.${latest.admins_at_work === 1 ? "" : ` ${fmtNum(latest.half_done_by)} of them did half.`}</p>`)
```

```js
if (hands.length) display(withExport(Plot.plot({
  width, height: 300, marginLeft: countAxis.marginLeft,
  color: {legend: true, domain: ["Did half of it", "Did any of it"], range: [brass, grey]},
  x: {...yearAxis}, y: {...countAxis.y, label: "Administrators", zero: true},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(hands, {x: "year", y: "people", stroke: "who", strokeWidth: 2}),
    Plot.tip(hands, Plot.pointer({x: "year", y: "people", title: d => `${d.year}\n${d.who}: ${fmtNum(d.people)}\nAll actions: ${fmtNum(d.actions)}`})),
  ],
}), busy, "administrator_work"))
```

</div>

<div class="chart-section" data-needs="edition" hidden>

## How much of the editing do administrators do themselves?

```js
const share = whole.filter(d => d.share_of_edits != null)
if (share.length) display(withExport(Plot.plot({
  width, height: 260, marginLeft: countAxis.marginLeft,
  x: {...yearAxis}, y: {grid: true, percent: true, zero: true, label: "Share of edits by registered people (%)"},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(share, {x: "year", y: "share_of_edits", stroke: brass, strokeWidth: 2}),
    Plot.tip(share, Plot.pointerX({x: "year", y: "share_of_edits", title: d => `${d.year}\n${(100 * d.share_of_edits).toFixed(1)}% of edits`})),
  ],
}), share, "administrator_share_of_edits"))
```

</div>

```js
display(data ? html`<h2 class="role-together">All of ${project.name} together</h2>` : "")
const waits = (data?.project.months_before ?? []).flatMap((wait, i) => wait ? [{year: 2001 + i, people: wait[0], quarter: wait[1], middle: wait[2], three_quarters: wait[3]}] : [])
const kept = data ? keptCurves(data.project) : []
const once = (data?.project.people ?? []).flatMap((people, i) => people?.[0] ? [{year: 2001 + i / 12, period: monthName(i), people: people[0], several: people[1]}] : [])
```

<div class="chart-section" data-needs="project" hidden>

## How long does it take to become an administrator?

```js
if (waits.length) display(html`<p class="role-finding">Half of those chosen in ${waits[0].year} had started editing there at most ${duration(waits[0].middle)} before. For ${waits.at(-1).year} it is ${duration(waits.at(-1).middle)}.</p>`)
else display(html`<p class="note">Too few people became administrators in any one year to say.</p>`)
```

```js
if (waits.length) display(withExport(Plot.plot({
  width, height: 320, marginLeft: countAxis.marginLeft,
  x: {...yearAxis}, y: {grid: true, zero: true, label: "Years from first edit to the role"},
  marks: [
    Plot.areaY(waits, {x: "year", y1: d => d.quarter / 12, y2: d => d.three_quarters / 12, fill: brass, fillOpacity: .2}),
    Plot.lineY(waits, {x: "year", y: d => d.middle / 12, stroke: brass, strokeWidth: 2}),
    Plot.ruleY([0]),
    Plot.tip(waits, Plot.pointerX({x: "year", y: d => d.middle / 12, title: d => `Chosen in ${d.year}: ${fmtNum(d.people)}\nHalf within ${duration(d.middle)}\nThe middle half: ${duration(d.quarter)} to ${duration(d.three_quarters)}`})),
  ],
}), waits, "months_to_become_administrator"))
```

</div>

<div class="chart-section" data-needs="project" hidden>

## How long do they keep the role?

```js
if (kept.length) display(withExport(Plot.plot({
  width, height: 340, marginLeft: countAxis.marginLeft,
  color: {legend: true, type: "linear", range: ["#8a8f98", "#c98a1c"], label: "Year they were chosen", tickFormat: "d", marginLeft: 16},
  x: {label: "Years later", tickFormat: "d"}, y: {grid: true, domain: [0, 100], label: "Still administrator (%)"},
  marks: [
    Plot.lineY(kept, {x: "after", y: "percent", z: "started", stroke: "started", strokeWidth: 1.75}),
    Plot.ruleY([0]),
    Plot.tip(kept, Plot.pointer({x: "after", y: "percent", title: d => d.percent == null ? null : `Chosen in ${d.started}: ${fmtNum(d.began)}\n${d.percent}% still administrator after ${d.after} ${d.after === 1 ? "year" : "years"}`, filter: d => d.percent != null})),
  ],
}), kept, "administrators_kept"))
else display(html`<p class="note">The groups are too small to follow.</p>`)
```

<p class="note">Gaps stand for fewer than 25 people who stayed or left.</p>

</div>

<div class="chart-section" data-needs="project" hidden>

## How many people is that, counted once?

```js
if (once.length) display(html`<p class="role-finding">${fmtNum(once.at(-1).people)} different people are administrators somewhere in ${project.name}. ${fmtNum(once.at(-1).several)} of them in more than one edition.</p>`)
else display(html`<p class="note">Too few people look after several editions to publish the total.</p>`)
```

```js
if (once.length) display(withExport(Plot.plot({
  width, height: 280, marginLeft: countAxis.marginLeft,
  x: {...yearAxis}, y: {...countAxis.y, zero: true, label: "People who are an administrator"},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(once, {x: "year", y: "people", stroke: brass, strokeWidth: 2}),
    Plot.tip(once, Plot.pointerX({x: "year", y: "people", title: d => `${d.period}\n${fmtNum(d.people)} people\n${fmtNum(d.several)} in several editions`})),
  ],
}), once, "administrators_counted_once"))
```

</div>

<div class="chart-section" data-needs="project" hidden>

## Which editions rest on the fewest shoulders?

```js
const compared = data ? compareEditions(data) : []
if (compared.length) display(withExport(Plot.plot({
  width, height: 420, marginLeft: countAxis.marginLeft, grid: true,
  x: {type: "log", label: "Active editors, five or more edits a month", tickFormat: "~s"},
  y: {type: "log", label: "Active editors for each administrator", tickFormat: "~s"},
  marks: [
    Plot.dot(compared, {x: "active_editors", y: "active_per_admin", r: 4, fill: d => d.wiki === wiki ? brass : grey, fillOpacity: d => d.wiki === wiki ? 1 : .45}),
    Plot.text(compared.filter(d => d.wiki === wiki), {x: "active_editors", y: "active_per_admin", text: d => editionName(d.wiki), dy: -12, fontWeight: 600}),
    Plot.tip(compared, Plot.pointer({x: "active_editors", y: "active_per_admin", title: d => `${editionName(d.wiki)}\n${fmtNum(d.admins)} administrators\n${fmtNum(Math.round(d.active_editors))} active editors\nOne for ${fmtNum(Math.round(d.active_per_admin))}`})),
  ],
}), compared, "administrators_by_edition"))
```

```js
if (compared.length) display(Inputs.table([...compared].sort((a, b) => b.active_per_admin - a.active_per_admin), {
  columns: ["wiki", "admins", "active_editors", "active_per_admin", "using_tools", "half_done_by"],
  header: {wiki: "Edition", admins: "Administrators", active_editors: "Active editors", active_per_admin: "Editors per administrator", using_tools: "Used tools in a month", half_done_by: "Do half of the work"},
  format: {wiki: editionName, active_editors: d => fmtNum(Math.round(d)), active_per_admin: d => fmtNum(Math.round(d)), using_tools: d => Math.round(100 * d) + "%"},
}))
```

</div>

<details>
<summary>What the data counts</summary>

A person has a role in a month if they held it at the end of that month. Roles given for a limited time end when they run out. Bots appear only as bots, and accounts of the software are left out.

The log of roles starts at the end of 2004. Administrators from before it count from January 2005 if they still hold the role. Those who had already left are missing, so the first two years are too low.

An active editor made five or more edits in the month. Counts of people followed from year to year or between editions are withheld below 25. Names are never part of this data.

</details>
