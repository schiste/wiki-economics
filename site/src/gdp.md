---
title: Content Production
---

# Content Production

<div class="page-intro">

Gross bytes measure additions. Net bytes subtract removals. Choose an edition and editor group to see how much each contributed.

</div>

```js
import {aggregateGdpByPeriod, filterRows, filterActivityTiers, makeRowsLoader, makeJsonLoader, toPeriod, activityTierLabels, nsLabel, countAxis, fmtNum, fmtBytes, createFilterBar, isDefaultView, parseDefaultsMeta, startLoading, doneLoading, wikiMatches} from "./components/filters.js"
import {withExport, pageExportBar} from "./components/exports.js"

const meta = await FileAttachment("data/meta_gdp.json").json()
const {wikis, nsByWiki, rangeByWiki, defaultWiki, maxMonth} = parseDefaultsMeta(meta)
const loadDefaults = makeJsonLoader(FileAttachment("data/defaults_gdp.json"))
```

<!-- ── Filters ────────────────────────────────────────────────── -->

```js
const filters = view(createFilterBar({
  wikis, nsByWiki, rangeByWiki, defaultWiki, maxMonth,
  showActivityTiers: true,
  extraInputs: [{key: "breakdown", input: Inputs.toggle({label: "Break down by user type", value: false})}]
}))
```

```js
const {wiki, userTypes, granularity, startPeriod, endPeriod, namespaces, breakdown, activityTiers} = filters
```

<!-- ── Data processing ────────────────────────────────────────── -->

```js
const loadGdpRows = makeRowsLoader({
  gdp: "gdp",
  typeShare: "gdp_user_type_share",
  tiers: "gdp_activity_tiers",
})

const useDefaults = isDefaultView(filters, meta)

startLoading(useDefaults)
let output, byType
try {
if (useDefaults) {
  const defaults = await loadDefaults()
  output = defaults.output
  byType = defaults.byType
} else {
  const {gdp: gdpRaw} = await loadGdpRows(wiki, {startPeriod, endPeriod})
  output = aggregateGdpByPeriod(filterRows(gdpRaw, {
    wiki, userTypes, namespaces, startPeriod, endPeriod, granularity
  }))
  const byTypeRows = gdpRaw
    .filter(d => wikiMatches(d, wiki) && userTypes.includes(d.user_type) && namespaces.includes(d.page_namespace)
      && d.year_month >= startPeriod && d.year_month <= endPeriod)
    .map(d => ({...d, period: toPeriod(d.year_month, granularity)}))
  byType = d3.rollups(byTypeRows, v => ({
      gross_bytes_added: d3.sum(v, d => d.gross_bytes_added),
      net_bytes: d3.sum(v, d => d.net_bytes),
      total_edits: d3.sum(v, d => d.total_edits),
      reverted_edits: d3.sum(v, d => d.reverted_edits),
    }), d => d.period, d => d.user_type)
    .flatMap(([period, types]) => types.map(([user_type, agg]) => ({period, user_type, ...agg})))
    .sort((a, b) => d3.ascending(a.period, b.period))
}
} finally {
  doneLoading()
}

const tickStep = Math.max(1, Math.floor(output.length / 20))
const typeColor = {legend: true, domain: ["registered", "temporary", "anonymous", "bot"], range: ["#397fbd", "#9674cb", "#87919e", "#d49a37"]}
```

<!-- ── KPI row ────────────────────────────────────────────────── -->

```js
const latest = output.at(-1) ?? {}
const revertRate = latest.total_edits > 0 ? latest.reverted_edits / latest.total_edits : null
const selectedNamespaces = namespaces.map(nsLabel).join(", ") || "No namespaces selected"
const latestOutputPeriod = latest.period ?? "No observations"
```

```js
pageExportBar([{name: "content_production", data: output}])
```

<div class="note">Headline figures and the output, revert and productivity charts use ${selectedNamespaces} and the selected editor types and dates. Activity buckets apply to Activity Tiers only. Latest observations may cover part of the selected calendar period.</div>

