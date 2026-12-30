import {packMonths} from "../src/components/month-series.js";

const SCOPES = ["articles", "all_pages"];
const LEVELS = [0, 1, 2, 3];
export const byScope = value => Object.fromEntries(SCOPES.map(scope => [scope, value(scope)]));

/** Leave out the zeros at the end. */
const trim = values => values.slice(0, values.findLastIndex(value => value !== 0) + 1);

/** The years in which anyone is known. */
function packYears(tables, pack) {
  const known = Object.entries(tables).filter(([, table]) => table.flat().some(people => people > 0));
  return Object.fromEntries(known.map(([year, table]) => [year, pack(table)]));
}

/** One edition as the page needs it. A `null` stands for fewer than 25 people. */
export function packPeople({wiki, snapshot, levels, start_years, changes}) {
  return {
    wiki, snapshot, months: levels.articles.length,
    levels: byScope(scope => LEVELS.map(level => packMonths(levels[scope].map(month => month[level])))),
    starts: byScope(scope => packYears(start_years.here[scope], table => LEVELS.map(level => trim(table.map(row => row[level]))))),
    changes: byScope(scope => packYears(changes.after_12_months[scope], table => table)),
  };
}
