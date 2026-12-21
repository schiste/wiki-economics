---
title: Community Health
---

# Community Health

<div class="page-intro">

Follow new editors from their first edit to later milestones. The charts also show who contributes content and how often edits are reverted.

</div>

```js
import {queryGrouped, filterRows, filterActivityTiers, makeRowsLoader, makeJsonLoader, toPeriod, activityTierLabels, countAxis, fmtNum, fmtBytes, createFilterBar, isDefaultView, parseDefaultsMeta, startLoading, doneLoading, aggregateChurn, aggregateCohorts, aggregateFunnel, wikiMatches} from "./components/filters.js"
import {withExport, pageExportBar} from "./components/exports.js"
import {aggregateEditSurvival} from "./components/business-metrics.js"

const meta = await FileAttachment("data/meta_business.json").json()
const {wikis, nsByWiki, rangeByWiki, defaultWiki, maxMonth} = parseDefaultsMeta(meta)
const loadDefaults = makeJsonLoader(FileAttachment("data/defaults_business.json"))
```

```js
const filters = view(createFilterBar({
  wikis, nsByWiki, rangeByWiki, defaultWiki, maxMonth,
  showActivityTiers: true,
  extraInputs: [{key: "breakdown", input: Inputs.toggle({label: "Break down by user type", value: false})}]
}))
```

```js
const {wiki, userTypes, granularity, startPeriod, endPeriod, namespaces, breakdown, activityTiers} = filters
const hasActivityTierFilter = activityTiers.length !== activityTierLabels(granularity).length
```

<div class="note">Edit count buckets apply to community composition, output by tier, bytes per editor and bucket-level edit survival. Cohort and churn measures use registered editors across the full population. The discussion-to-revert ratio uses all relevant namespaces and the selected editor types. Chart notes describe their populations.</div>

```js
const loadBizRows = makeRowsLoader({
  labor: "labor_monthly",
  churn: "labor_churn",
  cohorts: "labor_cohorts",
  gdp: "gdp",
  tiers: "gdp_activity_tiers",
  funnel: "business_funnel",
})

const useDefaults = isDefaultView(filters, meta)
const useSurvivalDefaults = useDefaults && !breakdown && !hasActivityTierFilter
```

<!-- ── Data pipelines ─────────────────────────────────── -->

```js
// Churn data (registered editors only, pre-aggregated)
startLoading(useDefaults)
const startP = toPeriod(startPeriod, granularity)
const endP = toPeriod(endPeriod, granularity)
let churnData
try {
if (useDefaults) {
  const defaults = await loadDefaults()
  churnData = defaults.churn
} else {
  const {churn: churnRaw} = await loadBizRows(wiki, {startPeriod, endPeriod})
  churnData = aggregateChurn(churnRaw.filter(d => wikiMatches(d, wiki) && d.period_type === granularity && d.period >= startP && d.period <= endP))
}
} finally {
  doneLoading()
}
```

```js
// Activity tier data — respects user type filter
startLoading(useDefaults)
let tierAgg
try {
if (useDefaults) {
  const defaults = await loadDefaults()
  tierAgg = filterActivityTiers(defaults.tiers, activityTiers)
} else {
  const {tiers: tiersRaw} = await loadBizRows(wiki, {startPeriod, endPeriod})
  const tierFiltered = filterActivityTiers(tiersRaw
    .filter(d => wikiMatches(d, wiki) && userTypes.includes(d.user_type)
      && d.period_type === granularity && d.period_end >= startPeriod && d.period_start <= endPeriod), activityTiers)
  tierAgg = d3.rollups(tierFiltered, v => ({
    editors: d3.sum(v, d => d.editors),
    edits: d3.sum(v, d => d.total_edits),
    net_bytes: d3.sum(v, d => d.net_bytes),
    gross_bytes: d3.sum(v, d => d.gross_bytes),
    reverted_edits: d3.sum(v, d => d.reverted_edits),
  }), d => d.period, d => d.activity_tier)
    .flatMap(([period, tiers]) => tiers.map(([tier, vals]) => ({period, tier, ...vals})))
    .sort((a, b) => d3.ascending(a.period, b.period))
}
} finally {
  doneLoading()
}

const tierOrder = activityTierLabels(granularity)
const powerTier = tierOrder[tierOrder.length - 1]
```

