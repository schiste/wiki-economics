---
title: Edit Distribution
---

# Edit Distribution

<p class="page-intro">
How many editors account for most editing activity? Explore concentration across time with simple counts and complementary statistical measures.
</p>

```js
import {aggregateInequalityByPeriod, makeRowsLoader, makeJsonLoader, fmtNum, createFilterBar, isDefaultView, parseDefaultsMeta, startLoading, doneLoading, wikiMatches} from "./components/filters.js"
import {withExport, pageExportBar} from "./components/exports.js"

const meta = await FileAttachment("data/meta_inequality.json").json()
const {wikis, rangeByWiki, defaultWiki, defaultRange, maxMonth} = parseDefaultsMeta(meta)
const loadDefaults = makeJsonLoader(FileAttachment("data/defaults_inequality.json"))
```

<!-- ── Sticky filter bar ─────────────────────────────────── -->

```js
const filters = view(createFilterBar({wikis, rangeByWiki, defaultWiki, defaultRange, maxMonth, showNamespaces: false}))
```

```js
const {wiki, userTypes, granularity, startPeriod, endPeriod} = filters
```

<!-- ── Data pipeline ─────────────────────────────────────── -->

```js
const loadIneqRows = makeRowsLoader({inequality: "inequality"})

const useDefaults = isDefaultView(filters, meta, {defaultNamespaces: null})
startLoading(useDefaults)
let ineqData
try {
if (useDefaults) {
  const defaults = await loadDefaults()
  ineqData = defaults.data
} else {
  const {inequality} = await loadIneqRows(wiki, {startPeriod, endPeriod})
  const selected = inequality.filter(d => wikiMatches(d, wiki)
    && userTypes.includes(d.user_type)
    && d.period_type === granularity
    && d.period_end >= startPeriod
    && d.period_start <= endPeriod)
  ineqData = aggregateInequalityByPeriod(selected)
}
} finally {
  doneLoading()
}
const tickStep = Math.max(1, Math.floor(ineqData.length / 20))
const latest = ineqData.length > 0 ? ineqData[ineqData.length - 1] : null
const metricValue = (value, digits) => Number.isFinite(value) ? value.toFixed(digits) : "—"
```

```js
pageExportBar([{name: "edit_distribution", data: ineqData}])
```

<!-- ── KPI row ───────────────────────────────────────────── -->

<div class="note">Population: selected edition and editor types, across all namespaces. Partial periods may have fewer editors and edits. Theil supports combined editor types. Gini, Palma and the top-editor count require a single population with ranked observations.</div>

<div class="kpi-row">
<div class="kpi-card">
  <div class="kpi-value">${Number.isFinite(latest?.min_editors_50pct) ? fmtNum(latest.min_editors_50pct) : "—"}</div>
  <div class="kpi-label">Editors making half of edits</div>
  <div class="kpi-sub">${latest && latest.total_editors > 0 && Number.isFinite(latest.min_editors_50pct) ? (latest.min_editors_50pct / latest.total_editors * 100).toFixed(1) + "% of active editors · " + latest.period : "Unavailable for combined populations"}</div>
</div>
<div class="kpi-card">
  <div class="kpi-value">${metricValue(latest?.gini, 3)}</div>
  <div class="kpi-label">Current Gini</div>
  <div class="kpi-sub">${latest ? latest.period : ""}</div>
</div>
<div class="kpi-card">
  <div class="kpi-value">${metricValue(latest?.theil, 3)}</div>
  <div class="kpi-label">Current Theil</div>
  <div class="kpi-sub">${latest ? latest.period : ""}</div>
</div>
<div class="kpi-card">
  <div class="kpi-value">${metricValue(latest?.palma, 2)}</div>
  <div class="kpi-label">Current Palma</div>
  <div class="kpi-sub">${Number.isFinite(latest?.palma) ? (latest.palma > 1 ? "top 10% make more edits than bottom 40%" : "top 10% make as many or fewer edits than bottom 40%") : "Unavailable for combined populations"}</div>
</div>

</div>

