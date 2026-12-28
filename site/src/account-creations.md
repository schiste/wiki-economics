---
title: Account Creation
---

# Account Creation

<div class="page-intro">

Accounts are grouped by registration date. The charts show how many made at least one publicly attributable edit by the end of the data period.

</div>

```js
import * as Inputs from "npm:@observablehq/inputs"
import * as Plot from "npm:@observablehq/plot"
import {compactFilters} from "./components/filter-summary.js"
import {countAxis, fmtNum, toPeriod, createWikiPicker, editionName} from "./components/filters.js"
import {homeEdition, projectOf, rememberedEdition} from "./components/edition-home.js"
import {loadEditions} from "./components/edition-list.js"
import {fullEditionName} from "./components/edition-name.js"
import {loadProjectFile} from "./components/project-files.js"
import {parseWiki} from "./components/wiki-projects.js"
import {periodAxis} from "./components/period-axis.js"
import {withExport, pageExportBar} from "./components/exports.js"
import {ACCOUNT_SCOPE_ALL, ACCOUNT_SCOPE_EXCLUDE_INDEFINITE, applyAccountScope, accountReportIndex} from "./components/account-cohorts.js"

const requestedWiki = new URLSearchParams(location.search).get("wiki")
const [{published}, registrations] = await Promise.all([
  loadEditions(),
  FileAttachment("registrations.json").json(),
  loadProjectFile("accounts", projectOf(rememberedEdition())),
])
const accountWikis = [...new Set([...Object.keys(registrations), ...published,
  ...(/^[a-z0-9_]+$/.test(requestedWiki ?? "") && parseWiki(requestedWiki) ? [requestedWiki] : [])])]
const defaultWiki = homeEdition(Object.keys(registrations))
```

```js
const wikiInput = createWikiPicker(accountWikis, defaultWiki)
display(compactFilters([wikiInput, granInput, scopeInput], (id, period, scope) => [
  editionName(id), "registrations by " + period,
  scope === ACCOUNT_SCOPE_EXCLUDE_INDEFINITE ? "excluding indefinitely blocked accounts" : "including indefinitely blocked accounts"
].join(" · ")))
```

```js
const wiki = Generators.input(wikiInput)
const granularity = Generators.input(granInput)
const accountScope = Generators.input(scopeInput)
```

```js
const reports = accountReportIndex(await loadProjectFile("accounts", projectOf(wiki)))
const report = reports.get(wiki) ?? null
const coverageStart = d3.min(report?.rows ?? [], d => d.year_month)
const coverageEnd = d3.max(report?.rows ?? [], d => d.year_month)
const accountEdition = fullEditionName(wiki)
```

```js
report
  ? html`<div class="note"><strong>Experimental · ${accountEdition}.</strong> Registration cohorts ${coverageStart ?? "—"} to ${coverageEnd ?? "—"}. Edits observed through history snapshot ${report?.snapshot ?? "—"}. Coverage is determined by the available source logs.</div>`
  : html`<div class="note" role="status"><strong>Registration data unavailable for ${accountEdition}.</strong> This edition is awaiting a validated registration report. Choose an edition with published registration data to explore these metrics. <a href="/coverage">Check data coverage</a>.</div>`
```

```js
if (!report) display(!reports.size ? html`<p>No ${projectOf(wiki).name} edition has registration data yet.</p>` : html`<p>Registration data available for ${reports.size} ${projectOf(wiki).name} editions. ${[...reports.keys()].sort().map(code => html`<a href=${"/account-creations?wiki=" + code}>${editionName(code)} </a>`)}</p>`)
```

```js
function shareAccountSelection(input, key) {
  input.addEventListener("input", () => {
    const url = new URL(location.href)
    url.searchParams.set(key, input.value)
    history.replaceState(history.state, "", url)
  })
  return input
}
```

```js
const requestedGranularity = new URLSearchParams(location.search).get("gran")
const granInput = shareAccountSelection(Inputs.select(
  new Map([["Monthly", "month"], ["Quarterly", "quarter"], ["Yearly", "year"]]),
  {label: "Group registrations by", value: ["month", "quarter", "year"].includes(requestedGranularity) ? requestedGranularity : "month"}
), "gran")
```