<div class="kpi-row">
  <div class="kpi-card">
    <div class="kpi-value">${fmtBytes(latest.gross_bytes_added)}</div>
    <div class="kpi-label">Gross Output</div>
    <div class="kpi-sub">${latestOutputPeriod} · selected namespaces</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${fmtBytes(latest.net_bytes)}</div>
    <div class="kpi-label">Net Output</div>
    <div class="kpi-sub">${latestOutputPeriod} · selected namespaces</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(latest.total_edits)}</div>
    <div class="kpi-label">Total Edits</div>
    <div class="kpi-sub">${latestOutputPeriod} · selected namespaces</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${revertRate == null ? "—" : (revertRate * 100).toFixed(1) + "%"}</div>
    <div class="kpi-label">Revert Rate</div>
    <div class="kpi-sub">${latestOutputPeriod} · selected namespaces</div>
  </div>
</div>

<!-- ── Chart 1: Gross vs Net Output ──────────────────────────── -->

<div class="chart-section">

## Gross vs Net Output

How much editing activity produces lasting net growth?

```js
const outputMetrics = new Map([
  ["Gross and net bytes", "both"],
  ["Gross bytes", "gross_bytes_added"],
  ["Net bytes", "net_bytes"],
  ["Edits", "total_edits"],
  ["Revert rate", "revert_rate"],
])
const outputMetricInput = Inputs.select(outputMetrics, {
  label: "Measure",
  value: [...outputMetrics.values()].includes(new URLSearchParams(location.search).get("outputMeasure"))
    ? new URLSearchParams(location.search).get("outputMeasure") : "both",
})
outputMetricInput.addEventListener("input", () => {
  const url = new URL(location.href)
  if (outputMetricInput.value === "both") url.searchParams.delete("outputMeasure")
  else url.searchParams.set("outputMeasure", outputMetricInput.value)
  history.replaceState(history.state, "", url)
})
const outputMeasure = view(outputMetricInput)
```

```js
const metricLabels = {gross_bytes_added: "Gross bytes", net_bytes: "Net bytes", total_edits: "Edits", revert_rate: "Revert rate"}
const outputKeys = outputMeasure === "both" ? (breakdown ? ["net_bytes"] : ["gross_bytes_added", "net_bytes"]) : [outputMeasure]
const outputSeries = (breakdown ? byType : output).flatMap(d => outputKeys.map(key => ({
  ...d,
  metric: metricLabels[key],
  value: key === "revert_rate" ? (d.total_edits > 0 ? d.reverted_edits / d.total_edits : null) : d[key]
})))
const outputFormat = outputMeasure === "revert_rate" ? v => (v * 100).toFixed(1) + "%"
  : outputMeasure === "total_edits" ? fmtNum : fmtBytes
const outputAxis = outputMeasure === "total_edits" ? "Edits"
  : outputMeasure === "revert_rate" ? "Revert rate" : "Bytes"
const outputColor = breakdown ? typeColor : {
  legend: true, domain: outputKeys.map(key => metricLabels[key]),
  range: outputKeys.map(key => key === "net_bytes" ? "#248b75" : "#397fbd")
}
```

```js
withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 400,
  color: outputColor,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
  y: {...countAxis.y, label: outputAxis, percent: outputMeasure === "revert_rate"},
  marks: [
    Plot.lineY(outputSeries, {x: "period", y: "value", stroke: breakdown ? "user_type" : "metric", strokeWidth: 1.5}),
    Plot.ruleY([0]),
    Plot.tip(outputSeries, Plot.pointerX({
      x: "period", y: "value", stroke: breakdown ? "user_type" : "metric",
      title: d => `${d.period}
${d.user_type ? d.user_type + " · " : ""}${d.metric}
${outputFormat(d.value)}`
    })),
  ]
}), outputSeries, "output")
```

<div class="note">Gross bytes are additions. Net bytes include removals and can be negative. When the combined gross and net view is broken down by editor type, each line shows net bytes. Select Gross bytes explicitly to compare additions across editor types.</div>

<details class="methodology">
<summary>Methodology</summary>

`Gross Output = Σ positive byte diffs (content added)`
`Net Output = Σ all byte diffs = Bytes Added − Bytes Deleted`
`Content Churn = Gross − Net`

