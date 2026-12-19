---
title: Editor Cohorts
---

# Editor Cohorts

<div class="page-intro">

See how Wikipedia's editor population is distributed by the year editors made their first edit. Where available, the activity filter uses each edition's latest published calendar year (year to date when that year is still in progress). With every bucket selected, the distribution includes all registered editors.

</div>

```js
import {aggregateCohorts, makeJsonLoader, makeRowsLoader, fmtNum, parseDefaultsMeta, startLoading, doneLoading, wikiMatches} from "./components/filters.js"
import {allEditorCohortDistribution, COHORT_ACTIVITY_TIERS, summarizeCohortActivity, usesDefaultCohortData} from "./components/cohorts.js"
import {createCohortFilterBar} from "./components/cohort-filters.js"
import {withExport, pageExportBar} from "./components/exports.js"

const meta = await FileAttachment("data/meta_labor.json").json()
const {wikis, defaultWiki, maxMonth} = parseDefaultsMeta(meta)
const loadDefaults = makeJsonLoader(FileAttachment("data/defaults_labor.json"))
const loadCohortRows = makeRowsLoader({
  cohorts: "labor_cohorts",
  activity: "labor_cohort_activity",
}, {optionalMetrics: ["labor_cohort_activity"]})
const loadCohortActivityRows = makeRowsLoader({
  activity: "labor_cohort_activity",
}, {optionalMetrics: ["labor_cohort_activity"]})
```

```js
const filters = view(createCohortFilterBar({wikis, defaultWiki}))
```

```js
const {wiki, activityTiers} = filters
const useDefaults = usesDefaultCohortData(wiki, meta.defaultWiki)
startLoading(useDefaults)
let cohortData, cohortActivityData
try {
  if (useDefaults) {
    const defaults = await loadDefaults()
    cohortData = defaults.cohorts
    cohortActivityData = defaults.cohortActivity ?? []
    if (cohortActivityData.length === 0) {
      const {activity} = await loadCohortActivityRows(wiki)
      cohortActivityData = activity.filter(row => wikiMatches(row, wiki))
    }
  } else {
    const {cohorts, activity} = await loadCohortRows(wiki)
    cohortData = aggregateCohorts(cohorts.filter(row => wikiMatches(row, wiki)))
    cohortActivityData = activity.filter(row => wikiMatches(row, wiki))
  }
} finally {
  doneLoading()
}
const cohortSummary = summarizeCohortActivity(cohortActivityData, activityTiers)
const activityAvailable = cohortActivityData.length > 0
const allBucketsSelected = COHORT_ACTIVITY_TIERS.every(tier => activityTiers.includes(tier))
const allPopulationCohorts = allEditorCohortDistribution(cohortData)
const hasHistoricalPopulation = allPopulationCohorts.length > 0
const allPopulationEditors = allPopulationCohorts.reduce((total, row) => total + row.editors, 0)
const cohortDistribution = activityAvailable
  ? cohortSummary.cohorts
  : allBucketsSelected && hasHistoricalPopulation ? allPopulationCohorts : []
const distributionEditors = activityAvailable
  ? cohortSummary.editors
  : allBucketsSelected && hasHistoricalPopulation ? allPopulationEditors : 0
const droppedEditors = activityAvailable ? cohortSummary.dropped_editors : 0
const allDistributionEditors = activityAvailable ? cohortSummary.all_editors : allPopulationEditors
const activityYear = cohortSummary.activity_year ?? maxMonth?.slice(0, 4) ?? "latest available"
const visibleCohorts = cohortDistribution.filter(row => row.editors > 0)
```

```js
pageExportBar([
  {name: activityAvailable ? "cohort_activity_distribution" : "cohort_population_distribution", data: visibleCohorts},
  {name: activityAvailable ? "cohort_activity_dropped" : "cohort_population_dropped", data: cohortDistribution.map(row => ({
    cohort_year: row.cohort_year,
    all_editors: row.all_editors,
    selected_editors: row.editors,
    dropped_editors: row.dropped_editors,
  }))},
])
```

${!activityAvailable ? html`<div class="note activity-pending" role="status"><strong>Current-year activity data is not available for ${wiki} yet.</strong> ${allBucketsSelected && hasHistoricalPopulation ? "The full population is shown from the historical cohort data; edit-count subsets will work when activity data is published." : allBucketsSelected ? "Historical cohort population data is also unavailable for this edition." : "Select all edit-count buckets to see the full population while this edition's activity data is processed and published."}</div>` : null}

