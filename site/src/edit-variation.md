---
title: Edit Variation
---

# Edit Variation

<div class="page-intro">

Pages are ranked by the increase in edits from one week to the next. Select a title to read the page on its wiki.

</div>

```js
import * as Inputs from "npm:@observablehq/inputs"
import {compactFilters} from "./components/filter-summary.js"
import {html} from "npm:htl@1.0.0"
import {pageExportBar} from "./components/exports.js"
import {editionName, fmtNum, createWikiPicker} from "./components/filters.js"
import {articleUrl} from "./components/article-url.js"
import {homeEdition, projectOf, rememberedEdition} from "./components/edition-home.js"
import {loadEditions} from "./components/edition-list.js"
import {contentName, contentNote} from "./components/namespace-labels.js"
import {loadProjectFile} from "./components/project-files.js"

const [{published}] = await Promise.all([loadEditions(), loadProjectFile("surges", projectOf(rememberedEdition()))])
const wikiInput = createWikiPicker(published, homeEdition(published))
```

```js
const wiki = Generators.input(wikiInput)
const surgeYear = Generators.input(yearInput)
```

```js
const defaults = await loadProjectFile("surges", projectOf(wiki))
```

```js
const selected = (defaults.byWiki ?? []).find(d => d.wiki === wiki) ?? {summary: [], topVariation: []}
const summary = selected.summary?.[0] ?? {rows: null, min_week: "—", max_week: "—"}
const rankedSurges = selected.topVariation ?? []
```

```js
const allSurgeYears = Array.from({length: new Date().getFullYear() - 2000}, (_, i) => String(2001 + i)).reverse()
```

```js
const requestedYear = new URLSearchParams(location.search).get("surgeYear")
const yearInput = Inputs.select(["all", ...allSurgeYears], {
  label: "Shortlist year",
  value: allSurgeYears.includes(requestedYear) ? requestedYear : "all",
  format: year => year === "all" ? "All years" : year,
})
yearInput.addEventListener("input", () => {
  const url = new URL(location.href)
  if (yearInput.value === "all") url.searchParams.delete("surgeYear")
  else url.searchParams.set("surgeYear", yearInput.value)
  history.replaceState(history.state, "", url)
})
display(compactFilters([wikiInput, yearInput], (id, year) =>
  editionName(id) + " · ranked edit surges · " + (year === "all" ? "all years" : year)))
```

```js
const topVariation = rankedSurges.filter(row => surgeYear === "all" || row.week_start.startsWith(surgeYear + "-"))
```

```js
if (topVariation.length) display(pageExportBar([{name: "edit_surges", data: topVariation}]))
```

```js
function displayTitle(title) {
  return title.replaceAll("_", " ")
}

function fmtPct(value) {
  if (value == null || Number.isNaN(value)) return "—"
  return `${(value * 100).toFixed(2)}%`
}

const topVariationTable = topVariation.map((row) => ({
  rank: rankedSurges.indexOf(row) + 1,
  wiki: row.wiki,
  articleLabel: displayTitle(row.page_title),
  articleUrl: articleUrl(row.wiki, row.page_title),
  week: `${row.week_start} to ${row.week_end}`,
  previous: row.previous_week_edits,
  edits: row.edits,
  change: `+${fmtNum(row.wow_change)}`,
  wow: fmtPct(row.wow_rate),
}))
```

<div class="note">

Coverage includes ${contentName(wiki)}s only. ${contentNote(wiki)} A surge is measured against the immediately preceding week, which must contain at least one edit. The published shortlist contains the 20 largest absolute weekly gains across each edition’s entire history.

</div>

<div class="kpi-row">
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(summary.rows)}</div>
    <div class="kpi-label">${contentName(wiki) === "article" ? "Article" : "Page"}-week observations</div>
    <div class="kpi-sub">${editionName(wiki)}</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${summary.min_week}</div>
    <div class="kpi-label">First Week</div>
    <div class="kpi-sub">all observed history</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${summary.max_week}</div>
    <div class="kpi-label">Latest Week</div>
    <div class="kpi-sub">all observed history</div>
  </div>
</div>

<div class="chart-section">

## Which pages had the largest weekly surges?

<div class="note">

Rank reflects the absolute increase in edits across all published history. Filtering the shortlist by year hides its other rows and preserves the original ranks. It cannot discover additional surges outside the published top 20. The bars compare only the two observed weeks of each page.

</div>

```js
topVariationTable.length === 0
  ? html`<p role="status">No entries from the published shortlist match this selection. Choose All years to see the available ranked surges.</p>`
  : html`<div class="wide-table"><table>
  <thead>
    <tr>
      <th style="text-align:center">#</th>
      <th>Wiki</th>
      <th>Page</th>
      <th style="text-align:center">Week</th>
      <th style="text-align:center">Previous Week</th>
      <th style="text-align:center">Edits</th>
      <th style="text-align:center">Edit increase</th>
      <th style="text-align:center">Growth rate</th>
    </tr>
  </thead>
  <tbody>
    ${topVariationTable.map(row => html`<tr>
      <td style="text-align:center">${row.rank}</td>
      <td>${editionName(row.wiki)}</td>
      <td><a href="${row.articleUrl}" target="_blank" rel="noopener noreferrer">${row.articleLabel}</a></td>
      <td style="text-align:center">${row.week}</td>
      <td style="text-align:center">
        ${fmtNum(row.previous)}<br>
        <meter aria-label="Previous week edits" min="0" max=${Math.max(row.previous, row.edits, 1)} value=${row.previous}></meter>
      </td>
      <td style="text-align:center">
        ${fmtNum(row.edits)}<br>
        <meter aria-label="Current week edits" min="0" max=${Math.max(row.previous, row.edits, 1)} value=${row.edits}></meter>
      </td>
      <td style="text-align:center">${row.change}</td>
      <td style="text-align:center">${row.wow}</td>
    </tr>`)}
  </tbody>
</table></div>`
```

<details class="methodology"><summary>How is this calculated?</summary>

`Edit increase = Edits this week − Edits in the preceding week`

`Growth rate = Edit increase / Edits in the preceding week × 100%`

The week starts on Monday. Titles point to live pages, which may have changed since that week. Edit volume measures activity and does not establish consensus or article quality.

</details>

</div>
