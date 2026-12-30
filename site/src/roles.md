---
title: Roles
---

<link rel="stylesheet" href="./roles.css">

# Who holds the keys?

<div class="page-intro">

Some editors can do what others cannot: delete a page, block a person, see hidden data. Most wikis choose them themselves. Choose a role and a period to follow the people who held it, month by month.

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
import {laterSelect} from "./components/later-select.js"
import {editionChanges, editionsByYear} from "./components/role-editions.js"
import {monthName, monthWords, openRoles, roleSeries} from "./components/role-history.js"
import {keyStates, roleStates} from "./components/role-states.js"
import {roleName} from "./components/role-names.js"
import {roleStory, rolesInPeriod, yearsBetween} from "./components/role-periods.js"
import {duration, keptCurves, roleList} from "./components/role-summaries.js"
import {arrivals, roleMoves, roleYears} from "./components/role-years.js"
import {roleTable} from "./components/role-table.js"

const {published} = await loadEditions()
const wikiInput = createWikiPicker(published, homeEdition(published))
const roleInput = laterSelect("Role", "role", roleName)
const fromInput = laterSelect("From", "from")
const toInput = laterSelect("To", "to")
display(compactFilters([wikiInput, roleInput, fromInput, toInput], (id, role, from, to) => [editionName(id), role && roleName(role), [...new Set([from, to])].sort().join(" to ")].filter(Boolean).join(" · ")))
```

```js
const wiki = Generators.input(wikiInput)
const role = Generators.input(roleInput)
const from = Generators.input(fromInput)
const to = Generators.input(toInput)
```

```js
const project = projectOf(wiki)
const reading = display(html`<p class="note" role="status">Reading the numbers of ${project.name}…</p>`)
const data = openRoles(await loadProjectFile("roles", project).finally(() => reading.remove()))
const known = Boolean(data?.editions[wiki])
const name = fullEditionName(wiki)
const brass = "var(--key-used)"
const grey = "var(--key-silent)"
```

```js
if (known) {
  const held = roleList(data, wiki)
  const firstYear = 2001 + Math.floor(Math.min(...held.map(({held}) => held.findIndex(people => people > 0))) / 12)
  const years = d3.range(firstYear, Number(data.snapshot.slice(0, 4)) + 1)
  roleInput.offer(held.map(({role}) => role), "sysop")
  // The log starts at the end of 2004 and misses people at first, so the page opens after that.
  fromInput.offer(years, Math.min(years.at(-1), Math.max(firstYear, 2006)))
  toInput.offer(years, years.at(-1))
}
```

```js
const period = yearsBetween(from, to, data?.months)
const inPeriod = month => period.has(month.date.getUTCFullYear())
const yearAxis = {label: null, tickFormat: "d", ticks: Math.max(1, Math.min(width / 80, period.to - period.from))}
const states = known ? keyStates(data, wiki).filter(({period: month}) => period.has(Number(month.slice(0, 4)))) : []
const years = known ? roleYears(data, wiki).filter(({year}) => period.has(year)) : []
const whole = years.filter(d => d.complete)
const heldThen = known ? roleSeries(data, wiki, role).filter(inPeriod) : []
const series = heldThen.some(({people}) => people > 0) ? heldThen : []
```

```js
if (!known) display(html`<div class="note" role="status"><strong>${data ? `${name} has never had an administrator of its own.` : "Roles are not counted yet."}</strong> ${data ? "Volunteers from other wikis look after it. Choose another edition to see its roles." : "They appear here after the next monthly update."}</div>`)
for (const part of document.querySelectorAll("[data-needs]")) part.hidden = part.dataset.needs === "edition" ? !known : !data
```

<div class="chart-section" id="role" data-needs="edition" hidden>

## How many people hold the role?

```js
if (series.length) display(html`<p class="role-story"><strong>${roleName(role)}</strong> of ${name}: ${roleStory(series)}</p>`)
else if (known && role) display(html`<p class="note" role="status">Nobody held this role (${roleName(role)}) between ${period.from} and ${period.to}. Choose a longer period or another role.</p>`)
const measureInput = Inputs.radio(new Map([["People", "people"], ["Share", "share"]]), {label: "Show", value: "people"})
const measure = known ? view(measureInput) : "people"
```

```js
const parts = roleStates(data, wiki, role, series)
const kinds = role === "sysop" ? ["Used the tools", "Edited", "Did not edit"] : ["Edited", "Did not edit"]
const tints = {"Used the tools": "var(--key-used)", Edited: "var(--key-edited)", "Did not edit": "var(--key-away)"}
const count = new Map(parts.map(d => [d.period + d.state, d.people]))
if (series.length) display(withExport(Plot.plot({
  width, height: 340, marginLeft: countAxis.marginLeft,
  color: {legend: true, domain: kinds, range: kinds.map(kind => tints[kind])},
  x: {type: "utc", label: null}, y: measure === "share" ? {grid: true, percent: true, label: "Share of the people with the role (%)"} : {...countAxis.y, label: "People with the role"},
  marks: [
    Plot.areaY(parts, {x: "date", y: measure, z: "state", fill: "state", order: kinds, curve: "step"}),
    Plot.ruleY([0]),
    Plot.tip(series, Plot.pointerX({x: "date", y: measure === "share" ? () => 1 : "people", title: d => [monthWords(d.period), `${fmtNum(d.people)} people`, ...kinds.map(kind => `${kind}: ${fmtNum(count.get(d.period + kind))}`)].join("\n")})),
  ],
}), series.map(({period, people, edited, active_editors}) => ({period, people, edited, active_editors})), "role_people"))
```

<p class="note">Each month shows who held the role at its end. “Used the tools” is known for administrators only: deleting or restoring pages, blocking people and changing roles.</p>

</div>

<div class="chart-section" data-needs="edition" hidden>

## Who got the role, and who lost it?

```js
const stepInput = Inputs.radio(new Map([["Per year", "year"], ["Per month", "month"]]), {label: "Show", value: "year"})
const step = known ? view(stepInput) : "year"
```

```js
const moves = known ? roleMoves(data, wiki, role, step).filter(({start}) => period.has(start.getUTCFullYear())) : []
const both = moves.flatMap(({start, gained, lost}) => [{start, change: "Got the role", people: gained}, {start, change: "Lost it", people: -lost}])
const when = d3.utcFormat(step === "year" ? "%Y" : "%B %Y")
const recent = whole.slice(-5)
if (role === "sysop" && recent.some(({gained, lost}) => gained || lost)) display(html`<p class="role-finding">${arrivals(recent)}</p>`)
const moved = moves.some(({gained, lost}) => gained || lost)
if (known && !moved) display(html`<p class="note">Nobody got or lost this role in the period.</p>`)
if (moved) display(withExport(Plot.plot({
  width, height: 300, marginLeft: countAxis.marginLeft,
  color: {legend: true, domain: ["Got the role", "Lost it"], range: [brass, grey]},
  x: {type: "utc", label: null}, y: {grid: true, label: "People", tickFormat: d => fmtNum(Math.abs(d))},
  marks: [
    Plot.rectY(both, {x: "start", y: "people", interval: step, fill: "change", inset: step === "year" ? 1 : 0}),
    Plot.ruleY([0]),
    Plot.tip(moves, Plot.pointerX({x: "start", y: "gained", title: d => `${when(d.start)}\nGot the role: ${fmtNum(d.gained)}\nLost it: ${fmtNum(d.lost)}`})),
  ],
}), moves.map(({start, ...people}) => ({period: start.toISOString().slice(0, step === "year" ? 4 : 7), ...people})), "roles_gained_and_lost"))
```

</div>

<div class="chart-section" data-needs="edition" hidden>

## How many active editors are there for each of them?

```js
const rated = series.filter(d => d.active_per_person != null)
const each = d => fmtNum(d.active_per_person < 10 ? Number(d.active_per_person.toFixed(1)) : Math.round(d.active_per_person))
if (rated.length) display(html`<p class="role-finding">One for every ${each(rated.at(-1))} in ${monthWords(rated.at(-1).period)}. In ${monthWords(rated[0].period)} it was one for every ${each(rated[0])}.</p>`)
if (rated.length) display(withExport(Plot.plot({
  width, height: 260, marginLeft: countAxis.marginLeft,
  x: {type: "utc", label: null}, y: {...countAxis.y, label: "Active editors for each person with the role", zero: true},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(rated, {x: "date", y: "active_per_person", stroke: brass, strokeWidth: 2}),
    Plot.tip(rated, Plot.pointerX({x: "date", y: "active_per_person", title: d => `${monthWords(d.period)}\nOne for ${each(d)} active editors`})),
  ],
}), rated.map(({period, active_editors, people, active_per_person}) => ({period, active_editors, people, active_per_person})), "role_active_editors_per_person"))
```

</div>

<div class="chart-section" data-needs="edition" hidden>

## Every role, month by month

<p class="note">Move over the lines, or press Play, to see all roles in the same month. Choose a role to open it above.</p>

```js
const all = known && period.end > period.start ? rolesInPeriod(data, wiki, period) : []
const openRole = chosen => { roleInput.choose(chosen); document.querySelector("#role").scrollIntoView({behavior: "smooth"}) }
if (all.length) display(roleTable(all, d3.range(period.start, period.end).map(monthName), {selected: role, open: openRole, invalidation}))
```

</div>

```js
if (known) display(html`<h2 class="role-together">What administrators do with their keys</h2>`)
```

<div class="chart-section" data-needs="edition" hidden>

```js
if (states.length) display(keyBoard(states, name, {width, invalidation}))
```

<p class="note">Each key is an administrator. Protecting pages and reading hidden data leave no trace in this source, so a resting key is not proof of idleness.</p>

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
const seasoned = years.filter(d => d.months_since_first_edit != null)
```

