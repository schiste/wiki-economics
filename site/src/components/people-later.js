import {unpackMonths, yearSums} from "./month-series.js";
import {HIDDEN, LEVELS, PLACES, isWhole} from "./people-words.js";

/** The years that have a full year after them. */
export const followedYears = ({changes, snapshot}, scope) =>
  Object.keys(changes[scope]).map(Number).filter(year => isWhole(year + 1, snapshot));

/** How many people were at a level in a year, every month counted. It is known when some of their places are not. */
const atLevel = ({levels, months}, scope, level, year) => yearSums(unpackMonths(levels[scope][level], months))[year - 2001];

/** Where people of every activity level are one year later. What is withheld is a group of its own. */
export function yearLater(data, scope, year) {
  return LEVELS.flatMap((from, i) => {
    const all = atLevel(data, scope, i, year);
    if (!all) return [];
    const known = data.changes[scope][year][i + 2].flatMap((people, place) => people ? [{from, place: PLACES[place], share: people / all, people}] : []);
    const hidden = all - known.reduce((sum, {people}) => sum + people, 0);
    return hidden > 0 ? [...known, {from, place: HIDDEN, share: hidden / all, people: hidden}] : known;
  });
}

/** For each followed year, the share of a level that is at least as active one year later. */
export function kept(data, scope, level) {
  return followedYears(data, scope).flatMap(year => {
    const row = data.changes[scope][year][level + 2];
    const all = atLevel(data, scope, level, year);
    const still = row.slice(level + 2);
    if (still.includes(null) || !all) return [];
    return [{year, still: still.reduce((sum, people) => sum + people, 0) / all}];
  });
}
