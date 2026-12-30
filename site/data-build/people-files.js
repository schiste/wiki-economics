import {existsSync, readFileSync, readdirSync} from "node:fs";
import path from "node:path";
import {packMonths} from "../src/components/month-series.js";
import {PROJECTS, parseWiki} from "../src/components/wiki-projects.js";
import {byScope, packPeople} from "./people-data.js";

function readReport(file, wiki) {
  const report = JSON.parse(readFileSync(file, "utf8"));
  if (report.schema_version !== 1 || report.start !== "2001-01" || report.wiki !== wiki) throw new Error("Invalid people report: " + file);
  return report;
}

/** The edition files, one after the other. There are none until the people are counted. */
export function* peopleFiles(output) {
  const directory = path.join(output, "_people");
  if (!existsSync(path.join(directory, "all.json"))) return;
  for (const name of readdirSync(directory).sort()) {
    const wiki = path.basename(name, ".json");
    if (parseWiki(wiki)) yield [wiki, JSON.stringify(packPeople(readReport(path.join(directory, name), wiki)))];
  }
}

/** What concerns several editions of one project, or null while there is nothing. */
export function peopleTogether(output, projectId) {
  const file = path.join(output, "_people", "all.json");
  if (!existsSync(file)) return "null";
  const all = readReport(file);
  const {suffix} = PROJECTS.find(({id}) => id === projectId);
  const own = wiki => parseWiki(wiki)?.project.id === projectId;
  const pack = months => [0, 1, 2].map(column => packMonths(months.map(month => month[column])));
  const once = byScope(scope => Object.fromEntries(Object.entries(all.people_once[suffix][scope]).map(([least, months]) => [least, pack(months)])));
  const beside = Object.entries(all.beside_english).map(([year, rows]) => [year, Object.fromEntries(Object.entries(rows).filter(([wiki]) => own(wiki)))]);
  return JSON.stringify({
    snapshot: all.snapshot,
    months: all.people_once[suffix].articles[5].length,
    once,
    // Only people with five or more edits a year. Publishing those with sixty as well would tell the difference.
    movement: all.movement[suffix][5],
    pairs: all.pairs[5].filter(([, from]) => own(from)),
    beside: Object.fromEntries(beside),
  });
}