```js
// GDP data — respects user type and namespace filters
startLoading(useSurvivalDefaults)
let survivalByPeriod, survivalByType, gdpRaw, survivalTierDataUnavailable = false
try {
if (useSurvivalDefaults) {
  const defaults = await loadDefaults()
  survivalByPeriod = aggregateEditSurvival(defaults.survival)
  survivalByType = survivalByPeriod
  gdpRaw = null
} else {
  const {gdp, tiers: tierRows} = await loadBizRows(wiki, {startPeriod, endPeriod})
  gdpRaw = gdp.filter(d => wikiMatches(d, wiki))

  if (hasActivityTierFilter) {
    const startP = toPeriod(startPeriod, granularity)
    const endP = toPeriod(endPeriod, granularity)
    const selectedTierRows = filterActivityTiers(tierRows.filter(d =>
      (!d.user_type || userTypes.includes(d.user_type))
      && d.period_type === granularity
      && (d.period_start != null
        ? d.period_end >= startPeriod && d.period_start <= endPeriod
        : d.period >= startP && d.period <= endP)
    ), activityTiers)
    survivalTierDataUnavailable = selectedTierRows.some(d =>
      d.reverted_edits == null || !Number.isFinite(Number(d.reverted_edits))
    )
    if (survivalTierDataUnavailable) {
      survivalByPeriod = []
      survivalByType = []
    } else if (breakdown) {
      survivalByType = aggregateEditSurvival(selectedTierRows, {breakdown: true})
      survivalByPeriod = aggregateEditSurvival(survivalByType)
    } else {
      survivalByPeriod = aggregateEditSurvival(selectedTierRows)
      survivalByType = survivalByPeriod
    }
  } else {
    const gdpFiltered = gdpRaw
      .filter(d => userTypes.includes(d.user_type) && namespaces.includes(d.page_namespace) && d.year_month >= startPeriod && d.year_month <= endPeriod)
      .map(d => ({...d, period: toPeriod(d.year_month, granularity)}))
    if (breakdown) {
      survivalByType = aggregateEditSurvival(gdpFiltered, {breakdown: true})
      survivalByPeriod = aggregateEditSurvival(survivalByType)
    } else {
      survivalByPeriod = aggregateEditSurvival(gdpFiltered)
      survivalByType = survivalByPeriod
    }
  }
}
} finally {
  doneLoading()
}
```

```js
// Controversial equilibrium: talk page edits vs content page reverts
const talkNs = [1, 3, 5, 7, 9, 11, 13, 15, 101, 829, 1729]
const contentNs = [0, 2, 4, 6, 8, 10, 12, 14, 100, 828, 1728]

startLoading(useDefaults)
let eqByPeriod
try {
if (useDefaults) {
  // defaults.equilibrium has per-period per-namespace aggregates
  const defaults = await loadDefaults()
  const eqGrouped = d3.rollups(defaults.equilibrium, v => {
    const talkEdits = d3.sum(v.filter(d => talkNs.includes(d.page_namespace)), d => d.total_edits)
    const contentReverts = d3.sum(v.filter(d => contentNs.includes(d.page_namespace)), d => d.reverted_edits)
    return {talk_edits: talkEdits, content_reverts: contentReverts, ratio: contentReverts > 0 ? talkEdits / contentReverts : null}
  }, d => d.period)
  eqByPeriod = eqGrouped
    .map(([period, v]) => ({period, ...v}))
    .filter(d => d.ratio != null)
    .sort((a, b) => d3.ascending(a.period, b.period))
} else {
  const gdpForEq = gdpRaw
    .filter(d => userTypes.includes(d.user_type) && d.year_month >= startPeriod && d.year_month <= endPeriod)
    .map(d => ({...d, period: toPeriod(d.year_month, granularity)}))
  eqByPeriod = d3.rollups(gdpForEq, v => {
    const talkEdits = d3.sum(v.filter(d => talkNs.includes(d.page_namespace)), d => d.total_edits)
    const contentReverts = d3.sum(v.filter(d => contentNs.includes(d.page_namespace)), d => d.reverted_edits)
    return {talk_edits: talkEdits, content_reverts: contentReverts, ratio: contentReverts > 0 ? talkEdits / contentReverts : null}
  }, d => d.period)
    .map(([period, v]) => ({period, ...v}))
    .filter(d => d.ratio != null)
    .sort((a, b) => d3.ascending(a.period, b.period))
}
} finally {
  doneLoading()
}
```

