import {existsSync, readFileSync, readdirSync} from "node:fs";
import path from "node:path";
import {parseWiki} from "../src/components/wiki-projects.js";

const SUFFIXES = {wikipedia: "wiki", wiktionary: "wiktionary", wikisource: "wikisource", wikiquote: "wikiquote", wikibooks: "wikibooks"};

/** The last month of every quarter, and the newest month. */
function quarterEnds(months) {
  const ends = Array.from({length: Math.floor(months / 3)}, (_, quarter) => quarter * 3 + 2);
  return months % 3 ? [...ends, months - 1] : ends;
}

const yearly = values => Array.from({length: Math.ceil(values.length / 12)}, (_, year) =>
  values.slice(year * 12, year * 12 + 12).reduce((sum, value) => sum + value, 0));

/** One edition as the page needs it: people at the end of each quarter, everything else per year. */
function packEdition({roles, admins, everyone}, ends) {
  const at = values => ends.map(month => values[month]);
  return {
    roles: Object.fromEntries(Object.entries(roles).map(([role, {held, edited, gained, lost}]) => [role, [at(held), at(edited), gained, lost]])),
    used: at(admins.used_tools),
    silent: at(admins.silent),
    active: at(everyone.active),
    edits: yearly(admins.edits).map((edits, year) => [edits, yearly(everyone.edits)[year]]),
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
  const ends = quarterEnds(months);
  const editions = {};
  for (const name of readdirSync(directory).sort()) {
    const wiki = path.basename(name, ".json");
    if (parseWiki(wiki)?.project.id !== projectId) continue;
    const report = JSON.parse(readFileSync(path.join(directory, name), "utf8"));
    if (report.schema_version !== 1 || report.wiki !== wiki || report.everyone.active.length !== months) throw new Error("Invalid role report for " + wiki);
    if (report.roles.sysop) editions[wiki] = packEdition(report, ends);
  }
  const careers = ({people, months_before, kept}) => ({people: ends.map(month => people[month]), months_before, kept});
  return JSON.stringify({snapshot: together.snapshot, ends, editions, project: careers(own), all: careers(together.admins.all)});
}