**Gross output** is the sum of positive byte diffs only -- content added. **Net output** is the sum of all byte diffs (additions minus deletions). The gap represents gross removals during the period. Some removals affect previously existing material. Byte totals alone cannot identify the lifetime or quality of individual contributions.

</details>

</div>

<!-- ── Chart 2: Revert Rate ──────────────────────────────────── -->

<div class="chart-section">

## Revert Rate

What fraction of edits are reverted?

```js
withExport(breakdown
  ? Plot.plot({
      width,
      height: 300,
      color: typeColor,
      x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
      y: {grid: true, label: "Revert rate", percent: true},
      marks: [
        Plot.lineY(byType, {x: "period", y: d => d.total_edits > 0 ? d.reverted_edits / d.total_edits : 0, stroke: "user_type", strokeWidth: 1.5}),
        Plot.tip(byType, Plot.pointerX({x: "period", y: d => d.total_edits > 0 ? d.reverted_edits / d.total_edits : 0, stroke: "user_type", title: d => `${d.period}\n${d.user_type}\nRevert rate: ${(d.total_edits > 0 ? d.reverted_edits / d.total_edits * 100 : 0).toFixed(1)}%\nReverted: ${fmtNum(d.reverted_edits)} / ${fmtNum(d.total_edits)}`})),
      ]
    })
  : Plot.plot({
      width,
      height: 300,
      x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
      y: {grid: true, label: "Revert rate", percent: true},
      marks: [
        Plot.lineY(output, {x: "period", y: d => d.total_edits > 0 ? d.reverted_edits / d.total_edits : 0, stroke: "tomato", strokeWidth: 1.5}),
        Plot.tip(output, Plot.pointerX({x: "period", y: d => d.total_edits > 0 ? d.reverted_edits / d.total_edits : 0, title: d => `${d.period}\nRevert rate: ${(d.total_edits > 0 ? d.reverted_edits / d.total_edits * 100 : 0).toFixed(1)}%\nReverted: ${fmtNum(d.reverted_edits)} / ${fmtNum(d.total_edits)} edits`})),
      ]
    }), breakdown ? byType : output, "revert_rate")
```

<details class="methodology">
<summary>Methodology</summary>

`Revert Rate = Reverted Edits / Total Edits × 100%`

