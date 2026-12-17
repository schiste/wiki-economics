/**
 * Aggregate edit survival by period, optionally retaining each editor type.
 * Empty periods remain in the result with a null rate so Plot renders a gap
 * instead of presenting a zero-edit period as a 0% survival rate.
 */
export function aggregateEditSurvival(rows, {breakdown = false} = {}) {
  const grouped = new Map();

  for (const row of rows) {
    if (row.period == null) continue;

    const userType = row.user_type ?? null;
    const key = breakdown ? `${row.period}\u0000${userType ?? ""}` : row.period;
    let group = grouped.get(key);
    if (!group) {
      group = {period: row.period, total_edits: 0, reverted_edits: 0};
      if (breakdown) group.user_type = userType;
      grouped.set(key, group);
    }

    group.total_edits += Number(row.total_edits) || 0;
    group.reverted_edits += Number(row.reverted_edits) || 0;
  }

  return Array.from(grouped.values(), group => ({
    ...group,
    survival_rate: group.total_edits > 0
      ? (group.total_edits - group.reverted_edits) / group.total_edits
      : null,
  })).sort((a, b) => {
    const byPeriod = a.period.localeCompare(b.period);
    return byPeriod || (a.user_type ?? "").localeCompare(b.user_type ?? "");
  });
}
