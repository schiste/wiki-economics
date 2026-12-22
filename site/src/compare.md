---
title: Compare Wikipedias
---

# Compare Wikipedias

<div class="page-intro">

Select two to five editions. Compare editor counts, percentages or changes from a shared baseline. Retention counts editors who edited in the selected year or later.

</div>

```js
import {filterSummary} from "./components/filter-summary.js"
import {editionName} from "./components/filters.js"
import {comparisonYears, readComparison, comparisonURL, comparisonSeries} from "./components/compare.js"
import {withExport, pageExportBar} from "./components/exports.js"

const editions = await FileAttachment("cohort-data.json").json()
const wikis = Object.keys(editions).filter(wiki => editions[wiki].history.length)
  .sort((a, b) => editionName(a).localeCompare(editionName(b)))
const years = comparisonYears(editions, wikis)
const initial = readComparison(location.search, wikis, years)
const boxes = wikis.map(wiki => html`<input type="checkbox" value=${wiki} checked=${initial.wikis.includes(wiki)}>`)
const metricInput = html`<select aria-label="Metric">
  <option value="newcomers" selected=${initial.metric === "newcomers"}>New editors by first edit year</option>
  <option value="retention" selected=${initial.metric === "retention"}>Editor survival by cohort age</option>
</select>`
const modeInput = html`<select aria-label="Measurement">
  ${[["absolute", "Absolute counts"], ["relative", "Relative (%)"], ["indexed", "Indexed (baseline = 100)"]].map(([value, name]) =>
    html`<option value=${value} selected=${initial.mode === value}>${name}</option>`)}
</select>`
const cohortInput = html`<select aria-label="First-edit cohort">
  ${[...years].reverse().map(year => html`<option value=${year} selected=${initial.cohort === year}>${year}</option>`)}
</select>`
const cohortLabel = html`<label class="comparison-option">First-edit cohort ${cohortInput}</label>`
const status = html`<span role="status"></span>`
const controls = html`<form class="filters-bar comparison-controls" aria-label="Comparison filters">
  <div class="filter-fields">
  <fieldset class="comparison-wikis"><legend>Wikipedia editions</legend>
    <div>${boxes.map(box => html`<label>${box}${editionName(box.value)}</label>`)}</div>
  </fieldset>
  <div class="comparison-options">
    <label class="comparison-option">Metric ${metricInput}</label>
    <label class="comparison-option">Measurement ${modeInput}</label>
    ${cohortLabel}
  </div>
  </div>
  ${filterSummary(status)}
</form>`
Object.defineProperty(controls, "value", {
  get: () => ({
    wikis: boxes.filter(box => box.checked).map(box => box.value),
    metric: metricInput.value,
    mode: modeInput.value,
    cohort: cohortInput.value ? Number(cohortInput.value) : undefined,
  }),
})
function syncComparison() {
  const selection = controls.value
  for (const box of boxes) box.disabled = selection.wikis.length >= 5 && !box.checked
  cohortLabel.hidden = selection.metric !== "retention"
  status.textContent = selection.wikis.length < 2
    ? "Showing no comparison. Choose at least two editions."
    : ["Showing " + selection.wikis.map(editionName).join(", "),
       selection.metric === "retention" ? "Survival of the " + selection.cohort + " cohort" : "New editors",
       modeInput.selectedOptions[0].textContent].join(" · ")
  history.replaceState(history.state, "", comparisonURL(location.href, selection))
}
controls.addEventListener("input", syncComparison)
controls.addEventListener("submit", event => event.preventDefault())
syncComparison()
display(controls)
```

```js
const selection = Generators.input(controls)
```

