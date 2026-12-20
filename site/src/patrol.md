---
title: Patrol
---

# Patrol

<div class="page-intro">

How quickly and extensively are edits reviewed? Explore manual reviews, automatic patrol estimates, and the concentration of review work.

</div>

<div class="note">

**Experimental.** Historical patrol logs, autopatrol rights and revision matching vary across Wikipedias and years. Coverage is an estimate based on available logs and identified rights. Missing measurements are shown as unavailable.

</div>

```js
import {filterRows, aggregatePatrolByPeriod, makeRowsLoader, makeJsonLoader, fmtNum, createFilterBar, isDefaultView, parseDefaultsMeta, startLoading, doneLoading} from "./components/filters.js"
import {withExport, pageExportBar} from "./components/exports.js"

const meta = await FileAttachment("data/meta_patrol.json").json()
const {wikis, nsByWiki, rangeByWiki, defaultWiki, maxMonth} = parseDefaultsMeta(meta)
const loadDefaults = makeJsonLoader(FileAttachment("data/defaults_patrol.json"))
```

```js
const filters = view(createFilterBar({wikis, nsByWiki, rangeByWiki, defaultWiki, maxMonth}))
```

```js
const {wiki, userTypes, granularity, startPeriod, endPeriod, namespaces} = filters
```

```js
const loadPatrolRows = makeRowsLoader({patrol: "patrol"})

const useDefaults = isDefaultView(filters, meta)
startLoading(useDefaults)
let data
try {
if (useDefaults) {
  const defaults = await loadDefaults()
  data = defaults.patrol
} else {
  const {patrol} = await loadPatrolRows(wiki, {startPeriod, endPeriod})
  const selected = filterRows(patrol, {
    wiki, userTypes, namespaces, startPeriod, endPeriod, granularity
  })
  data = aggregatePatrolByPeriod(selected)
}
} finally {
  doneLoading()
}
```

```js
const totalPatrols = data.reduce((s, d) => s + d.total_patrols, 0)
const patrollerCounts = data.map(d => d.unique_patrollers).filter(Number.isFinite)
const maxPatrollers = patrollerCounts.length > 0 ? Math.max(...patrollerCounts) : null
const latestWithLatency = data.filter(d => d.median_latency_hours != null)
const latestLatency = latestWithLatency.length > 0 ? latestWithLatency[latestWithLatency.length - 1].median_latency_hours : null
const latestPatrol = data.at(-1)
const latestCoverage = latestPatrol?.total_revisions > 0 ? latestPatrol.patrol_coverage_pct : null
const latestAdjusted = latestPatrol?.total_revisions > 0 ? latestPatrol.adjusted_coverage_pct : null
const maxPatrollersLabel = maxPatrollers == null || granularity !== "month" ? "Unavailable for combined periods" : periodRange
const coverageData = data.map(d => d.total_revisions > 0 ? d : {...d, patrol_coverage_pct: null, adjusted_coverage_pct: null})
const periodRange = data.length > 0 ? `${data[0].period} — ${data[data.length - 1].period}` : "—"
```

```js
pageExportBar([{name: "patrol", data: coverageData}])
```

<div class="note">All patrol charts use the selected edition, editor types, namespaces and dates. Distinct patroller counts, latency and concentration are available only when the source dimensions can be retained exactly.</div>

<div class="kpi-row">
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(data.length ? totalPatrols : null)}</div>
    <div class="kpi-label">Total Patrols</div>
    <div class="kpi-sub">${periodRange}</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(granularity === "month" ? maxPatrollers : null)}</div>
    <div class="kpi-label">Peak monthly patrollers</div>
    <div class="kpi-sub">${maxPatrollersLabel}</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${latestLatency != null ? latestLatency.toFixed(1) + "h" : "—"}</div>
    <div class="kpi-label">Median patrol latency</div>
    <div class="kpi-sub">${latestWithLatency.at(-1)?.period ?? "Unavailable for combined populations"}</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${latestAdjusted != null ? latestAdjusted.toFixed(1) + "%" : "—"}</div>
    <div class="kpi-label">Estimated coverage</div>
    <div class="kpi-sub">${latestCoverage != null ? latestCoverage.toFixed(1) + "% manual · " + latestPatrol.period : "No revision denominator"}</div>
  </div>
</div>

<div class="chart-section">

## Patrol Volume

How many logged reviews occurred?

<div class="note">

