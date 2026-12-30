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

/** Everyone who changed their main language to or from an edition since a year, by the other edition. */
export function exchanges({pairs, snapshot}, wiki, since) {
  const others = new Map();
  for (const [year, from, to, people] of pairs) {
    if (year < since || !isWhole(year + 1, snapshot) || (from !== wiki && to !== wiki)) continue;
    const other = from === wiki ? to : from;
    const row = others.get(other) ?? {wiki: other, arrived: 0, left: 0};
    row[from === wiki ? "left" : "arrived"] += people;
    others.set(other, row);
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
