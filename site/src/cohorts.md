---
title: Editor Cohorts
---

# Editor Cohorts

<div class="page-intro">

See how Wikipedia's editor population is distributed by the year editors made their first edit. Where available, the activity filter uses each edition's latest published calendar year (year to date when that year is still in progress). With every bucket selected, the distribution includes all registered editors.

</div>

<div class="cohort-overview">

```js
import {fmtNum, parseDefaultsMeta} from "./components/filters.js"
import {COHORT_ACTIVITY_TIERS, allEditorCohortDistribution, summarizeCohortActivity, editionCohorts, retentionGrid} from "./components/cohorts.js"
import {createCohortFilterBar} from "./components/cohort-filters.js"
import {withExport, pageExportBar} from "./components/exports.js"

const [meta, editions] = await Promise.all([
  FileAttachment("data/meta_labor.json").json(),
  FileAttachment("cohort-data.json").json(),
])
const {wikis, defaultWiki, maxMonth} = parseDefaultsMeta(meta)
const controls = createCohortFilterBar({wikis, defaultWiki})
display(controls.container)
```

```js
const wiki = Generators.input(controls.wikiInput)
```

```js
const activityTiers = Generators.input(controls.tierInput)
```

```js
const {cohortData, cohortActivityData} = editionCohorts(editions, wiki)
const activityAvailable = cohortActivityData.length > 0
const allPopulationCohorts = allEditorCohortDistribution(cohortData)
const hasHistoricalPopulation = allPopulationCohorts.length > 0
const allPopulationEditors = allPopulationCohorts.reduce((total, row) => total + row.editors, 0)
```

```js
const cohortSummary = summarizeCohortActivity(cohortActivityData, activityTiers)
const emptySelection = activityTiers.length === 0
const allSelected = activityTiers.length === COHORT_ACTIVITY_TIERS.length
const cohortDistribution = activityAvailable
  ? cohortSummary.cohorts
  : allSelected ? allPopulationCohorts : []
const distributionEditors = activityAvailable
  ? cohortSummary.editors
  : allSelected ? allPopulationEditors : 0
const droppedEditors = activityAvailable ? cohortSummary.dropped_editors : 0
const allDistributionEditors = activityAvailable ? cohortSummary.all_editors : allPopulationEditors
const activityYear = cohortSummary.activity_year ?? maxMonth?.slice(0, 4) ?? "latest available"
const visibleCohorts = cohortDistribution.filter(row => row.editors > 0)
const cohortSummaryMarkup = visibleCohorts.length > 0
  ? html`<div class="kpi-row">
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(distributionEditors)}</div>
    <div class="kpi-label">${activityAvailable ? "Editors in selected buckets" : "Registered editors"}</div>
    <div class="kpi-sub">${activityAvailable ? `${activityYear} activity` : "All buckets selected · historical count"}</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(droppedEditors)}</div>
    <div class="kpi-label">Dropped by filter</div>
    <div class="kpi-sub">${fmtNum(allDistributionEditors)} editors in all buckets</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${visibleCohorts.length}</div>
    <div class="kpi-label">First-edit cohorts shown</div>
    <div class="kpi-sub">Share is of selected editors</div>
  </div>
</div>`
  : emptySelection ? html`<p role="status">Choose at least one edit bucket or select all to show every registered editor.</p>`
  : activityAvailable ? html`<p>No editors match the selected buckets for ${wiki}.</p>` : null
```

```js
visibleCohorts.length > 0 ? pageExportBar([
  {name: activityAvailable ? "cohort_activity_distribution" : "cohort_population_distribution", data: visibleCohorts},
  {name: activityAvailable ? "cohort_activity_dropped" : "cohort_population_dropped", data: cohortDistribution.map(row => ({
    cohort_year: row.cohort_year,
    all_editors: row.all_editors,
    selected_editors: row.editors,
    dropped_editors: row.dropped_editors,
  }))},
]) : null
```

