import {monthName} from "./role-history.js";

/** What the admins did with their tools, for the board of keys. */
export function keyStates({editions}, wiki) {
  const {roles: {sysop: [held]}, used, silent} = editions[wiki];
  return held.map((people, i) => ({period: monthName(i), people, used: used[i], edited: people - used[i] - silent[i], silent: silent[i]}))
    .filter(({people}) => people > 0);
}

/** The people of a role split by what they did in each month; only of administrators the use of tools is known. */
export function roleStates(data, wiki, role, series) {
  const row = ({period, date}, state, people, all) => ({period, date, state, people, share: all ? people / all : 0});
  if (role !== "sysop") return series.flatMap(month => [row(month, "Edited", month.edited, month.people), row(month, "Did not edit", month.people - month.edited, month.people)]);
  const months = new Map(keyStates(data, wiki).map(month => [month.period, month]));
  return series.flatMap(month => {
    const {used = 0, edited = 0, silent = 0} = months.get(month.period) ?? {};
    return [row(month, "Used the tools", used, month.people), row(month, "Edited", edited, month.people), row(month, "Did not edit", silent, month.people)];
  });
}