```js
const requestedScope = new URLSearchParams(location.search).get("accountScope")
const scopeInput = shareAccountSelection(Inputs.radio(new Map([
  ["Include indefinitely blocked", ACCOUNT_SCOPE_ALL],
  ["Exclude indefinitely blocked", ACCOUNT_SCOPE_EXCLUDE_INDEFINITE],
]), {label: "Account scope", value: requestedScope === ACCOUNT_SCOPE_EXCLUDE_INDEFINITE ? requestedScope : ACCOUNT_SCOPE_ALL}), "accountScope")
```

```js
const scopedRows = (report?.rows ?? []).map(row => applyAccountScope(row, accountScope))

const data = d3.rollups(
  scopedRows,
  rows => ({
    accounts_created: d3.sum(rows, d => d.accounts_created),
    accounts_with_edits: d3.sum(rows, d => d.accounts_with_edits),
    accounts_without_edits: d3.sum(rows, d => d.accounts_without_edits),
    indefinitely_blocked_accounts: d3.sum(rows, d => d.indefinitely_blocked_accounts),
    indefinitely_blocked_with_edits: d3.sum(rows, d => d.indefinitely_blocked_with_edits),
    indefinitely_blocked_without_edits: d3.sum(rows, d => d.indefinitely_blocked_without_edits),
    excluded_indefinitely_blocked_accounts: d3.sum(rows, d => d.excluded_indefinitely_blocked_accounts),
    temporary_accounts_excluded: d3.sum(rows, d => d.temporary_accounts_excluded),
  }),
  d => toPeriod(d.year_month, granularity)
).map(([period, counts]) => ({period, wiki, snapshot: report?.snapshot, account_scope: accountScope, ...counts}))
  .sort((a, b) => d3.ascending(a.period, b.period))

const split = data.flatMap(d => [
  {...d, status: "Made at least one edit", accounts: d.accounts_with_edits},
  {...d, status: "No edits in the snapshot", accounts: d.accounts_without_edits},
])
const indefinitelyBlockedSplit = data.flatMap(d => [
  {...d, status: "Made at least one edit", accounts: d.indefinitely_blocked_with_edits},
  {...d, status: "No edits in the snapshot", accounts: d.indefinitely_blocked_without_edits},
])
const totalCreated = d3.sum(data, d => d.accounts_created)
const totalWithEdits = d3.sum(data, d => d.accounts_with_edits)
const totalIndefinitelyBlocked = d3.sum(data, d => d.indefinitely_blocked_accounts)
const totalExcludedIndefinitelyBlocked = d3.sum(data, d => d.excluded_indefinitely_blocked_accounts)
const conversion = totalCreated > 0 ? totalWithEdits / totalCreated : null
const indefiniteBlockRate = totalCreated > 0 ? totalIndefinitelyBlocked / totalCreated : null
const latest = data.at(-1)
const periodTicks = periodAxis(data.map(d => d.period))
```

```js
report ? pageExportBar([
  {name: "account_creations", data},
  {name: "account_creation_edit_split", data: split},
  {name: "account_creation_indefinite_blocks", data: indefinitelyBlockedSplit},
]) : ""
```

```js
const accountSummaryMarkup = report ? html`<div class="kpi-row">
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(latest?.accounts_created)}</div>
    <div class="kpi-label">Latest cohort</div>
    <div class="kpi-sub">${latest?.period ?? "—"}</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${conversion == null ? "—" : (conversion * 100).toFixed(1) + "%"}</div>
    <div class="kpi-label">Ever edited</div>
    <div class="kpi-sub">across observed cohorts</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(accountScope === ACCOUNT_SCOPE_EXCLUDE_INDEFINITE ? totalExcludedIndefinitelyBlocked : totalIndefinitelyBlocked)}</div>
    <div class="kpi-label">${accountScope === ACCOUNT_SCOPE_EXCLUDE_INDEFINITE ? "Indefinitely blocked excluded" : "Indefinitely locally blocked"}</div>
    <div class="kpi-sub">${accountScope === ACCOUNT_SCOPE_EXCLUDE_INDEFINITE ? "removed from every account view" : indefiniteBlockRate == null ? "—" : (indefiniteBlockRate * 100).toFixed(1) + "% of permanent cohorts"}</div>
  </div>
  <div class="kpi-card">
    <div class="kpi-value">${fmtNum(d3.sum(data, d => d.temporary_accounts_excluded))}</div>
    <div class="kpi-label">Temporary accounts excluded</div>
    <div class="kpi-sub">kept outside permanent cohorts</div>
  </div>
