const START_YEAR = 2001;

/** People with a role and active editors in every edition, as the average of each year of the period. */
export function editionsByYear({editions}, role, {from, to, start, end}, fewestActive = 10) {
  const mean = (values, first) => { const year = values.slice(first, Math.min(first + 12, end)); return year.reduce((sum, value) => sum + value, 0) / year.length; };
  const years = Array.from({length: Math.ceil((end - start) / 12)}, (_, i) => Math.max(START_YEAR, from) + i).filter(year => year <= to);
  return Object.entries(editions).filter(([, {roles}]) => roles[role]).flatMap(([wiki, {roles, active}]) => years.map(year => {
    const [people, editors] = [roles[role][0], active].map(values => mean(values, (year - START_YEAR) * 12));
    return {wiki, year, people, active_editors: editors, active_per_person: people > 0 && editors >= fewestActive ? editors / people : null};
  }));
}

/** The first and the last year that can be compared, for every edition; the largest edition first. */
export function editionChanges(rows) {
  const byEdition = new Map(rows.map(({wiki}) => [wiki, []]));
  for (const row of rows) if (row.active_per_person != null) byEdition.get(row.wiki).push(row);
  const newest = rows.at(-1)?.year;
  return [...byEdition].filter(([, known]) => known.length).map(([wiki, known]) => [wiki, known[0], known.at(-1)]).filter(([, , now]) => now.year === newest)
    .map(([wiki, then, now]) => ({wiki, since: then.year, people_then: then.people, people_now: now.people, active_editors: now.active_editors, editors_each_then: then.active_per_person, editors_each_now: now.active_per_person}))
    .sort((a, b) => b.active_editors - a.active_editors);
}