```js
const {rows, baseline, cutoff} = comparisonSeries(editions, selection)
const points = rows.filter(row => Number.isFinite(row.value))
const relative = selection.mode === "relative"
const indexed = selection.mode === "indexed"
const retention = selection.metric === "retention"
const xLabel = retention ? "Years since first edit" : "First-edit year"
const title = retention ? "How long do editing histories extend?" : "How many new editors join?"
const unit = relative ? (retention ? "Survival through year (%)" : "New editors (% of observed population)")
  : indexed ? "Index (baseline = 100)" : "Editors"
const editionsCompared = selection.wikis.map(editionName).join(", ")
const count = number => number === null ? "Unavailable" : number.toLocaleString()
const format = number => !Number.isFinite(number) ? "Unavailable"
  : relative ? number.toLocaleString(undefined, {maximumFractionDigits: 2}) + "%"
  : number.toLocaleString(undefined, {maximumFractionDigits: indexed ? 2 : 0})
const initialCohorts = retention ? rows.filter(row => row.x === 0) : []
const smallCohorts = initialCohorts.filter(row => row.population !== null && row.population < 100)
const context = selection.wikis.length < 2 ? "Select at least two editions."
  : editionsCompared + " · Registered editors · " + (retention ? selection.cohort + " first-edit cohort · " : "")
    + (cutoff === null ? "No complete years" : "Complete years through " + cutoff)
```

<div class="chart-section">

```js
if (points.length) display(pageExportBar([{name: "comparison", data: rows}]))
```

## Compare editor histories

```js
display(html`<h3>${title}</h3><div class="note">${context}</div>`)
if (retention && initialCohorts.length) {
  display(html`<div class="note">
    <strong>Original first-edit cohorts (Year 0)</strong>
    <ul>${initialCohorts.map(row => html`<li>${editionName(row.wiki)} · ${count(row.population)} editors</li>`)}</ul>
    <p>Survival through a year includes editors whose last observed edit falls in that year or later. Editors may return after a gap, so this measures how far editing histories extend. See <a href="./labor">Community</a> for yearly active editors.</p>
    ${smallCohorts.length ? html`<p><strong>Small cohorts.</strong> ${smallCohorts.map(row => editionName(row.wiki) + " (one editor represents " + (100 / row.population).toLocaleString(undefined, {maximumFractionDigits: 2}) + " percentage points)").join("; ")}. Early histories may also have incomplete coverage. Interpret these rates with their cohort sizes.</p>` : ""}
  </div>`)
}
```

```js
if (points.length) {
  const colors = ["#377eb8", "#db7542", "#2c956f", "#9d70b4", "#b8a13b"]
  const patterns = [null, "7,3", "2,3", "10,4,2,4", "4,4"]
  const symbols = ["circle", "square", "diamond", "triangle", "cross"]
  const positions = [...new Set(rows.map(row => row.x))].sort((a, b) => a - b)
  const step = Math.max(1, Math.ceil(positions.length / 6))
  const ticks = positions.filter((_, index) => index % step === 0 || index === positions.length - 1)
  const plot = Plot.plot({
    width,
    height: 380,
    marginLeft: 72,
    marginRight: 22,
    marginBottom: 52,
    ariaLabel: title,
    ariaDescription: context + ". A data table follows the chart.",
    x: {type: "linear", label: xLabel, tickFormat: d => retention ? "Year " + d : String(d), ticks},
    y: {label: unit, grid: true, zero: true, ...(retention && relative ? {domain: [0, 100]} : {}), tickFormat: d => relative ? d + "%" : d.toLocaleString()},
    color: {domain: selection.wikis, range: colors},
    marks: [
      ...(indexed ? [Plot.ruleY([100], {strokeDasharray: "4"})] : []),
      ...selection.wikis.flatMap((wiki, index) => {
        const observations = rows.filter(row => row.wiki === wiki)
        const observed = observations.filter(row => Number.isFinite(row.value))
        return [
          Plot.lineY(observations, {
            x: "x", y: row => row.value ?? NaN, stroke: "wiki", strokeWidth: 2.5,
            strokeDasharray: patterns[index] ?? undefined,
          }),
          Plot.dot(observed, {x: "x", y: "value", fill: "wiki", symbol: symbols[index], r: 3.5}),
        ]
      }),
      Plot.tip(points, Plot.pointer({
        x: "x", y: "value", title: row => [
          editionName(row.wiki), retention ? "Year " + row.x + " (" + row.year + ")" : String(row.year),
          format(row.value), "Editors " + count(row.editors),
          (retention ? "Initial cohort " : "Observed editors to date ") + count(row.population)
        ].join("\n"),
      })),
    ],
  })
  const legend = html`<div class="series-switches" aria-label="Wikipedia series"></div>`
  selection.wikis.forEach((wiki, i) => {
    const button = html`<button class="view-action" type="button" aria-pressed="true"><span style=${"color:" + colors[i]}>${["●", "■", "◆", "▲", "✚"][i]}</span> ${editionName(wiki)}</button>`
    button.onclick = () => {
      const shown = button.getAttribute("aria-pressed") !== "true"
      button.setAttribute("aria-pressed", String(shown))
      for (const mark of plot.querySelectorAll("[fill], [stroke]")) {
        if ([mark.getAttribute("fill"), mark.getAttribute("stroke")].includes(colors[i])) mark.style.visibility = shown ? "" : "hidden"
      }
    }
    legend.append(button)
  })
  display(html`<div>${legend}${withExport(plot, rows, "wikipedia_comparison_" + selection.metric + "_" + selection.mode)}</div>`)
} else {
  display(html`<p role="status">${selection.wikis.length < 2 ? "Choose at least two editions."
    : indexed ? "No common year with positive counts for every selected edition. Choose other editions, a different cohort or a different measurement."
    : "No comparable observations for this selection."}</p>`)
}
```

