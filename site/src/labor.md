---
title: Community
---

# Community

<div class="page-intro">

Track active editors, arrivals and departures over time. To group editors by the year they started, see [editor cohorts](/cohorts).

</div>

```js
import {makeRowsLoader, makeJsonLoader, toPeriod, activityTierLabels, filterActivityTiers, countAxis, fmtNum, createFilterBar, isDefaultView, parseDefaultsMeta, startLoading, doneLoading, aggregateActivityByPeriod, aggregateChurn, wikiMatches} from "./components/filters.js"
import {withExport, pageExportBar} from "./components/exports.js"
import {communityActivity} from "./components/community.js"
import {identityTransition} from "./components/editor-identities.js"

const meta = await FileAttachment("data/meta_labor.json").json()
const {wikis, rangeByWiki, defaultWiki, maxMonth} = parseDefaultsMeta(meta)
const loadDefaults = makeJsonLoader(FileAttachment("data/defaults_labor.json"))
const identityTransitions = await FileAttachment("data/editor_identity_transitions.json").json()
```

```js
const filters = view(createFilterBar({wikis, rangeByWiki, defaultWiki, maxMonth, showActivityTiers: true}))
```

```js
const {wiki, userTypes, granularity, startPeriod, endPeriod, activityTiers} = filters
```

```js
const loadLaborRows = makeRowsLoader({
  tiers: "gdp_activity_tiers",
  churn: "labor_churn",
})

const useDefaults = isDefaultView(filters, meta, {defaultNamespaces: null})
const useTierDefaults = activityTiers.length === activityTierLabels(granularity).length
const startP = toPeriod(startPeriod, granularity)
const endP = toPeriod(endPeriod, granularity)

startLoading(useDefaults && useTierDefaults)
let workforce, churnData
try {
if (useDefaults) {
  const defaults = await loadDefaults()
  if (useTierDefaults) {
    workforce = defaults.workforce
  } else {
    const {tiers: tierRaw} = await loadLaborRows(wiki, {startPeriod, endPeriod})
    const selected = filterActivityTiers(tierRaw.filter(d => wikiMatches(d, wiki)
      && userTypes.includes(d.user_type) && d.period_type === granularity
      && d.period >= startP && d.period <= endP), activityTiers)
    workforce = aggregateActivityByPeriod(selected)
  }
  churnData = defaults.churn
} else {
  const {tiers: tierRaw, churn: churnRaw} = await loadLaborRows(wiki, {startPeriod, endPeriod})
  const selected = filterActivityTiers(tierRaw.filter(d => wikiMatches(d, wiki)
    && userTypes.includes(d.user_type) && d.period_type === granularity
    && d.period >= startP && d.period <= endP), activityTiers)
  workforce = aggregateActivityByPeriod(selected)
  churnData = aggregateChurn(churnRaw.filter(d => wikiMatches(d, wiki) && d.period_type === granularity && d.period >= startP && d.period <= endP))
}
} finally {
  doneLoading()
}
const tickStep = Math.max(1, Math.floor(workforce.length / 20))
const editorIdentityTransition = identityTransition(identityTransitions, wiki, granularity)
```

```js
const latestWf = workforce.length > 0 ? workforce[workforce.length - 1] : null
const sourceCutoff = toPeriod(rangeByWiki.get(wiki)?.mx ?? maxMonth ?? endPeriod, granularity)
const observedActivity = communityActivity(churnData, sourceCutoff)
const latestChurn = observedActivity.at(-1)
const latestObservedDeparture = observedActivity.findLast(d => d.last_observed_edit_rate !== null && d.active_editors > 0)
```

```js
pageExportBar([
  {name: "workforce", data: workforce},
  {name: "churn", data: churnData},
])
```

<div class="kpi-row">
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(latestWf?.unique_editors)}</div>
    <div class="kpi-label">Active editor identities</div>
    <div class="kpi-sub">${latestWf?.period ?? "—"} · all namespaces ${latestWf?.period === sourceCutoff ? "· through cutoff" : ""}</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(latestWf?.total_edits)}</div>
    <div class="kpi-label">Edits across all namespaces</div>
    <div class="kpi-sub">${latestWf?.period ?? "—"} · all namespaces ${latestWf?.period === sourceCutoff ? "· through cutoff" : ""}</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${latestChurn ? (latestChurn.arrival_rate * 100).toFixed(1) + "%" : "—"}</div>
    <div class="kpi-label">First-time editor share</div>
    <div class="kpi-sub">${latestChurn?.period ?? "—"} · registered editors</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${latestObservedDeparture ? (latestObservedDeparture.last_observed_edit_rate * 100).toFixed(1) + "%" : "—"}</div>
    <div class="kpi-label">Last observed edit rate</div>
    <div class="kpi-sub">${latestObservedDeparture?.period ?? "No earlier observation"} · registered editors</div>
  </div>
