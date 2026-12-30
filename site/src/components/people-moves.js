import {HIDDEN, MOVES, isWhole} from "./people-words.js";

/** What became of the people who edited mostly in one edition, from each year to the next. */
export function moves({movement, snapshot}, wiki) {
  return Object.entries(movement).filter(([year, rows]) => rows[wiki] && isWhole(Number(year) + 1, snapshot)).flatMap(([year, rows]) => {
    const [all, outcomes] = rows[wiki];
    const known = outcomes.flatMap((people, i) => people ? [{year: Number(year), all, move: MOVES[i], people, share: people / all}] : []);
    const hidden = all - known.reduce((sum, {people}) => sum + people, 0);
    return hidden > 0 ? [...known, {year: Number(year), all, move: HIDDEN, people: hidden, share: hidden / all}] : known;
  });
}

/** Who changed their main language to or from an edition since a year, by the other edition. Counts only years with both directions known. */
export function exchanges({pairs, snapshot}, wiki, since) {
  const others = new Map();
  const own = pairs.filter(([year, from, to]) => year >= since && isWhole(year + 1, snapshot) && (from === wiki || to === wiki));
  for (const [year, from, to, left] of own.filter(([, from]) => from === wiki)) {
    const back = own.find(pair => pair[0] === year && pair[1] === to && pair[2] === from);
    if (!back) continue;
    const row = others.get(to) ?? {wiki: to, years: 0, arrived: 0, left: 0};
    others.set(to, {...row, years: row.years + 1, arrived: row.arrived + back[3], left: row.left + left});
  }
  return [...others.values()].sort((a, b) => b.arrived + b.left - a.arrived - a.left);
}

/** People who edit mostly in one edition: the share that also made five or more edits in English that year. */
export function alsoEnglish({beside, snapshot}, wiki) {
  return Object.entries(beside).flatMap(([year, rows]) => {
    const [people, also] = rows[wiki] ?? [];
    return people && isWhole(Number(year), snapshot) ? [{year: Number(year), people, also, share: also / people}] : [];
  });
}
