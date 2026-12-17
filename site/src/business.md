---
title: Business Health
---

# Business Health

<div class="page-intro">

Wikipedia as a **[Knowledge-as-a-Service](https://en.wikipedia.org/wiki/As_a_service) (KaaS)** platform. This page applies business metrics to Wikipedia's community data, treating editors as the workforce, edits as output, and bytes as revenue.

</div>

```js
import {queryGrouped, filterRows, filterActivityTiers, makeRowsLoader, makeJsonLoader, toPeriod, activityTierLabels, fmtNum, fmtBytes, createFilterBar, isDefaultView, parseDefaultsMeta, startLoading, doneLoading, aggregateChurn, aggregateCohorts, aggregateFunnel, wikiMatches} from "./components/filters.js"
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

<div class="note">Edit count buckets filter the tier charts and bucket-level survival when reverted-edit counts are available. Cohort, churn, and funnel metrics do not publish bucket-level data, so they stay unchanged.</div>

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
  let tierRows = null
  if (useDefaults && hasActivityTierFilter && !breakdown) {
    const defaults = await loadDefaults()
    tierRows = defaults.tiers
    gdpRaw = null
  } else {
    const {gdp, tiers} = await loadBizRows(wiki, {startPeriod, endPeriod})
    gdpRaw = gdp.filter(d => wikiMatches(d, wiki))
    tierRows = tiers
  }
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
    annualTiers.filter(d => wikiMatches(d, wiki) && userTypes.includes(d.user_type)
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
const ltvByCohort = d3.groups(cohortData, d => d.cohort_year)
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
const avgChurnRate = churnData.length > 0 ? d3.mean(churnData, d => d.departure_rate) : null
const totalEdits = d3.sum(survivalByPeriod, d => d.total_edits)
const totalReverted = d3.sum(survivalByPeriod, d => d.reverted_edits)
const overallSurvival = totalEdits > 0 ? (totalEdits - totalReverted) / totalEdits : null
const totalTalk = d3.sum(eqByPeriod, d => d.talk_edits)
const totalContentReverts = d3.sum(eqByPeriod, d => d.content_reverts)
const overallEqRatio = totalContentReverts > 0 ? totalTalk / totalContentReverts : null
const totalAllEditors = d3.sum(tierAgg, d => d.editors)
const totalPowerEditors = d3.sum(tierAgg.filter(d => d.tier === powerTier), d => d.editors)
const overallConversion = totalAllEditors > 0 ? totalPowerEditors / totalAllEditors : 0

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

<!-- ── KPI Row ────────────────────────────────────────── -->

<div class="kpi-row">
  <div class="kpi-card">
    <div class="kpi-value">${avgChurnRate != null ? (avgChurnRate * 100).toFixed(1) + "%" : "—"}</div>
    <div class="kpi-label">Avg Churn Rate</div>
    <div class="kpi-sub">mean over period</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${(overallConversion * 100).toFixed(1)}%</div>
    <div class="kpi-label">Power Conversion</div>
    <div class="kpi-sub">${powerTier} share</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${overallSurvival != null ? (overallSurvival * 100).toFixed(1) + "%" : "—"}</div>
    <div class="kpi-label">Edit Survival</div>
    <div class="kpi-sub">across period</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${overallEqRatio != null ? overallEqRatio.toFixed(1) : "—"}</div>
    <div class="kpi-label">Talk / Revert Ratio</div>
    <div class="kpi-sub">${overallEqRatio != null ? (overallEqRatio > 1 ? "healthy consensus" : "revert-heavy") : "—"}</div>
  </div>
</div>

<!-- ═══════════════════════════════════════════════════ -->
<!-- SaaS-Repurposed Metrics                            -->
<!-- ═══════════════════════════════════════════════════ -->

<div class="chart-section">

## 1. Community Composition

<div class="note">

How is the editing workforce distributed across activity levels? The five edit-count bands scale with the selected period: the power threshold is **${powerTier}**. A stable or growing top band indicates a healthy core; a thinning top layer signals power-editor attrition even if overall numbers hold.

</div>

```js
const funnelTick = Math.max(1, Math.floor(tierAgg.filter(d => d.tier === tierOrder[0]).length / 20))
```

```js
withExport(Plot.plot({
  width,
  height: 400,
  color: {legend: true, domain: tierOrder, range: ["#d8e8f0", "#b8d4e3", "#6baed6", "#2171b5", "#08306b"]},
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % funnelTick === 0},
  y: {grid: true, label: "Editors"},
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

## 2. Acquisition Funnel

<div class="note">

**SaaS equivalent: [Conversion funnel](https://en.wikipedia.org/wiki/Purchase_funnel).** For each cohort year of new registered editors, what fraction *ever* reached 5+, 25+, or 100+ cumulative edits? Unlike the composition chart above, this tracks individual editors across their full lifetime. Declining conversion rates signal that newer cohorts are less likely to become committed contributors, though recent cohorts also have less time, so expect a natural drop-off for the last few years.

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

## 3. Lifetime Contribution Value (LTV)

<div class="note">

**SaaS equivalent: [Lifetime Value](https://en.wikipedia.org/wiki/Customer_lifetime_value).** Instead of revenue, LTV is the estimated total net bytes a typical editor from each cohort contributes over their entire tenure, accounting for attrition. Older cohorts have higher LTV because survivors compound their contributions year over year.

</div>

```js
withExport(Plot.plot({
  width,
  height: 400,
  x: {type: "band", label: "Cohort year", tickRotate: -45},
  y: {grid: true, label: "Estimated LTV (bytes)"},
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

For each cohort year, LTV = sum over all years of (cohort survival rate x average net bytes per active editor identity in that year). The denominator comes from the exact annual activity-tier populations, so an identity active in several months is counted once. Net bytes cover all namespaces for the selected user types. Cohorts with fewer than 10 initial editors are excluded.

</details>
</div>

<div class="chart-section">

## 4. Edit Survival Rate (Longevity Index)

<div class="note">

**SaaS equivalent: Product quality / [NPS](https://en.wikipedia.org/wiki/Net_promoter_score).** Instead of measuring how long an edit "lives" before being overwritten, we track the fraction of edits that survive (are not reverted). High survival means consensus-driven, high-quality writing. A decline signals rising edit wars or declining content standards.

</div>

```js
const survTick = Math.max(1, Math.floor(survivalByPeriod.length / 20))
const survivalSeries = breakdown ? survivalByType : survivalByPeriod
const survivalTypeColor = {
  legend: true,
  domain: ["registered", "temporary", "anonymous", "bot"],
  range: ["steelblue", "orange", "goldenrod", "tomato"]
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
    Plot.ruleY([0.9], {stroke: "seagreen", strokeDasharray: "4", strokeOpacity: 0.6}),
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

Edit survival rate = (total edits - reverted edits) / total edits. This is a revert-free share, not a time-to-reversion survival curve. The dashed green line at 90% marks a healthy threshold. The aggregate line is weighted by edit volume; breakdown lines are calculated separately for each selected user type. Respects selected namespaces and date range. Periods with no edits have no rate and are not plotted.

</details>
</div>

<div class="chart-section">

## 5. Net Knowledge Retention (NRR Proxy)

<div class="note">

**SaaS equivalent: [Net Revenue Retention](https://en.wikipedia.org/wiki/Customer_retention).** Are existing power editors producing *more* over time? This shows the output (net bytes) by activity tier. If the top tier's output grows even as casual editor output shrinks, the platform has strong net retention: its most engaged users are getting more productive.

</div>

```js
withExport(Plot.plot({
  width,
  height: 400,
  color: {legend: true, domain: tierOrder, range: ["#d8e8f0", "#b8d4e3", "#6baed6", "#2171b5", "#08306b"]},
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % funnelTick === 0},
  y: {grid: true, label: "Net bytes"},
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

Net bytes produced by each activity tier per period. Positive growth in the top tier over time indicates strong net retention. Respects selected user types.

</details>
</div>

<div class="chart-section">

## 6. Controversial Equilibrium Score

<div class="note">

**A metric that tracks the ratio of talk page edits to content page reverts.** Healthy community governance is marked by more discussion and fewer reverts. A high talk-to-revert ratio signals that editors resolve disputes through consensus; a low ratio signals a "toxic" environment where [edit wars](https://en.wikipedia.org/wiki/Edit_warring) replace deliberation.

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
      title: d => `${d.period}\nTalk edits: ${fmtNum(d.talk_edits)}\nContent reverts: ${fmtNum(d.content_reverts)}\nRatio: ${d.ratio.toFixed(2)} ${d.ratio > 1 ? "(consensus-driven)" : "(revert-heavy)"}`
    })),
  ]
}), eqByPeriod, "equilibrium")
```

<details class="methodology"><summary>How is this calculated?</summary>

`Equilibrium = Talk Page Edits / Content Page Reverts`

Talk page edits (namespaces 1, 3, 5, 7, etc.) divided by content page reverts (namespaces 0, 2, 4, etc.). A ratio above 1 (dashed line) means more words are spent discussing than reverting. This metric always uses all namespaces regardless of the namespace filter, but respects the user type filter.

</details>
</div>

<div class="chart-section">

## 7. Productivity by Activity Tier

<div class="note">

**Bytes per editor** broken down by activity tier reveals whether power editors are becoming more or less efficient. If the top tier produces declining bytes per editor, it may signal burnout, increasingly administrative work, or a shift from content creation to maintenance.

</div>

```js
const bytesPerEditorByTier = tierAgg
  .filter(d => tierOrder.includes(d.tier) && d.editors > 0)
  .map(d => ({...d, bytes_per_editor: d.net_bytes / d.editors}))
```

```js
withExport(Plot.plot({
  width,
  height: 400,
  color: {legend: true, domain: tierOrder, range: ["#d8e8f0", "#b8d4e3", "#6baed6", "#2171b5", "#08306b"]},
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % funnelTick === 0},
  y: {grid: true, label: "Net bytes per editor"},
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

Net bytes divided by unique editors within each activity tier per period. Respects selected user types.

</details>
</div>
