import {roleList} from "./role-summaries.js";
import {monthWords} from "./role-history.js";

const START_YEAR = 2001;

/** The years between two choices, in either order, and the months they cover. */
export function yearsBetween(one, other, months = Infinity) {
  const [from, to] = [Number(one), Number(other)].sort((a, b) => a - b);
  return {from, to, has: year => year >= from && year <= to, start: Math.max(0, from - START_YEAR) * 12, end: Math.max(0, Math.min(months, (to - START_YEAR + 1) * 12))};
}

/** Every role that somebody held in the period, with its months and what changed. */
export function rolesInPeriod(data, wiki, {start, end}) {
  return roleList(data, wiki).map(({role}) => {
    const [held, , gained, lost] = data.editions[wiki].roles[role];
    const sum = values => values.slice(start, end).reduce((total, value) => total + value, 0);
    const people = held.slice(start, end);
    return {role, people, most: Math.max(0, ...people), change: (people.at(-1) ?? 0) - (held[start - 1] ?? 0), gained: sum(gained), lost: sum(lost)};
  }).filter(({most}) => most > 0);
}

/** What happened to a role in the period, in two sentences. */
export function roleStory(series) {
  const now = series.at(-1);
  const peak = series.reduce((best, month) => month.people > best.people ? month : best);
  const number = value => value.toLocaleString("en-US");
  const share = ({edited, people}) => `${Math.round(100 * edited / people)}%`;
  const size = now.people === peak.people ? `${number(now.people)} in ${monthWords(now.period)}, as many as ever in this period.`
    : `${number(now.people)} in ${monthWords(now.period)}, ${Math.round(100 * (1 - now.people / peak.people))}% fewer than the ${number(peak.people)} of ${monthWords(peak.period)}.`;
  if (!now.people) return size;
  const other = peak.people > now.people ? peak : series.find(({people}) => people > 0);
  const before = share(other) === share(now) ? `, as in ${monthWords(other.period)}` : `; in ${monthWords(other.period)} it was ${share(other)}`;
  return `${size} ${share(now)} of them edited that month${other === now ? "" : before}.`;
}
