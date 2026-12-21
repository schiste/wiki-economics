---
title: Edit Variation
---

# Edit Variation

<div class="page-intro">

Articles are ranked by the increase in edits from one week to the next. Select a title to read the article on Wikipedia.

</div>

```js
import * as Inputs from "npm:@observablehq/inputs"
import {compactFilters} from "./components/filter-summary.js"
import {html} from "npm:htl@1.0.0"
import {pageExportBar} from "./components/exports.js"
import {editionName, fmtNum, createWikiPicker} from "./components/filters.js"
import {detailWikis} from "./components/wiki-scope.js"

const defaults = await FileAttachment("data/defaults_edit_variation.json").json()
const wikis = detailWikis((defaults.wikis ?? []).map(d => d.wiki))
const defaultWiki = wikis.includes(defaults.defaultWiki) ? defaults.defaultWiki : wikis[0]
const wikiInput = createWikiPicker(wikis, defaultWiki)
```

```js
const wiki = Generators.input(wikiInput)
const surgeYear = Generators.input(yearInput)
```

```js
const selected = (defaults.byWiki ?? []).find(d => d.wiki === wiki) ?? {summary: [], topVariation: []}
const summary = selected.summary?.[0] ?? {rows: null, min_week: "—", max_week: "—"}
const rankedSurges = selected.topVariation ?? []
```

```js
const allSurgeYears = [...new Set((defaults.byWiki ?? []).flatMap(d =>
  (d.topVariation ?? []).map(row => row.week_start.slice(0, 4))
))].sort().reverse()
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
function articleUrl(wiki, title) {
  const language = wiki.endsWith("wiki") ? wiki.slice(0, -4) : wiki
  return `https://${language}.wikipedia.org/wiki/${encodeURIComponent(title)}`
}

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

Coverage includes article pages only. A surge is measured against the immediately preceding week, which must contain at least one edit. The published shortlist contains the 20 largest absolute weekly gains across each edition’s entire history.

</div>

<div class="kpi-row">
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(summary.rows)}</div>
    <div class="kpi-label">Article-week observations</div>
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

## Which articles had the largest weekly surges?

<div class="note">

Rank reflects the absolute increase in edits across all published history. Filtering the shortlist by year hides its other rows and preserves the original ranks. It cannot discover additional surges outside the published top 20. The bars compare only the two observed weeks of each article.

</div>

```js
topVariationTable.length === 0
  ? html`<p role="status">No entries from the published shortlist match this selection. Choose All years to see the available ranked surges.</p>`
  : html`<div class="wide-table"><table>
  <thead>
    <tr>
      <th style="text-align:center">#</th>
      <th>Wiki</th>
      <th>Article</th>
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

The week starts on Monday. Article titles point to live Wikipedia pages, which may have changed since that week. Edit volume measures activity and does not establish consensus or article quality.

</details>

</div>
