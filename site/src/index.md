---
title: Wikipedia overview
toc: false
---

```js
import {withExport, pageExportBar} from "./components/exports.js"
import {html} from "npm:htl@1.0.0"
import {articleUrl} from "./components/article-url.js"
import {homeEdition, projectOf, rememberedEdition} from "./components/edition-home.js"
import {languageName} from "./components/edition-name.js"
import {fmtBytes, fmtNum, createWikiPicker, editionName} from "./components/filters.js"
import {contentNote} from "./components/namespace-labels.js"
import {projectTabs} from "./components/project-tabs.js"
import {loadProjectFile} from "./components/project-files.js"
import {PROJECTS, parseWiki} from "./components/wiki-projects.js"
import {periodAxis} from "./components/period-axis.js"

const wikipedias = await loadProjectFile("overview", PROJECTS[0])
const address = new URLSearchParams(location.search)
// A link to one edition, such as a search result, opens the page of its project.
const requestedProject = address.get("project") ?? (address.has("wiki") ? projectOf(address.get("wiki")).id : null)
// Totals always belong to one project. Numbers of several projects are never added up.
const project = PROJECTS.find(({id}) => id === requestedProject && wikipedias.projects.includes(id)) ?? PROJECTS[0]
const isWikipedia = project.id === "wikipedia"
if (!isWikipedia) document.title = document.title.replace("Wikipedia", project.name)
const portfolio = isWikipedia ? wikipedias : await loadProjectFile("overview", project)
const ranking = await FileAttachment("top-wikipedias.json").json()
const {coverageStart, latestOutput, latestWorkforce, latestChurn, latestInequality, latestPatrol, topVariation} = portfolio

const top50Wikis = ranking.editions.map(({rank, code, name}) => ({
  rank,
  code,
  wiki: `${code.replaceAll("-", "_")}wiki`,
  name,
}))
const top50WikiIds = new Set(top50Wikis.map(({wiki}) => wiki))
const publishedWikiIds = new Set((portfolio.wikis ?? []).map(({wiki}) => wiki))
const wikis = (portfolio.wikis ?? []).map(({wiki}) => ({wiki, name: editionName(wiki)}))
const shownWikiIds = isWikipedia ? top50WikiIds : new Set((portfolio.ranking ?? []).slice(0, 50).map(({wiki}) => wiki))
const outsideTop50 = wikis.filter(({wiki}) => !shownWikiIds.has(wiki))
  .sort((a, b) => a.name.localeCompare(b.name))
const publishedTop50Count = top50Wikis.filter(({wiki}) => publishedWikiIds.has(wiki)).length
const productiveShare = latestOutput.total_edits > 0
  ? latestOutput.productive_edits / latestOutput.total_edits * 100
  : null
const wikiIds = wikis.map(d => d.wiki)
// Outside Wikipedia the chosen edition goes in the address, so that every link on this page leads to it.
const picker = createWikiPicker(wikiIds, homeEdition(wikiIds, rememberedEdition()), !isWikipedia)
const largest = (portfolio.ranking ?? []).map(({wiki, edits}, i) => ({wiki, edits, rank: i + 1, name: languageName(parseWiki(wiki).language)}))
const openEdition = html`<a class="portfolio-action primary">View community</a>`
function updateDestination() {
  openEdition.href = "/labor?wiki=" + encodeURIComponent(picker.value)
}
picker.addEventListener("input", updateDestination)
updateDestination()

function pct(value, digits = 1) {
  return Number.isFinite(value) ? `${value.toFixed(digits)}%` : "—"
}

function displayTitle(title) {
  return String(title ?? "").replaceAll("_", " ")
}
```

<header class="portfolio-hero">
  ${projectTabs(wikipedias.projects, project, ({id}) => id === "wikipedia" ? "/" : "/?project=" + id)}
  <h1>Who builds ${project.name}?</h1>
  <p class="portfolio-deck">Editing activity across ${wikis.length} ${wikis.length === 1 ? "edition" : "editions"}, from ${coverageStart} to ${portfolio.maxMonth ?? "the latest available month"}. ${wikis.some(({wiki}) => contentNote(wiki)) ? contentNote(wikis.find(({wiki}) => contentNote(wiki)).wiki) : ""}</p>

  ${portfolio.earlierEditions.length ? html`<details class="portfolio-earlier"><summary>${portfolio.earlierEditions.length} editions have no data for ${portfolio.maxMonth}</summary>
    <p>Some editions are closed, or had no edits that month. Their last month with data: ${portfolio.earlierEditions.map(({wiki, through}) => editionName(wiki) + " " + through).join(", ")}.</p></details>` : ""}
  <div class="portfolio-actions">
    ${picker}
    ${openEdition}
    <a class="portfolio-action" href="/compare">Compare editions</a>
    <a class="portfolio-action" href="#dimensions">Browse charts</a>
    <a class="portfolio-action" href="/experiments">Try the experiments</a>
  </div>
