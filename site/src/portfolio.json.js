// Observable runs this loader against the immutable inputs of each build.
import gdp from "./data/defaults_gdp.json" with {type: "json"}
import labor from "./data/defaults_labor.json" with {type: "json"}
import inequality from "./data/defaults_inequality.json" with {type: "json"}
import patrol from "./data/defaults_patrol.json" with {type: "json"}
import edit_variation from "./data/defaults_edit_variation.json" with {type: "json"}

import {parseWiki} from "./components/wiki-projects.js"

// Other projects have their own overview. Their names here only decide which of those are linked.
const wikis = gdp.wikis.filter(({wiki}) => parseWiki(wiki)?.project.id === "wikipedia")
const ranges = gdp.rangeByWiki.filter(({wiki}) => parseWiki(wiki)?.project.id === "wikipedia")

function pick(row, fields) {
  return Object.fromEntries(fields.map(field => [field, row?.[field]]))
}

const summary = JSON.stringify({
  projects: [...new Set(gdp.wikis.map(({wiki}) => parseWiki(wiki)?.project.id).filter(Boolean))],
  wikis: wikis.map(({wiki}) => ({wiki})),
  maxMonth: gdp.maxMonth,
  earlierEditions: ranges.filter(({mx}) => mx && mx < gdp.maxMonth)
    .map(({wiki, mx}) => ({wiki, through: mx})),
  coverageStart: ranges.map(({mn}) => mn).sort()[0] ?? "—",
  output: gdp.output.map(({period, total_edits}) => ({period, total_edits})),
  latestOutput: pick(gdp.output.at(-1), ["period", "total_edits", "net_bytes", "productive_edits"]),
  latestWorkforce: pick(labor.workforce.at(-1), ["unique_editors"]),
  latestChurn: pick(labor.churn.at(-1), ["period", "active_editors", "arrivals", "departures"]),
  latestInequality: pick(inequality.data.at(-1), ["period", "theil"]),
  latestPatrol: pick(patrol.patrol.at(-1), ["period", "total_patrols", "patrol_coverage_pct", "adjusted_coverage_pct"]),
  topVariation: edit_variation.topVariation.slice(0, 5)
    .map(row => pick(row, ["wiki", "page_title", "wow_change"])),
})
if (Buffer.byteLength(summary) > 30 * 1024) throw new Error("Portfolio exceeds 30 KiB")
process.stdout.write(summary)