```js
// Cohort data for LTV
startLoading(useDefaults)
let cohortData, yearlyBytesPerEditor
try {
if (useDefaults) {
  const defaults = await loadDefaults()
  cohortData = defaults.cohorts
  yearlyBytesPerEditor = defaults.yearlyBytesPerEditor.map(d => ({
    year: d.year,
    bytesPerEditor: d.unique_editors > 0 ? d.net_bytes / d.unique_editors : 0
  }))
} else {
  const {cohorts, tiers: annualTiers} = await loadBizRows(wiki, {startPeriod, endPeriod})
  cohortData = aggregateCohorts(cohorts.filter(d => wikiMatches(d, wiki)))
  yearlyBytesPerEditor = d3.rollups(
    annualTiers.filter(d => wikiMatches(d, wiki) && d.user_type === "registered"
      && d.period_type === "year"),
    v => {
      const editors = d3.sum(v, d => d.editors)
      const bytes = d3.sum(v, d => d.net_bytes)
      return editors > 0 ? bytes / editors : 0
    },
    d => d.period
  ).map(([year, bytesPerEditor]) => ({year, bytesPerEditor}))
}
} finally {
  doneLoading()
}

// Estimated LTV per cohort: sum of (survival_rate x avg_bytes_per_editor) for each year
const yearStart = startPeriod.slice(0, 4)
const yearEnd = endPeriod.slice(0, 4)
const ltvObserved = cohortData.filter(d => d.year >= yearStart && d.year <= yearEnd)
const ltvByCohort = d3.groups(ltvObserved, d => d.cohort_year)
  .filter(([, rows]) => rows[0].initial_editors >= 10)
  .map(([cohort, rows]) => {
    let cumulativeBytes = 0
    for (const r of rows) {
      const survival = r.initial_editors > 0 ? r.survived_editors / r.initial_editors : 0
      const yearBpe = yearlyBytesPerEditor.find(y => y.year === r.year)
      if (yearBpe) cumulativeBytes += survival * yearBpe.bytesPerEditor
    }
    return {cohort, initial_editors: rows[0].initial_editors, ltv_bytes: cumulativeBytes}
  })
```

```js
// KPI computations — aggregated over entire filtered period
const lastObservedPeriod = toPeriod(rangeByWiki.get(wiki)?.mx ?? maxMonth, granularity)
const priorChurnPeriods = churnData.filter(d => d.period < lastObservedPeriod)
const avgChurnRate = d3.mean(priorChurnPeriods, d => d.departure_rate) ?? null
const totalEdits = d3.sum(survivalByPeriod, d => d.total_edits)
const totalReverted = d3.sum(survivalByPeriod, d => d.reverted_edits)
const overallSurvival = totalEdits > 0 ? (totalEdits - totalReverted) / totalEdits : null
const totalTalk = d3.sum(eqByPeriod, d => d.talk_edits)
const totalContentReverts = d3.sum(eqByPeriod, d => d.content_reverts)
const overallEqRatio = totalContentReverts > 0 ? totalTalk / totalContentReverts : null
const totalAllEditors = d3.sum(tierAgg, d => d.editors)
const totalPowerEditors = d3.sum(tierAgg.filter(d => d.tier === powerTier), d => d.editors)
const overallConversion = totalAllEditors > 0 && activityTiers.includes(powerTier) ? totalPowerEditors / totalAllEditors : null

const tickStep = Math.max(1, Math.floor(churnData.length / 20))
```

