import {unpackMonths} from "./month-series.js";

const START_YEAR = 2001;

/** The month with this number, such as 2005-03 for 50. */
export const monthName = month => `${START_YEAR + Math.floor(month / 12)}-${String(month % 12 + 1).padStart(2, "0")}`;

/** People with the role, and how they compare with everyone who edits, at the end of each month. */
export function roleSeries({editions}, wiki, role = "sysop") {
  const edition = editions[wiki];
  const [held, edited] = edition?.roles[role] ?? [[], []];
  const first = held.findIndex(people => people > 0);
  return held.map((people, i) => ({
    period: monthName(i),
    year: START_YEAR + i / 12,
    people,
    edited: edited[i],
    active_editors: edition.active[i],
    per_100_active: edition.active[i] ? 100 * people / edition.active[i] : null,
    active_per_person: people ? edition.active[i] / people : null,
  })).filter((_, i) => first >= 0 && i >= first);
}

/** What the admins did with their tools, for the board of keys. */
export function keyStates({editions}, wiki) {
  const {roles: {sysop: [held]}, used, silent} = editions[wiki];
  return held.map((people, i) => ({period: monthName(i), people, used: used[i], edited: people - used[i] - silent[i], silent: silent[i]}))
    .filter(({people}) => people > 0);
}

/** The file of a project with every number written out for every month. */
export function openRoles(file) {
  if (!file) return null;
  const open = values => unpackMonths(values, file.months);
  const editions = Object.entries(file.editions).map(([wiki, {roles, used, silent, active, ...yearly}]) => [wiki, {
    ...yearly,
    used: open(used),
    silent: open(silent),
    active: open(active),
    roles: Object.fromEntries(Object.entries(roles).map(([role, series]) => [role, series.map(open)])),
  }]);
  return {...file, editions: Object.fromEntries(editions)};
}