${!activityAvailable && !emptySelection ? html`<div class="note activity-pending" role="status">${!hasHistoricalPopulation ? "No cohort data is available for this edition." : allSelected ? "Showing all registered editors. Annual edit counts are pending for " + wiki + "." : "Annual edit counts for " + wiki + " are pending. Select all to see the full population."}</div>` : null}

${cohortSummaryMarkup}

</div>

<div class="chart-section">

## Current-Year Cohort Distribution

```js
activityAvailable
  ? html`<div class="note">Activity buckets count edits in ${activityYear} for ${wiki}. The year may be partial while new monthly data is being published. “0 edits” includes registered editors who did not edit in that year. With every bucket selected, the chart includes the full registered editor population. Selecting a subset drops everyone in other buckets, including “0 edits”.</div>`
  : null
```

```js
visibleCohorts.length > 0 ? withExport(Plot.plot({
  width: Math.min(width, 1000),
  height: 390,
  marginBottom: 55,
  x: {label: "Year of first edit", tickRotate: -45, type: "band"},
  y: {label: activityAvailable ? "Editors in selected buckets" : "Registered editors", grid: true},
  marks: [
    Plot.barY(visibleCohorts, {x: "cohort_year", y: "editors", fill: "#2674a6"}),
    Plot.tip(visibleCohorts, Plot.pointerX({
      x: "cohort_year",
      y: "editors",
      title: d => `${d.cohort_year}\nEditors: ${fmtNum(d.editors)}\nShare: ${(d.share * 100).toFixed(1)}%\nDropped: ${fmtNum(d.dropped_editors)}`,
    })),
  ],
}), visibleCohorts, activityAvailable ? "current_year_cohort_distribution" : "cohort_population_distribution") : null
```

```js
distributionEditors > 0 ? Inputs.table(visibleCohorts.map(row => ({
  cohort: row.cohort_year,
  editors: row.editors,
  share: `${(row.share * 100).toFixed(1)}%`,
  dropped: row.dropped_editors,
  all: row.all_editors,
})), {
  header: {cohort: "First-edit year", editors: "Selected editors", share: "Share of selected", dropped: "Dropped", all: "All editors"},
  sort: "cohort",
}) : null
```

<details class="methodology">
<summary>How is this calculated?</summary>

Each registered editor is assigned to their first observed editing year. Their activity tier is based on the number of edits in the latest observed calendar year for that edition. Editors whose last observed edit is earlier than that year are assigned to “0 edits”. The first chart column counts selected editors in each first-edit cohort; the share is that cohort's fraction of the selected population. “Dropped” is the cohort population minus editors in selected buckets.

</details>
</div>

<div class="chart-section">

## Historical Cohort Retention (all edit counts)

```js
const retentionInput = Inputs.radio(new Map([
  ["Calendar year", "calendar"],
  ["Years since first edit", "age"],
]), {
  label: "Compare by",
  value: new URLSearchParams(location.search).get("retention") === "age" ? "age" : "calendar",
})
retentionInput.classList.add("retention-mode")
retentionInput.addEventListener("input", () => {
  const url = new URL(location.href)
  if (retentionInput.value === "age") url.searchParams.set("retention", "age")
  else url.searchParams.delete("retention")
  history.replaceState(history.state, "", url)
})
const retentionMode = view(retentionInput)
```

```js
const byAge = retentionMode === "age"
const explanation = byAge
  ? "Year 1 is the calendar year after the first edit. For example, Year 2 compares the 2020 cohort in 2022 with the 2021 cohort in 2023."
  : "Each column shows the same calendar year across cohorts."
display(html`<div class="note">${explanation} Each row starts with the original cohort size (n). Percentages count editors whose last edit was in the indicated year or later. Gray cells with * show partial data. Blank cells have no observation. Edit buckets above do not affect this chart.</div>`)
```