</div>

<div class="chart-section">

## How many editors are active?

<div class="note">

**Scope:** All namespaces · Selected editor types and edit-count buckets · Snapshot through ${rangeByWiki.get(wiki)?.mx ?? maxMonth ?? "latest available period"}.

The chart counts each active identity once per month, quarter or year.

${editorIdentityTransition ? html`<strong>Measurement boundary:</strong> temporary accounts were enabled on ${editorIdentityTransition.effective_date}. The dashed line marks the first full affected period; compare identity classes across it with care.` : ""}

</div>

```js
withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 400,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
  y: {...countAxis.y, label: "Active editor identities"},
  marks: [
    Plot.areaY(workforce, {x: "period", y: "unique_editors", fill: "steelblue", fillOpacity: 0.2}),
    Plot.lineY(workforce, {x: "period", y: "unique_editors", stroke: "steelblue", strokeWidth: 1.5}),
    ...(editorIdentityTransition ? [Plot.ruleX([editorIdentityTransition.period], {stroke: "#b45309", strokeWidth: 2, strokeDasharray: "5,4"})] : []),
    Plot.tip(workforce, Plot.pointerX({x: "period", y: "unique_editors",
      title: d => `${d.period}\nEditor identities: ${fmtNum(d.unique_editors)}\nEdits: ${fmtNum(d.total_edits)}`
    })),
  ]
}), workforce, "workforce")
```

<details class="methodology">
<summary>How is this calculated?</summary>

`Active Editor Identities = COUNT(DISTINCT canonical_editor_identity) per period`

An identity is counted once per wiki and selected period even if it edits in multiple namespaces or months. Permanent and temporary accounts use their user ID; historical IP actors use their actor text internally. The grouping identity is never published. An account or IP actor is not necessarily one person, and cross-wiki totals remain editor–wiki observations because local actor IDs are not a safe global identity.

</details>
</div>

<div class="chart-section">

## Who contributes?

<div class="note">

**Scope:** All namespaces · All editor types · Selected edit-count buckets.

Temporary accounts reflect a change in how Wikimedia identifies logged-out contributors. Compare trends across this change with care.

</div>

```js
startLoading(useDefaults)
let typeAgg
try {
if (useDefaults) {
  const defaults = await loadDefaults()
  if (useTierDefaults) {
    typeAgg = defaults.byType
  } else {
    const {tiers: tierRaw} = await loadLaborRows(wiki, {startPeriod, endPeriod})
    const selected = filterActivityTiers(tierRaw.filter(d => wikiMatches(d, wiki)
      && d.period_type === granularity && d.period >= startP && d.period <= endP), activityTiers)
    typeAgg = d3.rollups(selected, v => d3.sum(v, d => d.editors), d => d.period, d => d.user_type)
      .flatMap(([period, types]) => types.map(([user_type, editors]) => ({period, user_type, editors})))
      .sort((a, b) => d3.ascending(a.period, b.period))
  }
} else {
  const {tiers: tierRaw} = await loadLaborRows(wiki, {startPeriod, endPeriod})
  const byType = filterActivityTiers(tierRaw.filter(d => wikiMatches(d, wiki) && d.period_type === granularity
    && d.period >= startP && d.period <= endP), activityTiers)
  typeAgg = d3.rollups(byType, v => d3.sum(v, d => d.editors), d => d.period, d => d.user_type)
    .flatMap(([period, types]) => types.map(([user_type, editors]) => ({period, user_type, editors})))
    .sort((a, b) => d3.ascending(a.period, b.period))
}
} finally {
  doneLoading()
}
```