${visibleCohorts.length > 0 ? html`<div class="kpi-row">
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
</div>` : activityAvailable ? html`<p>No editors match the selected buckets for ${wiki}.</p>` : null}

<div class="chart-section">

## Current-Year Cohort Distribution

${activityAvailable
  ? html`<div class="note">Activity buckets count edits in ${activityYear} for ${wiki}. The year may be partial while new monthly data is being published. “0 edits” includes registered editors who did not edit in that year. With every bucket selected, the chart includes the full registered editor population. Selecting a subset drops everyone in other buckets, including “0 edits”.</div>`
  : allBucketsSelected && hasHistoricalPopulation
    ? html`<div class="note">Activity counts for ${wiki} are pending. With every bucket selected, this chart shows all registered editors using the published historical cohort data. Edit-count subsets will apply once activity data is published.</div>`
    : allBucketsSelected
      ? html`<div class="note">Activity counts and historical cohort population data are not available for ${wiki} yet.</div>`
      : html`<div class="note">Current-year activity counts for ${wiki} are pending, so this bucket selection cannot be applied yet. Select all buckets to see the full registered-editor distribution.</div>`}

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
}), visibleCohorts, activityAvailable ? "current_year_cohort_distribution" : "cohort_population_distribution") : activityAvailable
  ? html`<p>No editors match the selected buckets for ${wiki}.</p>`
  : null
```

${distributionEditors > 0 ? Inputs.table(cohortDistribution.map(row => ({
  cohort: row.cohort_year,
  editors: row.editors,
  share: `${(row.share * 100).toFixed(1)}%`,
  dropped: row.dropped_editors,
  all: row.all_editors,
})), {
  header: {cohort: "First-edit year", editors: "Selected editors", share: "Share of selected", dropped: "Dropped", all: "All editors"},
  sort: "cohort",
}) : activityAvailable ? html`<p>No cohort activity data is available for ${wiki}.</p>` : null}

<details class="methodology">
<summary>How is this calculated?</summary>

Each registered editor is assigned to their first observed editing year. Their activity tier is based on the number of edits in the latest observed calendar year for that edition. Editors whose last observed edit is earlier than that year are assigned to “0 edits”. The first chart column counts selected editors in each first-edit cohort; the share is that cohort's fraction of the selected population. “Dropped” is the cohort population minus editors in selected buckets.

</details>
</div>

<div class="chart-section">

## Historical Cohort Retention

<div class="note"><a href="https://en.wikipedia.org/wiki/Survival_analysis">Survival</a> heatmap for registered editors. Each row is a cohort (year of first edit). Colors show what fraction of that cohort was still contributing in each subsequent year. The last column is partial data. The “n=” column shows initial cohort size; small cohorts can produce misleading stability.</div>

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
withExport(Plot.plot({
  width: Math.min(width, 900),
  height: Math.max(300, heatmap.filter(d => d.years_since === 0).length * 18 + 60),
  padding: 0,
  marginLeft: 60,
  marginBottom: 40,
  color: {
    scheme: "YlOrRd",
    reverse: true,
    domain: [0, 1],
    label: "Survival rate",
    legend: true,
  },
  x: {label: "Activity year", tickRotate: -45, type: "band"},
  y: {label: "Cohort year", type: "band"},
  marks: [
    Plot.cell(heatmap.filter(d => !d.is_partial), {x: "year", y: "cohort_year", fill: "retention", inset: 0.5}),
    Plot.cell(heatmap.filter(d => d.is_partial), {x: "year", y: "cohort_year", fill: "#ddd", inset: 0.5}),
    Plot.cell(cohortSizes, {x: "year", y: "cohort_year", fill: "#f5f5f5", inset: 0.5}),
    Plot.text(heatmap.filter(d => !d.is_partial), {
      x: "year", y: "cohort_year",
      text: d => d.retention >= 0.01 ? (d.retention * 100).toFixed(0) + "%" : "<1%",
      fontSize: 9,
      fill: d => d.retention > 0.5 ? "black" : "white",
    }),
    Plot.text(heatmap.filter(d => d.is_partial), {
      x: "year", y: "cohort_year",
      text: d => (d.retention * 100).toFixed(0) + "%*",
      fontSize: 9,
      fill: "#999",
    }),
    Plot.text(cohortSizes, {
      x: "year", y: "cohort_year",
      text: d => d.initial_editors.toLocaleString(),
      fontSize: 9,
      fontWeight: "bold",
      fill: "black",
    }),
  ],
}), heatmap, "cohort_retention")
```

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
