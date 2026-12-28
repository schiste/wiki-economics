import {editionPartitions} from "./cohort-data.js";
import {aggregateChurn, aggregateGdpByPeriod, aggregateInequalityByPeriod, aggregatePatrolByPeriod} from "../src/components/wiki-scope.js";
import {contentNamespaces} from "../src/components/wiki-projects.js";

const COLUMNS = {
  gdp: ["year_month", "total_edits", "net_bytes", "productive_edits"],
  labor_churn: ["period", "period_type", "active_editors", "arrivals", "departures"],
  inequality: ["period", "theil", "total_editors", "total_edits"],
  patrol: ["year_month", "total_patrols", "patrolled_revisions", "autopatrolled_revisions", "total_revisions"],
};
const YEARLY = new Set(["gdp", "patrol"]);

/** The rows that the Wikipedia overview counts too: registered editors, and content pages where a metric has namespaces. */
function countedRows({metric, wiki, table}) {
  const columns = Object.fromEntries(["wiki", "user_type", "page_namespace", "period_type", ...COLUMNS[metric]].map(name => [name, table.getChild(name)]));
  const content = contentNamespaces(wiki);
  const rows = [];
  for (let i = 0; i < table.numRows; i++) {
    if (columns.wiki.get(i) !== wiki) throw new Error("Mixed wiki overview partition");
    if (columns.user_type && columns.user_type.get(i) !== "registered") continue;
    if (YEARLY.has(metric) ? !columns.year_month.get(i) || !content.includes(columns.page_namespace.get(i)) : columns.period_type.get(i) !== (metric === "inequality" ? "year" : "month")) continue;
    const row = Object.fromEntries(COLUMNS[metric].map(name => {
      const value = columns[name].get(i);
      return [name, typeof value === "bigint" ? Number(value) : value];
    }));
    rows.push(YEARLY.has(metric) ? {...row, period: row.year_month.slice(0, 4)} : row);
  }
  return rows;
}

/** Totals and ranking of one project, in the shape of portfolio.json, which has those of Wikipedia. */
export function projectOverview(directory, projectId, surges) {
  const rows = {gdp: [], labor_churn: [], inequality: [], patrol: []};
  const editions = [];
  for (const partition of editionPartitions(directory, Object.keys(COLUMNS), projectId)) {
    const {metric, wiki, table} = partition;
    const counted = countedRows(partition);
    for (const row of counted) rows[metric].push(row);
    if (metric !== "gdp") continue;
    const months = table.getChild("year_month").toArray().filter(Boolean);
    if (!months.length) continue;
    editions.push({wiki, from: months.reduce((a, b) => a < b ? a : b), through: months.reduce((a, b) => a > b ? a : b), counted});
  }
  if (!editions.length) return JSON.stringify({wikis: []});
  const maxMonth = editions.map(({through}) => through).sort().at(-1);
  // "2025-11" follows a year of twelve months that ends in "2026-10".
  const yearAgo = `${maxMonth.slice(0, 4) - 1}${maxMonth.slice(4)}`;
  const output = aggregateGdpByPeriod(rows.gdp);
  return JSON.stringify({
    wikis: editions.map(({wiki}) => ({wiki})),
    ranking: editions.map(({wiki, counted}) => ({wiki, edits: counted.filter(row => row.year_month > yearAgo).reduce((sum, row) => sum + row.total_edits, 0)}))
      .sort((a, b) => b.edits - a.edits || a.wiki.localeCompare(b.wiki)),
    maxMonth,
    earlierEditions: editions.filter(({through}) => through < maxMonth).map(({wiki, through}) => ({wiki, through})),
    coverageStart: editions.map(({from}) => from).sort()[0],
    output: output.map(({period, total_edits}) => ({period, total_edits})),
    latestOutput: output.at(-1) ?? {},
    latestWorkforce: {},
    latestChurn: aggregateChurn(rows.labor_churn).at(-1) ?? {},
    latestInequality: aggregateInequalityByPeriod(rows.inequality).at(-1) ?? {},
    latestPatrol: aggregatePatrolByPeriod(rows.patrol).at(-1) ?? {},
    topVariation: surges.flatMap(({topVariation}) => topVariation).sort((a, b) => b.wow_change - a.wow_change).slice(0, 5)
      .map(({wiki, page_title, wow_change}) => ({wiki, page_title, wow_change})),
  });
}