<div class="chart-section" data-needs="edition" hidden>

## How long have administrators been around?

```js
if (seasoned.length) display(html`<p class="role-finding">Half of the administrators of ${seasoned.at(-1).year} made their first edit there at least ${duration(seasoned.at(-1).months_since_first_edit)} before. In ${seasoned[0].year} it was ${duration(seasoned[0].months_since_first_edit)}.</p>`)
if (seasoned.length) display(withExport(Plot.plot({
  width, height: 260, marginLeft: countAxis.marginLeft,
  x: {...yearAxis}, y: {grid: true, zero: true, label: "Years since the first edit"},
  marks: [
    Plot.ruleY([0]),
    Plot.lineY(seasoned, {x: "year", y: d => d.months_since_first_edit / 12, stroke: brass, strokeWidth: 2, marker: "dot"}),
    Plot.tip(seasoned, Plot.pointerX({x: "year", y: d => d.months_since_first_edit / 12, title: d => `${d.year}\nHalf started at least ${duration(d.months_since_first_edit)} before`})),
  ],
}), seasoned.map(({year, months_since_first_edit}) => ({year, months_since_first_edit})), "administrator_experience"))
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
const byYear = data && role ? editionsByYear(data, role, period) : []
const changes = editionChanges(byYear)
const largest = new Set([wiki, ...changes.slice(0, 40).map(d => d.wiki)])
const lines = byYear.filter(d => largest.has(d.wiki))
const known40 = lines.filter(d => d.active_per_person != null)
const ends = changes.filter(d => largest.has(d.wiki))
if (changes.length) display(html`<p class="role-finding">${roleName(role)} in the ${Math.min(40, changes.length)} largest editions, year by year. A higher line means more active editors for each of them.</p>`)
else if (data) display(html`<p class="note">No edition is large enough to compare this role in this period.</p>`)
if (changes.length) display(withExport(Plot.plot({
  width, height: 440, marginLeft: countAxis.marginLeft, marginRight: 90,
  x: {...yearAxis}, y: {type: "log", grid: true, label: "Active editors for each person with the role", tickFormat: "~s"},
  marks: [
    Plot.lineY(lines, {x: "year", y: "active_per_person", z: "wiki", stroke: grey, strokeOpacity: .35, strokeWidth: 1}),
    Plot.lineY(lines.filter(d => d.wiki === wiki), {x: "year", y: "active_per_person", stroke: brass, strokeWidth: 2.5, marker: "dot"}),
    Plot.text(ends.filter(d => d.wiki === wiki), {x: () => byYear.at(-1).year, y: "editors_each_now", text: d => editionName(d.wiki), dx: 8, textAnchor: "start", fontWeight: 600}),
    Plot.tip(known40, Plot.pointer({x: "year", y: "active_per_person", title: d => `${editionName(d.wiki)}, ${d.year}\n${fmtNum(Number(d.people.toFixed(d.people < 10 ? 1 : 0)))} people with the role\n${fmtNum(Math.round(d.active_editors))} active editors\nOne for ${fmtNum(Number(d.active_per_person.toFixed(1)))}`})),
  ],
}), known40, "role_by_edition_and_year"))
```