```js
const latestYear = d3.max(cohortData, d => d.year)
const heatmap = cohortData
  .filter(d => d.year >= d.cohort_year && d.initial_editors > 0)
  .map(d => ({
    ...d,
    retention: d.survived_editors / d.initial_editors,
    years_since: parseInt(d.year) - parseInt(d.cohort_year),
    is_partial: d.year === latestYear,
  }))

const cohortSizes = Array.from(d3.rollup(heatmap, v => v[0].initial_editors, d => d.cohort_year))
  .map(([cohort_year, n]) => ({cohort_year, year: "n=", initial_editors: n}))
```

```js
const {cells, column, domain} = retentionGrid(heatmap, byAge)
const complete = cells.filter(d => !d.is_partial)
const partial = cells.filter(d => d.is_partial)
const percent = d => d.retention > 0 && d.retention < 0.01 ? "<1%" : Math.round(d.retention * 100) + "%"
const axis = byAge
  ? {label: "Years since first edit", tickFormat: d => d === "n=" ? d : "Year " + d, tickRotate: -55, type: "band", domain}
  : {label: "Activity year", tickRotate: -45, type: "band", domain}
```

<div class="retention-grid">

```js
cells.length ? withExport(Plot.plot({
  width: Math.max(Math.min(width, 950), domain.length * 38 + 86),
  height: Math.max(300, cohortSizes.length * 21 + 100),
  padding: 0,
  marginLeft: 52,
  marginBottom: 76,
  marginRight: 20,
  color: {
    scheme: "YlOrRd",
    reverse: true,
    domain: [0, 1],
    label: "Survival rate",
    legend: true,
  },
  x: axis,
  y: {label: "Cohort year", type: "band"},
  marks: [
    Plot.cell(complete, {x: column, y: "cohort_year", fill: "retention", inset: 0.5}),
    Plot.cell(partial, {x: column, y: "cohort_year", fill: "#ddd", inset: 0.5}),
    Plot.cell(cohortSizes, {x: "year", y: "cohort_year", fill: "#f5f5f5", inset: 0.5}),
    Plot.text(complete, {
      x: column, y: "cohort_year",
      text: percent,
      fontSize: 10,
      fill: d => d.retention > 0.5 ? "black" : "white",
    }),
    Plot.text(partial, {
      x: column, y: "cohort_year",
      text: d => percent(d) + "*",
      fontSize: 10,
      fill: "#444",
    }),
    Plot.text(cohortSizes, {
      x: "year", y: "cohort_year",
      text: d => fmtNum(d.initial_editors),
      title: d => d.initial_editors.toLocaleString() + " editors",
      fontSize: 10,
      fontWeight: "bold",
      fill: "black",
    }),
  ],
}), cells, byAge ? "cohort_retention_by_age" : "cohort_retention")
  : html`<p>No retention observations yet for this view.</p>`
```

</div>

<details class="methodology">
<summary>How is this calculated?</summary>

`Survival(cohort, year) = Editors with last_edit ≥ year / Initial Cohort Size × 100%`

Each editor is assigned to the cohort of their first edit year. “Survived to year Y” means their last edit was in year Y or later. This historical retention view uses the full registered-editor population; the current-year activity filter above does not alter it.

</details>
</div>

<div class="chart-section">

### Survival Summary

```js
const summaryYear = Array.from(new Set(cohortData.map(d => d.year))).sort().slice(-2)[0]
const survivalSummary = heatmap
  .filter(d => d.year === summaryYear && d.cohort_year <= summaryYear)
  .sort((a, b) => d3.ascending(a.cohort_year, b.cohort_year))
```

```js
survivalSummary.length > 0 ? Inputs.table(survivalSummary.map(d => ({
  cohort: d.cohort_year,
  initial: d.initial_editors,
  current: d.survived_editors,
  survival: (d.retention * 100).toFixed(1) + "%",
  years: d.years_since,
})), {
  header: {cohort: "Cohort", initial: "Initial size", current: `Survived to ${summaryYear}`, survival: "Survival rate", years: "Years"},
  sort: "cohort",
}) : html`<p>No survival data available.</p>`
```

</div>
