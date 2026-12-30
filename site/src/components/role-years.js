import {yearSums} from "./month-series.js";

const START_YEAR = 2001;

/** Everything about admins that is counted per year, from the first year with one. */
export function roleYears({snapshot, editions}, wiki) {
  const {roles: {sysop: [held, , gained, lost]}, edits, hands, before, since} = editions[wiki];
  const [arrivals, departures] = [gained, lost].map(yearSums);
  const first = Math.floor(held.findIndex(people => people > 0) / 12);
  return arrivals.map((people, i) => ({
    year: START_YEAR + i,
    complete: `${START_YEAR + i}-12` <= snapshot,
    gained: people,
    lost: departures[i],
    share_of_edits: edits[i][1] ? edits[i][0] / edits[i][1] : null,
    half_done_by: hands[i][0],
    admins_at_work: hands[i][1],
    actions: hands[i][2],
    months_before: before[i],
    months_since_first_edit: since[i],
  })).slice(Math.max(0, first));
}

/** Who got a role and who no longer has it, per month or per year, with the date on which the period starts. */
export function roleMoves({editions}, wiki, role, step) {
  const [held, , ...moves] = editions[wiki].roles[role] ?? [[], [], [], []];
  const [gained, lost] = step === "year" ? moves.map(yearSums) : moves;
  const first = held.findIndex(people => people > 0);
  return gained.map((people, i) => ({start: new Date(Date.UTC(START_YEAR, step === "year" ? i * 12 : i)), gained: people, lost: lost[i]}))
    .slice(Math.max(0, step === "year" ? Math.floor(first / 12) : first));
}

/** Who became an administrator and who stopped in some full years, as a sentence. */
export function arrivals(years) {
  const [gained, lost] = ["gained", "lost"].map(change => years.reduce((sum, year) => sum + year[change], 0));
  const people = number => number === 0 ? "nobody" : number === 1 ? "one person" : `${number.toLocaleString("en-US")} people`;
  return `In the last ${years.length === 1 ? "full year" : `${years.length} full years`}, ${people(gained)} became ${gained > 1 ? "administrators" : "an administrator"} and ${people(lost)} stopped.`;
}