</header>

```js
pageExportBar([{name: "annual_edits", data: portfolio.output ?? []}])
```

<section class="portfolio-ledger" aria-labelledby="portfolio-pulse">
  <div class="portfolio-section-heading">
    <div>
      <h2 id="portfolio-pulse">Editing activity</h2>
      <p>Each editor counts once per edition. Annual totals include only the months published so far.</p>
    </div>
  </div>

  <div class="portfolio-ledger-row">
    <div class="portfolio-ledger-name">Production</div>
    <div class="portfolio-ledger-stat"><strong>${fmtNum(latestOutput.total_edits)}</strong><span>edits in ${latestOutput.period ?? "latest year"}</span></div>
    <div class="portfolio-ledger-stat"><strong>${fmtBytes(latestOutput.net_bytes)}</strong><span>net content retained</span></div>
    <div class="portfolio-ledger-stat"><strong>${pct(productiveShare)}</strong><span>productive edits</span></div>
    <a href="/gdp">Content history</a>
  </div>

  <div class="portfolio-ledger-row">
    <div class="portfolio-ledger-name">Community</div>
    <div class="portfolio-ledger-stat"><strong>${fmtNum(latestChurn.active_editors ?? latestWorkforce.unique_editors)}</strong><span>active editors across editions</span></div>
    <div class="portfolio-ledger-stat"><strong>${fmtNum(latestChurn.arrivals)}</strong><span>arrivals in ${latestChurn.period ?? "latest month"}</span></div>
    <div class="portfolio-ledger-stat"><strong>${latestChurn.period ?? "—"}</strong><span>community reporting month</span></div>
    <a href="/labor">Editor activity</a>
  </div>

  <div class="portfolio-ledger-row">
    <div class="portfolio-ledger-name">Review</div>
    <div class="portfolio-ledger-stat"><strong>${fmtNum(latestPatrol.total_patrols)}</strong><span>patrol actions in ${latestPatrol.period ?? "latest year"}</span></div>
    <div class="portfolio-ledger-stat"><strong>${pct(latestPatrol.patrol_coverage_pct)}</strong><span>explicit patrol coverage</span></div>
    <div class="portfolio-ledger-stat"><strong>${pct(latestPatrol.adjusted_coverage_pct)}</strong><span>including autopatrol</span></div>
    <a href="/patrol">Patrol history</a>
  </div>
</section>

<section class="portfolio-figure" aria-labelledby="production-history">
  <div class="portfolio-section-heading">
    <div>
      <h2 id="production-history">Combined production history</h2>
      <p>Annual edits summed across the managed editions; the latest year may be partial.</p>
    </div>
  </div>

```js
import * as Plot from "npm:@observablehq/plot"

display(withExport(Plot.plot({
  width,
  height: 330,
  marginLeft: 64,
  x: {type: "point", ...periodAxis((portfolio.output ?? []).map(d => String(d.period)))(width)},
  y: {grid: true, label: "Edits", tickFormat: fmtNum},
  marks: [
    Plot.areaY(portfolio.output ?? [], {x: "period", y: "total_edits", fill: "var(--wk-blue)", fillOpacity: 0.13}),
    Plot.lineY(portfolio.output ?? [], {x: "period", y: "total_edits", stroke: "var(--wk-blue)", strokeWidth: 2.2}),
    Plot.dot((portfolio.output ?? []).slice(-1), {x: "period", y: "total_edits", fill: "var(--wk-coral)", r: 4}),
    Plot.tip(portfolio.output ?? [], Plot.pointerX({x: "period", y: "total_edits", title: d => d.period + " · " + d.total_edits.toLocaleString() + " edits"})),
    Plot.ruleY([0]),
  ],
}), portfolio.output, "annual_edits"))
```
</section>