<!-- ── Fragility ──────────────────────────────────────────── -->

<div class="chart-section">

## How many editors make half the edits?

<div class="note">This fragility measure counts the smallest group of editors responsible for at least half the edits in a period. A low share means editing is highly concentrated. The ratio helps compare communities of different sizes. It describes past activity and does not predict future editing.</div>

```js
const fragility = ineqData
  .filter(d => Number.isFinite(d.total_editors) && Number.isFinite(d.min_editors_50pct) && d.total_editors > 0)
  .map(d => ({...d, fragility_pct: d.min_editors_50pct / d.total_editors * 100}))
```

```js
fragility.length ? withExport(Plot.plot({
  width,
  height: 400,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
  y: {grid: true, label: "% of editors needed for 50% of output"},
  marks: [
    Plot.areaY(fragility, {x: "period", y: "fragility_pct", fill: "steelblue", fillOpacity: 0.2}),
    Plot.lineY(fragility, {x: "period", y: "fragility_pct", stroke: "steelblue", strokeWidth: 1.5}),
    Plot.tip(fragility, Plot.pointerX({x: "period", y: "fragility_pct", title: d => `${d.period}\nFragility: ${d.fragility_pct.toFixed(1)}% of editors\n(${fmtNum(d.min_editors_50pct)} of ${fmtNum(d.total_editors)} editors)`}))
  ]
}), fragility, "fragility") : html`<p role="status">No ranked distribution is available for this selection. Select a single editor type to view concentration.</p>`
```

<details class="methodology"><summary>How is this calculated?</summary>

`Fragility = min k where top-k editors' edits ≥ 50% × Total Edits`
`Fragility Ratio = Fragility / Total Editors × 100%`

Editors are ranked by their edit count in descending order. Starting from the most prolific editor, edits are accumulated until the running total exceeds 50% of the period's total edits. The count of editors needed to reach that threshold is the fragility index. The **ratio** divides this count by total active editors, making it comparable across periods with different community sizes. Smaller values indicate that a smaller group has historically supplied half of the edits in the period.

</details>
</div>

<!-- ── Gini ───────────────────────────────────────────────── -->

<div class="chart-section">

## Gini Coefficient Over Time

How evenly are edits spread across individual editors?

<div class="note">The <a href="https://en.wikipedia.org/wiki/Gini_coefficient">Gini coefficient</a> ranges from 0 (every editor contributes equally) to 1 (a single editor does everything). The dashed line at 0.5 marks the scale midpoint. Values closer to 1 indicate greater concentration.</div>

```js
ineqData.some(d => Number.isFinite(d.gini)) ? withExport(Plot.plot({
  width,
  height: 400,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
  y: {grid: true, label: "Gini coefficient", domain: [0, 1]},
  marks: [
    Plot.areaY(ineqData, {x: "period", y: "gini", fill: "tomato", fillOpacity: 0.2}),
    Plot.lineY(ineqData, {x: "period", y: "gini", stroke: "tomato", strokeWidth: 1.5}),
    Plot.ruleY([0.5], {stroke: "grey", strokeDasharray: "4"}),
    Plot.tip(ineqData, Plot.pointerX({x: "period", y: "gini", title: d => `${d.period}\nGini: ${metricValue(d.gini, 3)}\nEditors: ${fmtNum(d.total_editors)}\nEdits: ${fmtNum(d.total_edits)}`}))
  ]
}), ineqData, "gini") : html`<p role="status">This ranked measure is unavailable for the selected population. Select a single editor type.</p>`
```

<details class="methodology"><summary>How is this calculated?</summary>

`Gini = (2 × Σ rank × edits_i) / (n × Total Edits) − (n + 1) / n`
where n = number of editors, sorted by ascending edit count, rank = 1…n

The standard Gini coefficient is applied directly to every editor's total edits in the selected calendar month, quarter, or year. An editor is counted once in that period, even if active in several constituent months, and receives one deterministic period classification with bot status taking precedence. A value of 0 means perfect equality and 1 approaches maximum inequality. Gini is unavailable when several precomputed populations are combined because their ranked distributions cannot be reconstructed.