```js
if (changes.length) display(Inputs.table(changes, {
  columns: ["wiki", "active_editors", "people_then", "people_now", "editors_each_then", "editors_each_now", "since"],
  header: {wiki: "Edition", active_editors: "Active editors", people_then: "People, first year", people_now: "People, last year", editors_each_then: "Editors for each, first year", editors_each_now: "Editors for each, last year", since: "First year"},
  format: {wiki: editionName, active_editors: d => fmtNum(Math.round(d)), people_then: d => fmtNum(Math.round(d)), people_now: d => fmtNum(Math.round(d)), editors_each_then: d => fmtNum(Math.round(d)), editors_each_now: d => fmtNum(Math.round(d)), since: String},
}))
```

<p class="note">Every number is the average of a year. Years with fewer than ten active editors are left out.</p>

</div>

<details>
<summary>What the data counts</summary>

A person has a role in a month if they held it at the end of that month. Roles given for a limited time end when they run out. Bots appear only as bots, and accounts of the software are left out.

The log of roles starts at the end of 2004. Administrators from before it count from January 2005 if they still hold the role. Those who had already left are missing, so the first two years are too low. That is why the page opens in 2006; choose an earlier year to see them.

An active editor made five or more edits in the month. Counts of people followed from year to year or between editions are withheld below 25. Names are never part of this data.

</details>