```js
pageExportBar([
  {name: "churn", data: churnData},
  {name: "activity_tiers", data: tierAgg},
  {name: "edit_survival", data: breakdown ? survivalByType : survivalByPeriod},
  {name: "equilibrium", data: eqByPeriod},
])
```

<div class="note">A departure is an editor’s last observed edit. The latest observed period is excluded from the average because future contributions are unknown. Earlier departures are also provisional.</div>

<!-- ── KPI Row ────────────────────────────────────────── -->

<div class="kpi-row">
  <div class="kpi-card">
    <div class="kpi-value">${avgChurnRate != null ? (avgChurnRate * 100).toFixed(1) + "%" : "—"}</div>
    <div class="kpi-label">Average observed departure rate</div>
    <div class="kpi-sub">Earlier periods only · registered editors</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${overallConversion == null ? "—" : (overallConversion * 100).toFixed(1) + "%"}</div>
    <div class="kpi-label">High-activity editor share</div>
    <div class="kpi-sub">${powerTier} · selected editor-periods</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${overallSurvival != null ? (overallSurvival * 100).toFixed(1) + "%" : "—"}</div>
    <div class="kpi-label">Edits without a recorded revert</div>
    <div class="kpi-sub">Selected period · ${hasActivityTierFilter ? "all namespaces" : "selected namespaces"}</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${overallEqRatio != null ? overallEqRatio.toFixed(1) : "—"}</div>
    <div class="kpi-label">Talk / Revert Ratio</div>
    <div class="kpi-sub">all relevant namespaces</div>
  </div>
</div>

<!-- ═══════════════════════════════════════════════════ -->
<!-- SaaS-Repurposed Metrics                            -->
<!-- ═══════════════════════════════════════════════════ -->

<div class="chart-section">

## Who makes up the community?

<div class="note">

How is the editing workforce distributed across activity levels? The five edit-count bands scale with the selected period: the power threshold is **${powerTier}**. The chart shows the number of active editors in each selected band across all namespaces. Changes can reflect shifts between bands, arrivals or departures.

</div>

```js
const funnelTick = Math.max(1, Math.floor(tierAgg.filter(d => d.tier === tierOrder[0]).length / 20))
```

```js
withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 400,
  color: {legend: true, domain: tierOrder, range: ["#bdd7e7", "#6baed6", "#3182bd", "#08519c", "#022a5a"]},
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % funnelTick === 0},
  y: {...countAxis.y, label: "Editors"},
  marks: [
    Plot.areaY(tierAgg.filter(d => tierOrder.includes(d.tier)), {
      x: "period", y: "editors", fill: "tier",
      order: tierOrder,
    }),
    Plot.tip(tierAgg.filter(d => tierOrder.includes(d.tier)), Plot.pointerX({x: "period", y: "editors", fill: "tier",
      title: d => `${d.period}\n${d.tier}: ${fmtNum(d.editors)} editors\n${fmtNum(d.edits)} edits · ${fmtBytes(d.net_bytes)} net`
    })),
  ]
}), tierAgg, "community_composition")
```

<details class="methodology"><summary>How is this calculated?</summary>

`Tier(editor, period) = bucket(period_edit_count, period_months × [1, 5, 25, 100])`

Each editor matching the selected user types is classified once per calendar period. The monthly power threshold is 100 edits, the quarterly threshold is 300, and the annual threshold is 1200. All lower boundaries scale by the same 1×, 5×, 25×, and 100× monthly rates. The stacked area is a workforce snapshot, not a progression funnel; an editor may appear in different tiers across periods.

</details>
</div>

<div class="chart-section">

## How many editors reach their first milestones?

How many newcomers reach their first editing milestones?

<div class="note">