</details>
</div>

<!-- ── Theil ──────────────────────────────────────────────── -->

<div class="chart-section">

## Theil Index (Decomposable Inequality)

<div class="note">Unlike Gini, the <a href="https://en.wikipedia.org/wiki/Theil_index">Theil index</a> can be decomposed into <strong>between-group</strong> and <strong>within-group</strong> components, making it useful for understanding whether inequality comes from differences between editor classes or within them. Higher values indicate greater concentration of edits.</div>

```js
withExport(Plot.plot({
  width,
  height: 400,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
  y: {grid: true, label: "Theil T index"},
  marks: [
    Plot.areaY(ineqData, {x: "period", y: "theil", fill: "var(--theme-foreground-focus)", fillOpacity: 0.15}),
    Plot.lineY(ineqData, {x: "period", y: "theil", stroke: "var(--theme-foreground-focus)", strokeWidth: 1.5}),
    Plot.tip(ineqData, Plot.pointerX({x: "period", y: "theil", title: d => `${d.period}\nTheil: ${metricValue(d.theil, 3)}\nEditors: ${fmtNum(d.total_editors)}`}))
  ]
}), ineqData, "theil")
```

<details class="methodology"><summary>How is this calculated?</summary>

`Theil T = (1/n) × Σ (edits_i / mean_edits) × ln(edits_i / mean_edits)`

The Theil T index is an entropy-based inequality measure computed directly from each editor's period total. It is decomposable across populations known to be disjoint. Each identity is assigned one user type per period, so selected type strata are disjoint; all-wiki composition uses disjoint local editor–wiki populations. Gini, Palma, and fragility remain unavailable after composition because Theil's sufficient statistics do not reconstruct a ranked distribution.

</details>
</div>

<!-- ── Palma ──────────────────────────────────────────────── -->

<div class="chart-section">

## Palma Ratio (Top 10% / Bottom 40%)

<div class="note">The <a href="https://en.wikipedia.org/wiki/Palma_ratio">Palma ratio</a> divides the edit share of the <strong>top 10%</strong> of editors by the share of the <strong>bottom 40%</strong>. A ratio above 1 (dashed line) means the most active decile contributes more than the bottom four deciles combined. This metric focuses attention on the tails of the distribution rather than the middle.</div>

```js
ineqData.some(d => Number.isFinite(d.palma)) ? withExport(Plot.plot({
  width,
  height: 400,
  x: {type: "band", tickRotate: -45, tickFilter: (d, i) => i % tickStep === 0},
  y: {grid: true, label: "Palma ratio"},
  marks: [
    Plot.areaY(ineqData, {x: "period", y: "palma", fill: "orange", fillOpacity: 0.2}),
    Plot.lineY(ineqData, {x: "period", y: "palma", stroke: "orange", strokeWidth: 1.5}),
    Plot.ruleY([1], {stroke: "grey", strokeDasharray: "4"}),
    Plot.tip(ineqData, Plot.pointerX({x: "period", y: "palma", title: d => `${d.period}\nPalma: ${metricValue(d.palma, 2)}${Number.isFinite(d.palma) ? `\n${d.palma > 1 ? "Top 10% contribute more than bottom 40%" : "Bottom 40% contribute more than top 10%"}` : ""}`}))
  ]
}), ineqData, "palma") : html`<p role="status">This ranked measure is unavailable for the selected population. Select a single editor type.</p>`
```

<details class="methodology"><summary>How is this calculated?</summary>

`Palma = Edits by top 10% of editors / Edits by bottom 40% of editors`

The Palma ratio is the share of total edits made by the top 10% of editors divided by the share made by the bottom 40%. A Palma ratio greater than 1 means the top decile of editors produces more output than the bottom four deciles combined. This metric was originally proposed in [income inequality](https://en.wikipedia.org/wiki/Economic_inequality) research because the "middle" (deciles 5-9) tends to be stable, so the real action is in the tails.

</details>
</div>
