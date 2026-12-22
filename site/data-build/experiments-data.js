import {readFileSync} from "node:fs";
import path from "node:path";
import {editionPartitions} from "./cohort-data.js";

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const SURGES_PER_EDITION = 20;

/** Months since January 2001, the month Wikipedia started. */
function monthIndex(month) {
  const match = MONTH.exec(month);
  if (!match || match[1] < "2001") throw new Error("Invalid experiment month " + month);
  return (Number(match[1]) - 2001) * 12 + Number(match[2]) - 1;
}

/** Everything the experiments page draws, small enough to load at once. */
export function experimentsData(directory) {
  const editions = Object.create(null);
  let months = 0;
  for (const {metric, wiki, table} of editionPartitions(directory, ["gdp", "labor_cohorts"])) {
    const edition = editions[wiki] ??= {people: [], bots: [], classes: {}, surges: []};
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
  for (const edition of Object.values(editions)) {
    for (const key of ["people", "bots"]) edition[key] = Array.from({length: months}, (_, i) => edition[key][i] ?? 0);
    for (const [year, stayed] of Object.entries(edition.classes)) edition.classes[year] = Array.from(stayed, count => count ?? 0);
    edition.surges.sort((a, b) => a[0] - b[0]);
  }
  return JSON.stringify({start: "2001-01", months, editions});
}
