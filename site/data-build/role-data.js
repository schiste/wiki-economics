import {existsSync, readFileSync, readdirSync} from "node:fs";
import path from "node:path";
import {packMonths, yearSums} from "../src/components/month-series.js";
import {parseWiki} from "../src/components/wiki-projects.js";

const SUFFIXES = {wikipedia: "wiki", wiktionary: "wiktionary", wikisource: "wikisource", wikiquote: "wikiquote", wikibooks: "wikibooks"};

/** One edition as the page needs it: people per month, and the work and the edits per year. */
function packEdition({roles, admins, everyone}) {
  const all = yearSums(everyone.edits);
  return {
    roles: Object.fromEntries(Object.entries(roles).map(([role, {held, edited, gained, lost}]) => [role, [held, edited, gained, lost].map(packMonths)])),
    used: packMonths(admins.used_tools),
    silent: packMonths(admins.silent),
    active: packMonths(everyone.active),
    edits: yearSums(admins.edits).map((edits, year) => [edits, all[year]]),
    hands: admins.hands,
    before: admins.months_before,
    since: admins.months_since_first_edit,
  };
}

/** The reports about roles of one project, or null while there are none. */
export function roleData(output, projectId) {
  const directory = path.join(output, "_roles");
  const shared = path.join(directory, "all.json");
  if (!existsSync(shared)) return "null";
  const together = JSON.parse(readFileSync(shared, "utf8"));
  if (together.schema_version !== 1 || together.start !== "2001-01") throw new Error("Invalid role report for all editions");
  const own = together.admins[SUFFIXES[projectId]];
  const months = own.people.length;
  const editions = {};
  for (const name of readdirSync(directory).sort()) {
    const wiki = path.basename(name, ".json");
    if (parseWiki(wiki)?.project.id !== projectId) continue;
    const report = JSON.parse(readFileSync(path.join(directory, name), "utf8"));
    if (report.schema_version !== 1 || report.wiki !== wiki || report.everyone.active.length !== months) throw new Error("Invalid role report for " + wiki);
    const monthly = Object.values(report.roles).flatMap(({held, edited, gained, lost}) => [held, edited, gained, lost]);
    if (monthly.some(values => values.length !== months)) throw new Error("Role report without every month for " + wiki);
    if (report.roles.sysop) editions[wiki] = packEdition(report);
  }
  const careers = ({people, months_before, kept}) => ({people, months_before, kept});
  return JSON.stringify({snapshot: together.snapshot, months, editions, project: careers(own), all: careers(together.admins.all)});
}
