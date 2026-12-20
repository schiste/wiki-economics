/**
 * The latest source period cannot establish whether an editor ever returns.
 * Older periods still represent last observed edits within this snapshot.
 */
export function communityActivity(rows, cutoffPeriod) {
  return rows.map(row => ({
    ...row,
    previously_active_editors: row.active_editors - row.arrivals,
    last_observed_edit_rate: row.period >= cutoffPeriod ? null : row.departure_rate,
    last_observed_editors: row.period >= cutoffPeriod ? null : row.departures,
  }));
}
