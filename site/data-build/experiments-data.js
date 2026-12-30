import {existsSync, readFileSync} from "node:fs";
import path from "node:path";
import {editionPartitions} from "./cohort-data.js";
import {directionsOf} from "../src/components/tree-directions.js";
import {PROJECTS} from "../src/components/wiki-projects.js";

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const SURGES_PER_EDITION = 20;
/** The score plays the largest editions only; nothing else reads monthly edits. */
const SCORE_VOICES = 40;

/** Months since January 2001, the month Wikipedia started. */
function monthIndex(month) {
  const match = MONTH.exec(month);
  if (!match || match[1] < "2001") throw new Error("Invalid experiment month " + month);
  return (Number(match[1]) - 2001) * 12 + Number(match[2]) - 1;
}

/** Edits per year and direction of the tree, counted by src/article_themes. */
function themeReport(directory, wiki, directions) {
  const file = path.join(directory, wiki, "article_themes.json");
  if (!existsSync(file)) return null;
  const report = JSON.parse(readFileSync(file, "utf8"));
  const columns = directions.map(({id}) => report.themes.indexOf(id));
  if (report.schema_version !== 1 || report.wiki !== wiki || report.start !== "2001-01" ||
      report.themes.length !== directions.length || columns.includes(-1)) throw new Error("Invalid article themes for " + wiki);
  const yearly = months => Array.from({length: Math.ceil(months.length / 12)}, (_, year) =>
    columns.map(column => months.slice(year * 12, year * 12 + 12).reduce((sum, month) => sum + month[column], 0)));
  const drawn = {people: yearly(report.people), bots: yearly(report.bots), months: report.people.length, surges: report.surges};
  // Edits by people and by bots on pages that no longer exist. Older reports count them as "other".
  if (report.gone) drawn.gone = drawn.people.map((_, year) => [0, 1].map(who =>
    report.gone.slice(year * 12, year * 12 + 12).reduce((sum, month) => sum + month[who], 0)));
  return drawn;
}

/** The direction that places a page on the tree. Being about a person says least, so it comes last. */
function surgeTheme(themes, directions) {
  return directions.findIndex(({id}) => id === (themes.find(theme => theme !== "people") ?? themes[0] ?? "other"));
}

/** Everything the experiments page draws for one project, small enough to load at once. */
export function experimentsData(directory, projectId = "wikipedia") {
  const directions = directionsOf(PROJECTS.find(({id}) => id === projectId));
  const editions = Object.create(null);
  let months = 0;
  for (const {metric, wiki, table} of editionPartitions(directory, ["gdp", "labor_cohorts", "inequality"], projectId)) {
    const edition = editions[wiki] ??= {people: [], bots: [], classes: {}, crowd: [], surges: []};
    // Read whole columns: one object per row made this step three times slower.
    const column = name => table.getChild(name).toArray();
    if (column("wiki").some(value => value !== wiki)) throw new Error("Mixed wiki experiment partition");
    if (metric === "gdp") {
      const [month, type, edits] = ["year_month", "user_type", "total_edits"].map(column);
      month.forEach((value, i) => {
        const index = monthIndex(value);
        const series = type[i] === "bot" ? edition.bots : edition.people;
        series[index] = (series[index] ?? 0) + Number(edits[i]);
        months = Math.max(months, index + 1);
      });
    } else if (metric === "inequality") {
      const [month, period, type, editors, core] = ["year_month", "period_type", "user_type", "total_editors", "min_editors_50pct"].map(column);
      month.forEach((value, i) => {
        if (period[i] === "month" && type[i] === "registered") edition.crowd[monthIndex(value)] = [Number(editors[i]), Number(core[i])];
      });
    } else {
      // classes[2010][3] is how many 2010 newcomers edited in 2013 or later.
      const [joined, year, initial, survived] = ["cohort_year", "year", "initial_editors", "survived_editors"].map(column);
      joined.forEach((value, i) => {
        const stayed = edition.classes[value] ??= [Number(initial[i])];
        const age = Number(year[i]) - Number(value);
        if (age > 0) stayed[age] = Number(survived[i]);
      });
    }
  }
  const {byWiki} = JSON.parse(readFileSync(path.join(directory, "defaults_edit_variation.json"), "utf8"));
  for (const {topVariation} of byWiki) {
    for (const {wiki, week_start, page_title, edits} of topVariation) {
      const surges = editions[wiki]?.surges;
      const index = surges && monthIndex(week_start.slice(0, 7));
      // The combined ranking repeats pages already listed under their edition.
      if (!surges || surges.length === SURGES_PER_EDITION || index >= months ||
          surges.some(surge => surge[0] === index && surge[1] === page_title)) continue;
      surges.push([index, page_title, edits]);
    }
  }
  for (const [wiki, edition] of Object.entries(editions)) {
    for (const key of ["people", "bots"]) edition[key] = Array.from({length: months}, (_, i) => edition[key][i] ?? 0);
    for (const [year, stayed] of Object.entries(edition.classes)) edition.classes[year] = Array.from(stayed, count => count ?? 0);
    // The same month of every year, so that the newest month can be compared fairly.
    edition.crowd = Array.from({length: Math.ceil(months / 12)}, (_, year) => edition.crowd[year * 12 + (months - 1) % 12] ?? [0, 0]);
    const report = themeReport(directory, wiki, directions);
    if (report) {
      const {surges, ...themes} = report;
      edition.themes = themes;
      edition.surges = edition.surges.filter(([index, title]) => index < report.months && Object.hasOwn(surges, title))
        .map(surge => [...surge, surgeTheme(surges[surge[1]], directions)]);
    }
    edition.surges.sort((a, b) => a[0] - b[0]);
  }
  const total = ({people, bots}) => [...people, ...bots].reduce((sum, edits) => sum + edits, 0);
  const smaller = Object.values(editions).map(edition => [total(edition), edition])
    .sort(([a], [b]) => b - a).slice(SCORE_VOICES);
  for (const [, edition] of smaller) {
    delete edition.people;
    delete edition.bots;
  }
  return JSON.stringify({start: "2001-01", months, editions});
}