Revert rate is the fraction of edits that were **identity-reverted** -- i.e., the same content was restored by a subsequent edit. High revert rates may reflect [edit wars](https://en.wikipedia.org/wiki/Edit_warring), cleanup, or differences in editorial process. Interpret shifts in the context of local policy and editing activity.

</details>

</div>

<!-- ── Chart 3: Productivity ─────────────────────────────────── -->

<div class="chart-section">

## Productivity: Net Bytes Per Edit

How much net content does a typical edit add or remove?

```js
withExport(breakdown
  ? Plot.plot({
      width,
      marginLeft: countAxis.marginLeft,
      height: 300,
      color: typeColor,
      x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
      y: {...countAxis.y, label: "Net bytes per edit"},
      marks: [
        Plot.lineY(byType, {x: "period", y: d => d.total_edits > 0 ? d.net_bytes / d.total_edits : 0, stroke: "user_type", strokeWidth: 1.5}),
        Plot.tip(byType, Plot.pointerX({x: "period", y: d => d.total_edits > 0 ? d.net_bytes / d.total_edits : 0, stroke: "user_type", title: d => `${d.period}\n${d.user_type}\n${fmtBytes(d.total_edits > 0 ? d.net_bytes / d.total_edits : 0)}/edit\nEdits: ${fmtNum(d.total_edits)}`})),
        Plot.ruleY([0]),
      ]
    })
  : Plot.plot({
      width,
      marginLeft: countAxis.marginLeft,
      height: 300,
      x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
      y: {...countAxis.y, label: "Net bytes per edit"},
      marks: [
        Plot.lineY(output, {x: "period", y: d => d.total_edits > 0 ? d.net_bytes / d.total_edits : 0, stroke: "var(--theme-foreground-focus)", strokeWidth: 1.5}),
        Plot.tip(output, Plot.pointerX({x: "period", y: d => d.total_edits > 0 ? d.net_bytes / d.total_edits : 0, title: d => `${d.period}\n${fmtBytes(d.total_edits > 0 ? d.net_bytes / d.total_edits : 0)}/edit\nNet: ${fmtBytes(d.net_bytes)}\nEdits: ${fmtNum(d.total_edits)}`})),
        Plot.ruleY([0]),
      ]
    }), breakdown ? byType : output, "productivity")
```

<div class="note">Productivity can be negative when more content is deleted than added in a period. This is common during cleanup campaigns or policy changes that trigger mass removals.</div>

<details class="methodology">
<summary>Methodology</summary>

`Productivity = Net Bytes / Total Edits` (bytes per edit)

[Productivity](https://en.wikipedia.org/wiki/Productivity) is computed as **net bytes divided by total edits**. It measures the average content contribution per edit. Positive values mean the wiki is growing; negative values mean more content is being removed than added. This metric is sensitive to outliers -- a single large page creation or deletion can swing it dramatically.

</details>

</div>

<!-- ── Chart 4: Activity Tiers ───────────────────────────────── -->

<div class="chart-section">

## Activity Tiers

<div class="note">Editors are bucketed by their edit count in the selected calendar period, using monthly-rate-equivalent thresholds: 100+ per month, 300+ per quarter, or 1200+ per year. The edit count bucket selection filters this section; user types and time range also apply. Namespace selection does not apply because tiers are computed across all namespaces. The overall content production charts above remain unfiltered by edit-count bucket.</div>

```js
const tierOrder = activityTierLabels(granularity)
const tierColors = ["#bdd7e7", "#6baed6", "#3182bd", "#08519c", "#022a5a"]

startLoading(useDefaults)
let tiersAgg
try {
if (useDefaults) {
  const defaults = await loadDefaults()
  tiersAgg = filterActivityTiers(defaults.tiers.map(d => ({...d, activity_tier: d.activity_tier, editors: d.editors, total_edits: d.total_edits, gross_bytes: d.gross_bytes, net_bytes: d.net_bytes})), activityTiers)
} else {
  const {tiers: tiersRaw} = await loadGdpRows(wiki, {startPeriod, endPeriod})
  const tiersFiltered = filterActivityTiers(tiersRaw
    .filter(d => wikiMatches(d, wiki) && userTypes.includes(d.user_type)
      && d.period_type === granularity && d.period_end >= startPeriod && d.period_start <= endPeriod), activityTiers)
  tiersAgg = d3.rollups(tiersFiltered, v => ({
      editors: d3.sum(v, d => d.editors),
      total_edits: d3.sum(v, d => d.total_edits),
      gross_bytes: d3.sum(v, d => d.gross_bytes),
      net_bytes: d3.sum(v, d => d.net_bytes),
    }), d => d.period, d => d.activity_tier)
    .flatMap(([period, tList]) => tList.map(([activity_tier, agg]) => ({period, activity_tier, ...agg})))
    .sort((a, b) => d3.ascending(a.period, b.period))
}
} finally {
  doneLoading()
}

const tierTick = Math.max(1, Math.floor(new Set(tiersAgg.map(d => d.period)).size / 20))
```

```js
const tierMetrics = ["editors", "total_edits", "gross_bytes", "net_bytes"]
const requestedMetric = new URLSearchParams(location.search).get("tierMetric")
const tierControl = Inputs.radio(tierMetrics, {
  label: "Metric",
  value: tierMetrics.includes(requestedMetric) ? requestedMetric : "editors",
  format: d => ({editors: "Editors", total_edits: "Edits", gross_bytes: "Gross bytes", net_bytes: "Net bytes"}[d])
})
tierControl.addEventListener("input", () => {
  const url = new URL(location.href)
  url.searchParams.set("tierMetric", tierControl.value)
  history.replaceState(history.state, "", url)
})
const tierMetric = view(tierControl)
```

```js
const tierFmt = (tierMetric === "gross_bytes" || tierMetric === "net_bytes") ? fmtBytes : fmtNum
```

```js
withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 400,
  color: {legend: true, domain: tierOrder, range: tierColors},
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tierTick === 0},
  y: {...countAxis.y, label: ({editors: "Editors", total_edits: "Edits", gross_bytes: "Gross bytes", net_bytes: "Net bytes"})[tierMetric]},
  marks: [
    Plot.barY(tiersAgg, Plot.stackY({x: "period", y: tierMetric, fill: "activity_tier", order: d => tierOrder.indexOf(d.activity_tier)})),
    Plot.tip(tiersAgg, Plot.pointerX(Plot.stackY({x: "period", y: tierMetric, fill: "activity_tier", order: d => tierOrder.indexOf(d.activity_tier), title: d => `${d.period}\n${d.activity_tier}\n${tierFmt(d[tierMetric])}`}))),
    Plot.ruleY([0]),
  ]
}), tiersAgg, "activity_tiers")
```

### Tier Share Over Time

```js
const tierShareData = tierMetric === "net_bytes" ? [] : d3.rollups(tiersAgg, v => {
    const total = d3.sum(v, d => d[tierMetric]);
    return total > 0 ? v.map(d => ({...d, share: d[tierMetric] / total})) : [];
  }, d => d.period)
  .flatMap(([, rows]) => rows)
```

```js
tierMetric === "net_bytes" ? html`<p class="note">Net byte totals may be negative or cancel one another, so a percentage share would be misleading. The absolute chart above shows signed contributions.</p>` : withExport(Plot.plot({
  width,
  height: 300,
  color: {legend: true, domain: tierOrder, range: tierColors},
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tierTick === 0},
  y: {grid: true, label: "Share", percent: true},
  marks: [
    Plot.areaY(tierShareData, Plot.stackY({x: "period", y: "share", fill: "activity_tier", order: d => tierOrder.indexOf(d.activity_tier)})),
    Plot.tip(tierShareData, Plot.pointerX(Plot.stackY({x: "period", y: "share", fill: "activity_tier", order: d => tierOrder.indexOf(d.activity_tier), title: d => `${d.period}\n${d.activity_tier}\nShare: ${(d.share * 100).toFixed(1)}%`}))),
  ]
}), tierShareData, "tier_share")
```

<div class="note">For nonnegative measures, the stacked area shows the share of the selected activity buckets. The denominator is the sum of those selected buckets. Use the metric control to switch between editors, edits, and bytes.</div>

<details class="methodology">
<summary>Methodology</summary>

`Tier(editor, period) = bucket(period_edit_count, period_months × [1, 5, 25, 100])`

The five boundaries scale with the selected period's fixed calendar length. Monthly tiers are **1**, **2–4**, **5–24**, **25–99**, and **100+** edits; quarterly tiers are **1–3**, **4–14**, **15–74**, **75–299**, and **300+**; annual tiers are **1–12**, **13–59**, **60–299**, **300–1199**, and **1200+**. Each editor is classified once per selected period, so changing granularity both changes the threshold and deduplicates that editor across its constituent months.

</details>

</div>

<!-- ── Chart 5: User Type Share ───────────────────────────────── -->

<div class="chart-section">

## User Type Share of Economy

Which types of editors contribute the most edits across all namespaces?

```js
startLoading(useDefaults)
let shareAgg
try {
if (useDefaults) {
  // Compute shares from pre-aggregated type share data
  const defaults = await loadDefaults()
  const shareGrouped = d3.rollups(defaults.typeShare, v => d3.sum(v, d => d.edits), d => d.period, d => d.user_type)
  shareAgg = shareGrouped
    .flatMap(([period, types]) => {
      const total = d3.sum(types, ([, v]) => v);
      return types.map(([user_type, edits]) => ({period, user_type, edits, share: total > 0 ? edits / total : 0}));
    })
    .sort((a, b) => d3.ascending(a.period, b.period))
} else {
  const {typeShare: shareRaw} = await loadGdpRows(wiki, {startPeriod, endPeriod})
  const shareData = shareRaw
    .filter(d => wikiMatches(d, wiki) && d.year_month >= startPeriod && d.year_month <= endPeriod)
    .map(d => ({...d, period: toPeriod(d.year_month, granularity)}))
  shareAgg = d3.rollups(shareData, v => d3.sum(v, d => d.edits), d => d.period, d => d.user_type)
    .flatMap(([period, types]) => {
      const total = d3.sum(types, ([, v]) => v);
      return types.map(([user_type, edits]) => ({period, user_type, edits, share: total > 0 ? edits / total : 0}));
    })
    .sort((a, b) => d3.ascending(a.period, b.period))
}
} finally {
  doneLoading()
}
```

```js
withExport(Plot.plot({
  width,
  height: 300,
  color: typeColor,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
  y: {grid: true, label: "Share of edits", percent: true},
  marks: [
    Plot.areaY(shareAgg, {x: "period", y: "share", fill: "user_type", order: "user_type"}),
    Plot.tip(shareAgg, Plot.pointerX({x: "period", y: "share", fill: "user_type", title: d => `${d.period}\n${d.user_type}\nShare: ${(d.share * 100).toFixed(1)}%\nEdits: ${fmtNum(d.edits)}`})),
  ]
}), shareAgg, "user_type_share")
```

<div class="note">All user types are shown regardless of the filter selection above, so you can always see the full composition of the editing population.</div>

<details class="methodology">
<summary>Methodology</summary>

`Share(type) = Edits by type / Total Edits × 100%`

This stacked area shows what fraction of total edits comes from each user type over time. **All user types are displayed regardless of the filter** so the full composition is always visible. The shift from anonymous to registered editing over the years reflects both policy changes (account creation incentives, [CAPTCHA](https://en.wikipedia.org/wiki/CAPTCHA)) and the maturation of the editor community.

</details>

</div>

<!-- ── Chart 6: Sectoral Output ──────────────────────────────── -->

<div class="chart-section">

## Sectoral Output (by Namespace)

Where does editing activity happen?

```js
startLoading(useDefaults)
let sectorAgg
try {
if (useDefaults) {
  // Default view has only ns 0, so sectoral is just one sector
  const defaults = await loadDefaults()
  sectorAgg = defaults.byNamespace.map(d => ({
    period: d.period, ns_label: nsLabel(d.page_namespace),
    edits: d.edits, gross_bytes: d.gross_bytes, net_bytes: d.net_bytes
  }))
} else {
  const {gdp: gdpRaw} = await loadGdpRows(wiki, {startPeriod, endPeriod})
  const sectorRows = gdpRaw
    .filter(d => wikiMatches(d, wiki) && userTypes.includes(d.user_type) && namespaces.includes(d.page_namespace)
      && d.year_month >= startPeriod && d.year_month <= endPeriod)
    .map(d => ({...d, period: toPeriod(d.year_month, granularity), ns_label: nsLabel(d.page_namespace)}))
  sectorAgg = d3.rollups(sectorRows, v => ({
      edits: d3.sum(v, d => d.total_edits),
      gross_bytes: d3.sum(v, d => d.gross_bytes_added),
      net_bytes: d3.sum(v, d => d.net_bytes),
    }), d => d.period, d => d.ns_label)
    .flatMap(([period, nsList]) => nsList.map(([ns_label, agg]) => ({period, ns_label, ...agg})))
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
  color: {legend: true},
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
  y: {...countAxis.y, label: "Edits"},
  marks: [
    Plot.barY(sectorAgg, Plot.stackY({x: "period", y: "edits", fill: "ns_label", order: "sum"})),
    Plot.tip(sectorAgg, Plot.pointerX(Plot.stackY({x: "period", y: "edits", fill: "ns_label", order: "sum", title: d => `${d.period}\n${d.ns_label}\nEdits: ${fmtNum(d.edits)}\nGross: ${fmtBytes(d.gross_bytes)}\nNet: ${fmtBytes(d.net_bytes)}`}))),
    Plot.ruleY([0])
  ]
}), sectorAgg, "sectoral_output")
```

<div class="note">The Article namespace (ns 0) is typically dominant, but Talk, User, and Wikipedia namespaces reveal the community maintenance work that keeps the encyclopedia running.</div>

<details class="methodology">
<summary>Methodology</summary>

`Sector Edits = Σ edits WHERE page_namespace = ns`

Edits are broken down by **namespace** (sector). The Article namespace is typically dominant, but Talk, User, and Wikipedia namespaces show community maintenance work -- discussions, user page housekeeping, and policy pages. Other namespaces like Template and Module reflect technical infrastructure. Comparing sectoral output over time can reveal shifts in where the community invests its effort.

</details>

</div>