<section class="portfolio-split">
  <div class="portfolio-concentration">
    <div class="portfolio-section-heading compact">
      <div>
        <h2>Concentration</h2>
        <p>A higher Theil index means a smaller share of editors makes more of the edits.</p>
      </div>
    </div>
    <div class="portfolio-theil">
      <strong>${Number.isFinite(latestInequality.theil) ? latestInequality.theil.toFixed(3) : "—"}</strong>
      <span>Combined Theil index · ${latestInequality.period ?? "latest year"}</span>
    </div>
    <p>The Gini, Palma and fragility measures are available for individual editions.</p>
    <a class="portfolio-text-link" href="/inequality">View edit distribution</a>
  </div>

  <div class="portfolio-movements">
    <div class="portfolio-section-heading compact">
      <div>
        <h2>Largest weekly surges</h2>
        <p>Biggest increases over the previous week across the full published history.</p>
      </div>
    </div>
    <ol>
      ${topVariation.map(row => html`<li>
        <span>${parseWiki(row.wiki).language}</span>
        <a href=${articleUrl(row.wiki, row.page_title)} target="_blank" rel="noopener noreferrer">${displayTitle(row.page_title)}</a>
        <strong>+${fmtNum(row.wow_change)}</strong>
      </li>`)}
    </ol>
    <a class="portfolio-text-link" href="/edit-variation">View weekly changes</a>
  </div>
</section>

<section id="dimensions" class="portfolio-explore">
  <div class="portfolio-section-heading">
    <div>
      <h2>Charts by topic</h2>
      <p><a href="/learn">How to read the charts</a></p>
    </div>
  </div>
  <div class="portfolio-dimensions">
    <a href="/gdp"><strong>Content production</strong><small>How much content survives deletions?</small></a>
    <a href="/labor"><strong>Community</strong><small>Is the editing community growing?</small></a>
    <a href="/cohorts"><strong>Editor cohorts</strong><small>How many newcomers stay?</small></a>
    <a href="/inequality"><strong>Edit distribution</strong><small>Who makes half the edits?</small></a>
    <a href="/patrol"><strong>Patrol</strong><small>How quickly are edits reviewed?</small></a>
    <a href="/business"><strong>Community health</strong><small>How many edits are reverted?</small></a>
    <a href="/edit-variation"><strong>Edit variation</strong><small>Which pages saw the biggest spikes?</small></a>
    <a href="/account-creations"><strong>Account creation</strong><small>How many new accounts start editing?</small></a>
    <a href="/compare"><strong>Compare editions</strong><small>How do communities differ?</small></a>
  </div>
</section>

<section id="choose-wiki" class="portfolio-wikis">
  <div class="portfolio-section-heading">
    <div>
      <h2>${isWikipedia ? "Top 50 Wikipedia editions" : "Busiest " + project.name + " editions"}</h2>
      <p>${isWikipedia ? publishedTop50Count + " of the 50 largest editions have published data. Other links open Wikipedia."
        : "Ranked by edits to content pages by registered editors in the 12 months to " + portfolio.maxMonth + "."}</p>
    </div>
  </div>
  <div class="portfolio-wiki-grid">
    ${isWikipedia ? top50Wikis.map(({rank, code, wiki, name}) => {
      const isPublished = publishedWikiIds.has(wiki)
      return html`<a class=${isPublished ? "is-published" : "is-unpublished"}
        href=${isPublished ? `/gdp?wiki=${wiki}` : `https://${code}.wikipedia.org`}>
      <span class="portfolio-wiki-rank">${rank}</span>
      <strong>${name}</strong>
      <small>${code} · ${isPublished ? "Activity" : "Visit Wikipedia"}</small>
    </a>`
    }) : largest.slice(0, 50).map(({wiki, edits, rank, name}) => html`<a class="is-published" href=${`/gdp?wiki=${wiki}`}>
      <span class="portfolio-wiki-rank">${rank}</span>
      <strong>${name}</strong>
      <small>${parseWiki(wiki).language.replaceAll("_", "-")} · ${fmtNum(edits)} edits</small>
    </a>`)}
  </div>
  ${outsideTop50.length ? html`<details class="portfolio-extra-wikis"><summary>${outsideTop50.length} smaller editions</summary>
    <ul>${outsideTop50.map(({wiki, name}) => html`<li><a href=${`/gdp?wiki=${wiki}`}>${name}</a></li>`)}</ul></details>` : ""}
  <p class="portfolio-ranking-note">${isWikipedia ? html`Ranking by article count from <a href="https://meta.wikimedia.org/wiki/List_of_Wikipedias">Wikimedia Meta-Wiki</a>, checked ${ranking.rankedOn}. ` : ""}We update the charts after checking each monthly data release.</p>
</section>

<div class="portfolio-method-note">
  <strong>How to read this page.</strong> An editor who contributes to three editions counts three times in the combined figures. We calculate the Theil index from the combined data.
</div>
