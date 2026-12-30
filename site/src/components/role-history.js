const START_YEAR = 2001;

/** The month with this number, such as 2005-03 for 50. */
export const monthName = month => `${START_YEAR + Math.floor(month / 12)}-${String(month % 12 + 1).padStart(2, "0")}`;

/** People with the role, and how they compare with everyone who edits, at the end of each quarter. */
export function roleSeries({ends, editions}, wiki, role = "sysop") {
  const edition = editions[wiki];
  const [held, edited] = edition?.roles[role] ?? [[], []];
  const first = held.findIndex(people => people > 0);
  return held.map((people, i) => ({
    period: monthName(ends[i]),
    year: START_YEAR + ends[i] / 12,
    people,
    edited: edited[i],
    active_editors: edition.active[i],
    per_100_active: edition.active[i] ? 100 * people / edition.active[i] : null,
    active_per_person: people ? edition.active[i] / people : null,
  })).filter((_, i) => first >= 0 && i >= first);
}

/** What the admins did with their tools, for the board of keys. */
export function keyStates({ends, editions}, wiki) {
  const {roles: {sysop: [held]}, used, silent} = editions[wiki];
  return held.map((people, i) => ({period: monthName(ends[i]), people, used: used[i], edited: people - used[i] - silent[i], silent: silent[i]}))
    .filter(({people}) => people > 0);
}

/** Everything that is counted per year, from the first year with an admin. */
export function roleYears({snapshot, editions}, wiki, role = "sysop") {
  const {roles, edits, hands, before, since} = editions[wiki];
  const [held, , gained, lost] = roles[role] ?? [[], [], [], []];
  const first = Math.floor(Math.max(0, held.findIndex(people => people > 0)) / 4);
  return gained.map((people, i) => ({
    year: START_YEAR + i,
    complete: `${START_YEAR + i}-12` <= snapshot,
    gained: people,
    lost: lost[i],
    share_of_edits: edits[i][1] ? edits[i][0] / edits[i][1] : null,
    half_done_by: hands[i][0],
    admins_at_work: hands[i][1],
    actions: hands[i][2],
    months_before: before[i],
    months_since_first_edit: since[i],
  })).slice(first);
}