**SaaS equivalent: [Conversion funnel](https://en.wikipedia.org/wiki/Purchase_funnel).** For each cohort year of new registered editors, what fraction *ever* reached 5+, 25+, or 100+ cumulative edits? Unlike the composition chart above, this tracks individual editors across their full lifetime. Newer cohorts have had less time to reach these milestones. All cohorts use the full published history of registered editors, independent of the selected date range or activity buckets.

</div>

```js
startLoading(useDefaults)
let funnelData
try {
  if (useDefaults) {
    const defaults = await loadDefaults()
    funnelData = defaults.funnel
  } else {
    const {funnel} = await loadBizRows(wiki, {startPeriod, endPeriod})
    funnelData = aggregateFunnel(funnel.filter(d => wikiMatches(d, wiki)))
  }
} finally {
  doneLoading()
}

funnelData = funnelData.map(d => ({
  ...d,
  pct_5: d.cohort_size > 0 ? d.reached_5 / d.cohort_size : 0,
  pct_25: d.cohort_size > 0 ? d.reached_25 / d.cohort_size : 0,
  pct_100: d.cohort_size > 0 ? d.reached_100 / d.cohort_size : 0,
}))

const funnelLong = funnelData.flatMap(d => [
  {cohort_year: d.cohort_year, milestone: "5+ edits", pct: d.pct_5, editors: d.reached_5, cohort_size: d.cohort_size},
  {cohort_year: d.cohort_year, milestone: "25+ edits", pct: d.pct_25, editors: d.reached_25, cohort_size: d.cohort_size},
  {cohort_year: d.cohort_year, milestone: "100+ edits", pct: d.pct_100, editors: d.reached_100, cohort_size: d.cohort_size},
])
```

```js
withExport(Plot.plot({
  width,
  height: 400,
  color: {legend: true, domain: ["5+ edits", "25+ edits", "100+ edits"], range: ["#6baed6", "#2171b5", "#08306b"]},
  x: {type: "point", label: "Cohort year", tickRotate: -45},
  y: {grid: true, label: "Conversion rate", percent: true},
  marks: [
    Plot.lineY(funnelLong, {x: "cohort_year", y: "pct", stroke: "milestone", strokeWidth: 1.5}),
    Plot.dot(funnelLong, {x: "cohort_year", y: "pct", fill: "milestone", r: 2.5}),
    Plot.tip(funnelLong, Plot.pointerX({x: "cohort_year", y: "pct", stroke: "milestone",
      title: d => `${d.cohort_year} cohort (n=${fmtNum(d.cohort_size)})\n${d.milestone}: ${fmtNum(d.editors)} (${(d.pct * 100).toFixed(1)}%)`
    })),
  ]
}), funnelLong, "acquisition_funnel")
```

<details class="methodology"><summary>How is this calculated?</summary>

`Conversion(milestone) = Editors ever reaching milestone / Cohort Size × 100%`

Each registered editor is assigned to a cohort based on their first-ever edit year. Their total cumulative edits across all time are counted, and we check whether they ever crossed 5, 25, or 100 edits. The conversion rate is the fraction of the cohort that reached each milestone. Recent cohorts (last 2-3 years) naturally show lower rates because editors haven't had enough time to accumulate edits. Note: this metric always uses registered editors regardless of the user type filter.

</details>
</div>

<div class="chart-section">

## How much do cohorts contribute over time?

What is the estimated cumulative net contribution by first-edit cohort?

<div class="note">

**SaaS equivalent: [Lifetime Value](https://en.wikipedia.org/wiki/Customer_lifetime_value).** This proxy combines cohort survival with average annual net bytes per active registered editor. It uses whole observed calendar years overlapping the selected dates and all namespaces. Recent cohorts have fewer observed years. It is an estimate based on population averages, and negative net contribution is possible.

</div>

```js
withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 400,
  x: {type: "band", label: "Cohort year", tickRotate: -45},
  y: {...countAxis.y, label: "Estimated LTV (bytes)"},
  color: {scheme: "blues"},
  marks: [
    Plot.barY(ltvByCohort, {x: "cohort", y: "ltv_bytes", fill: "ltv_bytes", tip: true,
      title: d => `Cohort: ${d.cohort}\nInitial editors: ${fmtNum(d.initial_editors)}\nEstimated LTV: ${fmtBytes(d.ltv_bytes)}`
    }),
    Plot.ruleY([0]),
  ]
}), ltvByCohort, "ltv")
```

<details class="methodology"><summary>How is this calculated?</summary>

`LTV(cohort) = Σ over years (Survival Rate × Avg Net Bytes per Editor)`

For each cohort year, LTV = sum over all years of (cohort survival rate x average net bytes per active editor identity in that year). The denominator comes from the exact annual activity-tier populations, so an identity active in several months is counted once. Net bytes cover all namespaces for registered editors. The estimate uses the selected years only. Cohorts with fewer than 10 initial editors are excluded.

</details>
</div>

<div class="chart-section">

## How many edits avoid reversion?

What share of edits has no recorded revert?

<div class="note">

The rate counts edits without a recorded identity revert within the published observation window. Edits can be changed or removed later, especially near the end of the dataset. The rate describes observed editing history and cannot establish content quality or how long content survived.

</div>

```js
const survTick = Math.max(1, Math.floor(survivalByPeriod.length / 20))
const survivalSeries = breakdown ? survivalByType : survivalByPeriod
const survivalTypeColor = {
  legend: true,
  domain: ["registered", "temporary", "anonymous", "bot"],
  range: ["#397fbd", "#9674cb", "#87919e", "#d49a37"]
}
```

```js
survivalTierDataUnavailable
  ? html`<p class="note">Bucket-level survival is not available for this period yet. The activity data must be reprocessed to publish reverted-edit counts by bucket; no estimate is shown.</p>`
  : withExport(Plot.plot({
  width,
  height: 360,
  color: breakdown ? survivalTypeColor : undefined,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % survTick === 0},
  y: {grid: true, label: "Edit survival rate", domain: [0, 1], percent: true},
  marks: [
    Plot.lineY(survivalSeries, {
      x: "period",
      y: "survival_rate",
      stroke: breakdown ? "user_type" : "steelblue",
      strokeWidth: 1.5
    }),
    Plot.tip(survivalSeries, Plot.pointerX({x: "period", y: "survival_rate",
      ...(breakdown ? {stroke: "user_type"} : {}),
      title: d => `${d.period}${d.user_type ? `\n${d.user_type}` : ""}\nSurvival: ${d.survival_rate == null ? "No edits" : `${(d.survival_rate * 100).toFixed(1)}%`}\nEdits: ${fmtNum(d.total_edits)}\nReverted: ${fmtNum(d.reverted_edits)}`
    })),
  ]
}), survivalSeries, "edit_survival")
```

<div class="note">Toggle “Break down by user type” to compare registered, temporary, anonymous, and bot edits. The edit count bucket selection also filters this graph when per-bucket revert counts are available. Bucket-filtered survival covers all namespaces because tiers are classified wiki-wide; with every bucket selected, survival respects the namespace selection. The vertical scale always shows 0–100%; periods with no edits are left blank.</div>

<details class="methodology"><summary>How is this calculated?</summary>

`Edit Survival = (Total Edits − Reverted Edits) / Total Edits × 100%`

Edit survival rate = (total edits - reverted edits) / total edits. This is a revert-free share, not a time-to-reversion survival curve. The aggregate line is weighted by edit volume. Breakdown lines represent each selected user type. When filtering by buckets, all namespaces are included. Otherwise the selected namespaces apply. Periods with no edits have no rate and are not plotted.

</details>
</div>

<div class="chart-section">

## How much content remains by activity level?

How does net output differ across activity bands?

<div class="note">

**SaaS equivalent: [Net Revenue Retention](https://en.wikipedia.org/wiki/Customer_retention).** This chart compares net bytes by activity band over time across all namespaces. Editors can move between bands, so it measures the output of each band and cannot follow the retention of a fixed group of editors.

</div>

```js
withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 400,
  color: {legend: true, domain: tierOrder, range: ["#bdd7e7", "#6baed6", "#3182bd", "#08519c", "#022a5a"]},
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % funnelTick === 0},
  y: {...countAxis.y, label: "Net bytes"},
  marks: [
    Plot.lineY(tierAgg.filter(d => tierOrder.includes(d.tier)), {
      x: "period", y: "net_bytes", stroke: "tier", strokeWidth: 1.5,
    }),
    Plot.tip(tierAgg.filter(d => tierOrder.includes(d.tier)), Plot.pointerX({x: "period", y: "net_bytes", stroke: "tier",
      title: d => `${d.period}\n${d.tier}\nNet: ${fmtBytes(d.net_bytes)}\nEditors: ${fmtNum(d.editors)}`
    })),
    Plot.ruleY([0]),
  ]
}), tierAgg, "net_knowledge_retention")
```

<details class="methodology"><summary>How is this calculated?</summary>

`Net Bytes(tier) = Σ byte_diff WHERE activity_tier = tier`

Net bytes produced by each activity tier per period. Each band is recalculated independently per selected period, using all namespaces and selected editor types.

</details>
</div>

<div class="chart-section">

## How often do editors discuss and revert?

How frequently do editors discuss changes compared with reverting them?

<div class="note">

Compares talk-page editing activity with content-page reverts across all relevant namespaces and selected editor types. This activity ratio is influenced by local practices and cannot establish whether a community has healthy governance.

</div>

```js
const eqTick = Math.max(1, Math.floor(eqByPeriod.length / 20))
```

```js
withExport(Plot.plot({
  width,
  height: 360,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % eqTick === 0},
  y: {grid: true, label: "Talk edits / Content reverts"},
  marks: [
    Plot.areaY(eqByPeriod, {x: "period", y: "ratio", fill: "var(--wk-teal)", fillOpacity: 0.15}),
    Plot.lineY(eqByPeriod, {x: "period", y: "ratio", stroke: "var(--wk-teal)", strokeWidth: 1.5}),
    Plot.ruleY([1], {stroke: "grey", strokeDasharray: "4"}),
    Plot.tip(eqByPeriod, Plot.pointerX({x: "period", y: "ratio",
      title: d => `${d.period}\nTalk edits: ${fmtNum(d.talk_edits)}\nContent reverts: ${fmtNum(d.content_reverts)}\nRatio: ${d.ratio.toFixed(2)}`
    })),
  ]
}), eqByPeriod, "equilibrium")
```

<details class="methodology"><summary>How is this calculated?</summary>

`Equilibrium = Talk Page Edits / Content Page Reverts`

Talk page edits (namespaces 1, 3, 5, 7, etc.) divided by content page reverts (namespaces 0, 2, 4, etc.). A ratio above 1 means more talk-page edits than content-page reverts. This metric always uses all namespaces regardless of the namespace filter, but respects the user type filter.

</details>
</div>

<div class="chart-section">

## How much does each editor contribute?

<div class="note">

**Bytes per editor** broken down by activity tier reveals whether power editors are becoming more or less efficient. Byte changes can reflect content creation, maintenance or removal of material. This measure does not establish editing quality or effort.

</div>

```js
const bytesPerEditorByTier = tierAgg
  .filter(d => tierOrder.includes(d.tier) && d.editors > 0)
  .map(d => ({...d, bytes_per_editor: d.net_bytes / d.editors}))
```

```js
withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 400,
  color: {legend: true, domain: tierOrder, range: ["#bdd7e7", "#6baed6", "#3182bd", "#08519c", "#022a5a"]},
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % funnelTick === 0},
  y: {...countAxis.y, label: "Net bytes per editor"},
  marks: [
    Plot.lineY(bytesPerEditorByTier, {x: "period", y: "bytes_per_editor", stroke: "tier", strokeWidth: 1.5}),
    Plot.tip(bytesPerEditorByTier, Plot.pointerX({x: "period", y: "bytes_per_editor", stroke: "tier",
      title: d => `${d.period}\n${d.tier}: ${fmtBytes(d.bytes_per_editor)}/editor\n${fmtNum(d.editors)} editors`
    })),
    Plot.ruleY([0]),
  ]
}), bytesPerEditorByTier, "productivity_by_tier")
```

<details class="methodology"><summary>How is this calculated?</summary>

`Bytes per Editor = Net Bytes / Unique Editors` (per tier, per period)

Net bytes divided by the number of active editor identities within each activity tier and period, across all namespaces and selected user types.

</details>
</div>