</div>` : ""
```

${accountSummaryMarkup}

<div class="chart-section">

## How many accounts are created?

```js
report ? withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 380,
  x: {type: "band", ...periodTicks(width), label: "Creation period"},
  y: {...countAxis.y, label: "Permanent local accounts created", zero: true},
  marks: [
    Plot.areaY(data, {x: "period", y: "accounts_created", fill: "#6baed6", fillOpacity: 0.2}),
    Plot.lineY(data, {x: "period", y: "accounts_created", stroke: "#2171b5", strokeWidth: 1.6}),
    Plot.tip(data, Plot.pointerX({x: "period", y: "accounts_created", title: d => `${d.period}\nCreated: ${fmtNum(d.accounts_created)}`})),
    Plot.ruleY([0]),
  ]
}), data, "account_creations") : ""
```

</div>

<div class="chart-section">

## How many accounts remain indefinitely locally blocked?

<div class="note">${accountScope === ACCOUNT_SCOPE_EXCLUDE_INDEFINITE ? "Indefinitely blocked accounts are excluded by the current account scope. Include them to view their counts." : "Blocked accounts remain split by whether a public edit can be attributed to them."}</div>

```js
report && accountScope !== ACCOUNT_SCOPE_EXCLUDE_INDEFINITE ? withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 400,
  color: {legend: true, domain: ["Made at least one edit", "No edits in the snapshot"], range: ["#7f1d1d", "#fca5a5"]},
  x: {type: "band", ...periodTicks(width), label: "Creation period"},
  y: {...countAxis.y, label: "Accounts indefinitely locally blocked at cutoff", zero: true},
  marks: [
    Plot.barY(indefinitelyBlockedSplit, {x: "period", y: "accounts", fill: "status", order: ["Made at least one edit", "No edits in the snapshot"]}),
    Plot.tip(indefinitelyBlockedSplit, Plot.pointerX({x: "period", y: "accounts", fill: "status", title: d => `${d.period}\n${d.status}: ${fmtNum(d.accounts)}\nIndefinitely blocked: ${fmtNum(d.indefinitely_blocked_accounts)}`})),
    Plot.ruleY([0]),
  ]
}), indefinitelyBlockedSplit, "account_creation_indefinite_blocks") : ""
```

</div>

<div class="chart-section">

## How many new accounts start editing?

<div class="note">${accountEdition} · Selected permanent-account scope · Through ${report?.snapshot ?? "—"}. All cohorts have the same observation cutoff. Recent accounts have had less time to make a first edit.</div>

```js
const registrationOutcomes = [
  {outcome: "Ever edited", accounts: totalWithEdits},
  {outcome: "No observed edit", accounts: totalCreated - totalWithEdits},
].map(d => ({...d, share: totalCreated > 0 ? d.accounts / totalCreated : null}))
```

```js
totalCreated > 0 ? withExport(Plot.plot({
  width,
  height: 180,
  marginLeft: 130,
  y: {label: null, domain: ["Ever edited", "No observed edit"]},
  x: {label: "Share of permanent accounts", domain: [0, 100], tickFormat: d => d + "%"},
  color: {legend: true, domain: ["Ever edited", "No observed edit"], range: ["#258b80", "#858c95"]},
  marks: [
    Plot.barX(registrationOutcomes, {x: d => d.share * 100, y: "outcome", fill: "outcome"}),
    Plot.tip(registrationOutcomes, Plot.pointer({x: d => d.share * 100, y: "outcome", title: d => `${d.outcome}\n${fmtNum(d.accounts)} of ${fmtNum(totalCreated)} accounts\n${(d.share * 100).toFixed(1)}%`})),
  ],
}), registrationOutcomes, "registration_outcomes") : ""
```