Number of logged patrol events in each selected calendar period. One revision can receive more than one review. Changes in patrol logs alone cannot establish the size of a review backlog.

</div>

```js
const tick = Math.max(1, Math.floor(data.length / 20))
```

```js
withExport(Plot.plot({
  width,
  height: 320,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tick === 0},
  y: {grid: true, label: "Patrol events"},
  marks: [
    Plot.barY(data, {x: "period", y: "total_patrols", fill: "steelblue"}),
    Plot.tip(data, Plot.pointerX({x: "period", y: "total_patrols", title: d => `${d.period}\nPatrols: ${fmtNum(d.total_patrols)}\nPatrollers: ${fmtNum(d.unique_patrollers)}`})),
    Plot.ruleY([0])
  ]
}), data, "patrol_volume")
```

<details class="methodology">
<summary>How is this calculated?</summary>

Each bar is the count of `log_type=patrol` events from the MediaWiki logging dump for that period. This includes manual patrols only; autopatrol logging was disabled by Wikimedia in 2018.

</details>
</div>

<div class="chart-section">

## Patrol Coverage

How many revisions appear to have been reviewed?

<div class="note">

**Patrol coverage** is the percentage of revisions that appear to have been reviewed. The solid line shows manual patrol coverage. The dashed line includes estimated automatic patrols using observed rights histories. Periods without a revision denominator are blank. The latest period may be incomplete.

</div>

```js
withExport(Plot.plot({
  width,
  height: 320,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tick === 0},
  y: {grid: true, label: "% of revisions patrolled", domain: [0, 100]},
  marks: [
    Plot.areaY(coverageData, {x: "period", y: "adjusted_coverage_pct", fill: "#d49a37", fillOpacity: 0.08}),
    Plot.lineY(coverageData, {x: "period", y: "adjusted_coverage_pct", stroke: "#d49a37", strokeWidth: 1.5, strokeDasharray: "4"}),
    Plot.areaY(coverageData, {x: "period", y: "patrol_coverage_pct", fill: "seagreen", fillOpacity: 0.15}),
    Plot.lineY(coverageData, {x: "period", y: "patrol_coverage_pct", stroke: "seagreen", strokeWidth: 1.5}),
    Plot.tip(coverageData, Plot.pointerX({x: "period", y: "adjusted_coverage_pct", title: d => `${d.period}\nManual: ${d.patrol_coverage_pct?.toFixed(1)}%\nAdjusted: ${d.adjusted_coverage_pct?.toFixed(1)}%\nPatrolled: ${fmtNum(d.patrolled_revisions)}\nAutopatrolled: ${fmtNum(d.autopatrolled_revisions)}\nTotal: ${fmtNum(d.total_revisions)}`})),
    Plot.ruleY([0])
  ]
}), coverageData, "patrol_coverage")
```

<details class="methodology">
<summary>How is this calculated?</summary>

`Manual Coverage = patrolled revisions / total revisions × 100%`
`Adjusted Coverage Estimate = (patrolled + autopatrolled) / total revisions × 100%`

A revision is "patrolled" if its `revision_id` appears as `current_revision_id` in the patrol log. "Autopatrolled" revisions are estimated by identifying edits made by users who held an autopatrol-granting group at the time of the edit, based on the user rights change log and current site configuration. That estimate is useful, but still being refined because the underlying logging and rights history are not perfectly consistent across periods.

</details>
</div>

<div class="chart-section">

## Patrol Latency

How long do logged reviews take?

<div class="note">

**Patrol latency** measures how quickly edits get reviewed: the time between when an edit is made and when a patroller marks it. The dashed line shows the 90th percentile among matched patrol events. Select a single month-level population (one user type and namespace, monthly granularity) to obtain the exact quantiles. Unreviewed and unmatched revisions are excluded.

</div>

```js
const latData = data.filter(d => d.median_latency_hours != null)
const latTick = Math.max(1, Math.floor(latData.length / 20))
```