```js
withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 400,
  color: {legend: true, domain: ["registered", "temporary", "anonymous", "bot"], range: ["#397fbd", "#9674cb", "#87919e", "#d49a37"]},
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
  y: {...countAxis.y, label: "Editor identities"},
  marks: [
    Plot.lineY(typeAgg, {x: "period", y: "editors", stroke: "user_type", strokeWidth: 1.5}),
    ...(editorIdentityTransition ? [Plot.ruleX([editorIdentityTransition.period], {stroke: "#b45309", strokeWidth: 2, strokeDasharray: "5,4"})] : []),
    Plot.tip(typeAgg, Plot.pointerX({x: "period", y: "editors", stroke: "user_type",
      title: d => `${d.period}\n${d.user_type}: ${fmtNum(d.editors)} editors`
    })),
  ]
}), typeAgg, "workforce_by_type")
```

<details class="methodology">
<summary>How is this calculated?</summary>

`Editor Identities(type) = COUNT(DISTINCT canonical_editor_identity) WHERE user_type = type`

Same exact wiki-wide identity count broken down by classification: **registered** (permanent account), **temporary** (browser-bound temporary account), **anonymous** (historical IP actor), and **bot** (flagged bot account). All types are shown regardless of the user-type filter. These identity classes are not interchangeable estimates of people.

</details>
</div>

<div class="chart-section">

## How are new and experienced editors contributing?

<div class="note">

**Scope:** Registered editors · All edit counts · All namespaces.

Each period separates first-time editors from editors who had contributed before. The last-observed-edit measure uses the final edit visible in the snapshot. Editors may return later, so the latest source period is excluded from that measure and its headline rate.

</div>

```js
const churnTick = Math.max(1, Math.floor(observedActivity.length / 20))
const churnLong = observedActivity.flatMap(d => [
  {...d, metric: "First-time editors", rate: d.arrival_rate},
  {...d, metric: "Last observed edit", rate: d.last_observed_edit_rate},
])
const activeMix = observedActivity.flatMap(d => [
  {...d, group: "New editors", count: d.arrivals},
  {...d, group: "Previously active editors", count: d.previously_active_editors},
])
```

```js
withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 330,
  color: {legend: true, domain: ["New editors", "Previously active editors"], range: ["#258b80", "#2674a6"]},
  x: {type: "band", label: "Period", tickRotate: -45, tickFilter: (d, i) => i % churnTick === 0},
  y: {...countAxis.y, label: "Active registered editors"},
  marks: [
    Plot.barY(activeMix, {x: "period", y: "count", fill: "group"}),
    Plot.tip(activeMix, Plot.pointer({x: "period", y: "count", title: d => `${d.period}\n${d.group}: ${fmtNum(d.count)}\nTotal active: ${fmtNum(d.active_editors)}`})),
  ],
}), activeMix, "community_participation")
```

### First-time and last-observed-edit rates

```js
withExport(Plot.plot({
  width,
  height: 320,
  color: {legend: true, domain: ["First-time editors", "Last observed edit"], range: ["#258b80", "#d3614d"]},
  x: {type: "band", label: "Period", tickRotate: -45, tickFilter: (d, i) => i % churnTick === 0},
  y: {grid: true, label: "Share of active registered editors", percent: true},
  marks: [
    Plot.lineY(churnLong, {x: "period", y: "rate", stroke: "metric", strokeWidth: 1.5}),
    Plot.ruleY([0]),
    Plot.tip(churnLong.filter(d => d.rate !== null), Plot.pointerX({x: "period", y: "rate", stroke: "metric",
      title: d => `${d.period}\n${d.metric}: ${(d.rate * 100).toFixed(1)}%\nActive: ${fmtNum(d.active_editors)}`
    })),
  ]
}), churnLong, "community_editor_rates")
```

<details class="methodology">
<summary>How is this calculated?</summary>

`Arrival Rate = New Editors (first edit in period) / Active Editors × 100%`
`Last Observed Edit Rate = Editors whose final observed edit falls in period / Active Editors × 100%`

**First-time editor share** divides arrivals by active registered editors. **Last observed edit rate** divides editors whose final recorded edit is in the period by the same denominator. The latter is a snapshot-based indicator, and can decline when editors return. Previously active editors are active editors minus first-time editors. It includes editors returning after a gap. Each measure uses counts computed separately for the selected granularity.

</details>
</div>

${html`<div class="note"><a href=${"/cohorts?wiki=" + encodeURIComponent(wiki)}>View editor cohorts and retention</a></div>`}