```js
if (indexed && baseline !== null) display(html`<p class="note">Each edition equals 100 in ${retention ? "Year " + baseline : baseline}, the earliest observation with a positive count for every selected edition. Earlier years are shown against that same baseline.</p>`)
```

```js
if (points.length) {
  const unavailable = selection.wikis.filter(wiki => !points.some(row => row.wiki === wiki))
  if (unavailable.length) display(html`<p class="note" role="status">No data for this selection in ${unavailable.map(editionName).join(", ")}.</p>`)
}
```

<details class="methodology">
<summary>How to read this chart</summary>

New editors are registered editors with their first observed edit in the selected calendar year. Relative values show their share of all registered editors who made their first observed edit by the end of that year.

Survival compares editors from the same observed first-edit year. Year 0 is the first-edit year, when every editor in the original cohort counts as a survivor. Year 1 is the calendar year following it. An editor survives through a year if their last observed edit is in that year or later, even after periods without activity. Relative values divide survivors by the same original first-edit cohort size at every observed age. This measures the reach of editing histories and differs from the number of editors who edited during a given year.

Indexed values divide each edition's observed count by its own count at the earliest common positive observation and multiply by 100. Values above 100 indicate an increase relative to that baseline. The chart covers every year that any selected edition has, so an edition that started later begins later on the chart. The latest observed calendar year of each edition may be partial and is left out. Blank observations are unavailable. An observed zero represents a cohort with no surviving editors. Small early cohorts and gaps in historical coverage can make cross-edition rates unstable.

</details>

<details>
<summary>View underlying data</summary>

```js
if (rows.length) display(Inputs.table(rows.map(row => ({
  edition: editionName(row.wiki),
  year: row.year,
  period: retention ? row.x : row.year,
  editors: row.editors,
  population: row.population,
  measurement: format(row.value),
})), {
  header: {
    edition: "Wikipedia", year: "Calendar year",
    period: retention ? "Cohort age" : "First-edit year",
    editors: "Editors", population: retention ? "Initial cohort" : "Observed population",
    measurement: unit,
  },
  columns: ["edition", ...(retention ? ["year"] : []), "period", "editors", "population", "measurement"],
  format: {editors: count, population: count},
}))
```

</details>

</div>

Explore individual editions in [Editor Cohorts](./cohorts) and [Community](./labor).