```js
report ? Inputs.table(registrationOutcomes, {
  header: {outcome: "After registration", accounts: "Accounts", share: "Share of all created"},
  format: {share: d => d === null ? "—" : (100 * d).toFixed(1) + "%"},
}) : ""
```

### Registrations and first-edit outcomes over time

```js
report ? withExport(Plot.plot({
  width,
  marginLeft: countAxis.marginLeft,
  height: 400,
  color: {legend: true, domain: ["Made at least one edit", "No edits in the snapshot"], range: ["#2171b5", "#cbd5e1"]},
  x: {type: "band", ...periodTicks(width), label: "Creation period"},
  y: {...countAxis.y, label: "Permanent local accounts", zero: true},
  marks: [
    Plot.barY(split, {x: "period", y: "accounts", fill: "status", order: ["Made at least one edit", "No edits in the snapshot"]}),
    Plot.tip(split, Plot.pointerX({x: "period", y: "accounts", fill: "status", title: d => `${d.period}\n${d.status}: ${fmtNum(d.accounts)}\nCohort total: ${fmtNum(d.accounts_created)}`})),
    Plot.ruleY([0]),
  ]
}), split, "account_creation_edit_split") : ""
```

### Share of each cohort that ever edits

```js
const firstEditShares = data.map(d => ({...d, share: d.accounts_created ? d.accounts_with_edits / d.accounts_created : null}))
```

```js
report ? withExport(Plot.plot({
  width,
  height: 320,
  marginLeft: 55,
  x: {type: "band", ...periodTicks(width), label: "Creation period"},
  y: {grid: true, tickFormat: d => (100 * d).toFixed(0) + "%", label: "Ever edited", domain: [0, 1]},
  marks: [
    Plot.lineY(firstEditShares, {x: "period", y: "share", stroke: "#258b80", strokeWidth: 2}),
    Plot.tip(firstEditShares.filter(d => d.share !== null), Plot.pointerX({x: "period", y: "share", title: d => `${d.period}\n${(d.share * 100).toFixed(1)}% ever edited\n${fmtNum(d.accounts_with_edits)} of ${fmtNum(d.accounts_created)} accounts`})),
  ],
}), firstEditShares, "account_creation_first_edit_share") : ""
```

${html`<p>The account-creation report tracks whether registrants ever edit. Explore subsequent activity in the <a href=${"/cohorts?wiki=" + wiki}>${accountEdition} editor cohorts dashboard</a>, which groups editors by first edit year rather than registration date.</p>`}

<details class="methodology"><summary>Definition and limitations</summary>

`Accounts created = Accounts with edits + Accounts without edits`

The **Account scope** filter applies before monthly cohorts are grouped into quarters or years and affects every account KPI, graph, tooltip, and CSV on this page. “Exclude indefinitely blocked” subtracts the exact blocked-with-edits and blocked-without-edits subsets, preserving the displayed cohort identity `Accounts created = Accounts with edits + Accounts without edits`. Temporary accounts remain excluded under either setting.

Account creation comes from Wikimedia's snapshot-pinned `newusers` logging records. When the dump contains repeated creation records for one stable local user ID, the earliest observed creation month is used once. Legacy records without a target ID use the unique creation-log ID and target username, and are matched to revisions by historical or current username. Redacted legacy records without any public target identity are counted as creations but cannot match an edit or block.

“Indefinitely locally blocked” means the latest matching public local `block`, `reblock`, or `unblock` transition at the **${report?.snapshot ?? "—"}** cutoff leaves an indefinite block in force. It is not a claim that the account is community-banned or globally locked/blocked, and it can include indefinite partial blocks. Hidden targets and username histories unavailable in public data cannot be matched.

“Without edits” means no matching public revision through **${report?.snapshot ?? "—"}**, not necessarily no private, suppressed, renamed, or future activity. Temporary accounts and later duplicate stable-ID records are excluded from every permanent-account cohort. Logging coverage begins when the wiki's public account-creation log becomes available.

${report ? html`<p>Source: ${wiki} logging dump ${report.logging_dump_date} · history snapshot ${report.snapshot} · algorithm ${report.metric_version} · license ${report.license_spdx}.</p>` : ""}

</details>

</div>
