import {ROLES} from "./role-names.js";

const START_YEAR = 2001;

/** The roles of an edition, those of the most trusted people first. */
export function roleList({editions}, wiki) {
  const order = Object.keys(ROLES);
  const rank = role => order.includes(role) ? order.indexOf(role) : order.length;
  const list = Object.entries(editions[wiki].roles).map(([role, [held, edited]]) => ({role, held, people: held.at(-1), edited: edited.at(-1), most: Math.max(...held)}));
  return list.filter(({most}) => most > 0).sort((a, b) => rank(a.role) - rank(b.role) || b.people - a.people);
}

/** The newest year of every edition, averaged over twelve months so that one quiet month does not decide. */
export function compareEditions({editions}, fewestActive = 10) {
  const mean = values => values.slice(-12).reduce((sum, value) => sum + value, 0) / 12;
  return Object.entries(editions).map(([wiki, {roles: {sysop: [held]}, active, used, hands}]) => ({
    wiki,
    admins: held.at(-1),
    active_editors: mean(active),
    active_per_admin: mean(held) ? mean(active) / mean(held) : null,
    using_tools: mean(held) ? mean(used) / mean(held) : null,
    half_done_by: hands.at(-1)[0],
  })).filter(edition => edition.admins > 0 && edition.active_editors >= fewestActive);
}

/** Of the people who became admins in a year, the share that still is one after each year. Small groups have gaps. */
export function keptCurves({kept, months_before}) {
  return kept.flatMap((still, i) => (still ?? []).map((percent, after) =>
    ({started: START_YEAR + i, after, percent, began: months_before[i][0]})));
}

/** "3 months", "1 year" or "2.5 years". */
export function duration(months) {
  if (months == null) return "—";
  if (months < 18) return `${months} ${months === 1 ? "month" : "months"}`;
  return `${(months / 12).toFixed(1).replace(".0", "")} years`;
}
