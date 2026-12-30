import {unpackMonths, yearSums} from "./month-series.js";
import {HIDDEN, LEVELS} from "./people-words.js";

const START_YEAR = 2001;

const group = (start, last) => {
  const from = START_YEAR + Math.floor((start - START_YEAR) / 5) * 5;
  const to = Math.min(from + 4, last);
  return from === to ? String(from) : `${from}–${String(to).slice(2)}`;
};

/** Of the active months of every year, the share of people by the year in which they started. */
export function startShares({levels, starts, months}, scope, level) {
  const rows = [];
  const last = START_YEAR + Math.floor((months - 1) / 12);
  const totals = LEVELS.map((_, i) => yearSums(unpackMonths(levels[scope][i], months)));
  for (const [year, table] of Object.entries(starts[scope])) {
    const all = totals.slice(level).reduce((sum, of) => sum + of[year - START_YEAR], 0);
    const groups = new Map();
    for (const column of table.slice(level)) {
      column.forEach((people, i) => {
        const started = group(START_YEAR + i, last);
        if (people) groups.set(started, (groups.get(started) ?? 0) + people);
      });
    }
    const hidden = all - [...groups.values()].reduce((sum, people) => sum + people, 0);
    if (hidden > 0) groups.set(HIDDEN, hidden);
    for (const [started, people] of groups) rows.push({year: Number(year), started, share: people / all});
  }
  return rows;
}

/** The names of the groups of start years, oldest first, then the hidden people. */
export const startGroups = rows => [...new Set(rows.map(({started}) => started))].sort();
