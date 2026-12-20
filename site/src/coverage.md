---
title: Data coverage
toc: false
---

# Data coverage

These are the public editions in the current release. Select a language to inspect its community. Dates show the first and last available months in the activity data. Individual metrics can cover shorter periods.

```js
import {editionName} from "./components/filters.js"
const meta = await FileAttachment("data/meta_labor.json").json()
import {accountReportIndex} from "./components/account-cohorts.js"
const accounts = accountReportIndex(await FileAttachment("account-data.json").json())
const activityRanges = new Map(meta.rangeByWiki.filter(d => d.wiki !== "all").map(d => [d.wiki, d]))
const editions = [...new Set([...activityRanges.keys(), ...accounts.keys()])]
  .map(wiki => activityRanges.get(wiki) ?? {wiki, mn: null, mx: null})
  .sort((a,b) => editionName(a.wiki).localeCompare(editionName(b.wiki)))
```

**${editions.length} editions** · Latest activity through **${meta.maxMonth}**. Each monthly release extends the observation window. A partial year includes only the months processed so far.

```js
html`<table><thead><tr><th>Wikipedia</th><th>Code</th><th>From</th><th>Through</th><th>Registrations</th></tr></thead>
<tbody>${editions.map(d => html`<tr><td><a href=${(activityRanges.has(d.wiki) ? "/labor?wiki=" : "/account-creations?wiki=")+d.wiki}>${editionName(d.wiki)}</a></td><td>${d.wiki}</td><td>${d.mn ?? "—"}</td><td>${d.mx ?? "—"}</td><td>${accounts.has(d.wiki) ? html`<a href=${"/account-creations?wiki=" + d.wiki}>Through ${accounts.get(d.wiki).snapshot}</a>` : "Awaiting report"}</td></tr>`)}</tbody></table>`
```

## Where coverage differs

- [Account creation](/account-creations) covers ${accounts.size} editions with validated registration reports. Each edition has its own logging coverage and observation snapshot.
- [Edit variation](/edit-variation) publishes the 20 largest weekly surges per edition. Filtering by year narrows that list.
- [Patrol](/patrol) relies on local review logs. Logging practices and automated review rights vary by edition and year.
- [Compare editions](/compare) uses a common time window and leaves out the latest potentially incomplete year.

[See the top 50 list and publication status](/#choose-wiki) · [Read the glossary](/learn)