```js
latData.length ? withExport(Plot.plot({
  width,
  height: 320,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % latTick === 0},
  y: {grid: true, label: "Hours to patrol"},
  marks: [
    Plot.areaY(latData, {x: "period", y: "p90_latency_hours", fill: "tomato", fillOpacity: 0.1}),
    Plot.lineY(latData, {x: "period", y: "p90_latency_hours", stroke: "tomato", strokeWidth: 1, strokeDasharray: "4"}),
    Plot.lineY(latData, {x: "period", y: "median_latency_hours", stroke: "steelblue", strokeWidth: 2}),
    Plot.tip(latData, Plot.pointerX({x: "period", y: "median_latency_hours", title: d => `${d.period}\nMedian: ${d.median_latency_hours?.toFixed(1)}h\nP90: ${d.p90_latency_hours?.toFixed(1)}h`})),
    Plot.ruleY([0])
  ]
}), latData, "patrol_latency") : html`<p role="status">No exact latency quantiles are available for this selection. Try monthly granularity with one editor type and one namespace.</p>`
```

<details class="methodology">
<summary>How is this calculated?</summary>

`Latency = patrol_timestamp − revision_timestamp`

For each patrol event, the corresponding revision's creation time is looked up and the difference computed. Median and 90th percentile are exact only at their computed wiki × month × namespace × user-type grain. Only events with a matched revision and latency under 1 year are included. Quantiles cannot be reconstructed from monthly summaries, so they are unavailable when several months, namespaces, or user types are combined.

</details>
</div>

<div class="chart-section">

## Patroller Fragility

<div class="note">

What share of patrollers carried out half the logged patrol work? A smaller share indicates greater concentration. The metric describes historical activity and requires one source population.

</div>

```js
const fragData = data
  .filter(d => Number.isFinite(d.unique_patrollers) && Number.isFinite(d.min_patrollers_50pct) && d.unique_patrollers > 0)
  .map(d => ({...d, fragility_pct: d.min_patrollers_50pct / d.unique_patrollers * 100}))
```

```js
fragData.length ? withExport(Plot.plot({
  width,
  height: 320,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tick === 0},
  y: {grid: true, label: "% of patrollers needed for 50% of work"},
  marks: [
    Plot.areaY(fragData, {x: "period", y: "fragility_pct", fill: "var(--theme-foreground-focus)", fillOpacity: 0.12}),
    Plot.lineY(fragData, {x: "period", y: "fragility_pct", stroke: "var(--theme-foreground-focus)", strokeWidth: 1.5}),
    Plot.tip(fragData, Plot.pointerX({x: "period", y: "fragility_pct", title: d => `${d.period}\nFragility: ${d.fragility_pct.toFixed(1)}%\n(${fmtNum(d.min_patrollers_50pct)} of ${fmtNum(d.unique_patrollers)} patrollers)`})),
    Plot.ruleY([0])
  ]
}), fragData, "patroller_fragility") : html`<p role="status">No ranked patroller distribution is available for this selection. Try monthly granularity with one editor type and one namespace.</p>`
```

<details class="methodology">
<summary>How is this calculated?</summary>

`Fragility = min k where top-k patrollers' patrols ≥ 50% × Total Patrols`
`Fragility Ratio = Fragility / Unique Patrollers × 100%`

Patrollers are ranked by patrol count descending. The fragility index is the minimum number whose cumulative patrols reach 50% of the total. Unique patrollers, concentration, and fragility are unavailable when several source populations are combined because distinct identities and rank distributions are not additive.

</details>
</div>

<div class="chart-section">

## New Pages vs. Diff Patrols

<div class="note">

Patrol work breaks down into two types: reviewing **new pages** (is this page legitimate?) and reviewing **diffs** to existing pages (is this edit constructive?).

</div>

```js
const stackData = data.flatMap(d => [
  {period: d.period, type: "New pages", value: d.patrol_new_pages},
  {period: d.period, type: "Diffs", value: d.patrol_diffs}
])
```

```js
withExport(Plot.plot({
  width,
  height: 320,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % (tick * 2) === 0},
  y: {grid: true, label: "Patrol events"},
  color: {legend: true, domain: ["New pages", "Diffs"], range: ["#397fbd", "#d49a37"]},
  marks: [
    Plot.barY(stackData, Plot.stackY({x: "period", y: "value", fill: "type"})),
    Plot.tip(data, Plot.pointerX({x: "period", y: "total_patrols", title: d => `${d.period}\nNew pages: ${fmtNum(d.patrol_new_pages)} (${d.total_patrols > 0 ? (d.patrol_new_pages / d.total_patrols * 100).toFixed(0) : 0}%)\nDiffs: ${fmtNum(d.patrol_diffs)}`})),
    Plot.ruleY([0])
  ]
}), stackData, "patrol_types")
```

</div>
