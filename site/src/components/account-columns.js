// The other two counts follow from these, so they are not sent to browsers.
const STORED_FIELDS = [
  "year_month",
  "accounts_created",
  "accounts_with_edits",
  "indefinitely_blocked_with_edits",
  "indefinitely_blocked_without_edits",
  "temporary_accounts_excluded",
];

/** Store a validated report as one array per field instead of one object per month. */
export function packAccountReport(report) {
  const {rows, ...identity} = report;
  return {...identity, columns: Object.fromEntries(STORED_FIELDS.map(field => [field, rows.map(row => row[field])]))};
}

/** The reverse of packAccountReport. The result still has to be validated. */
export function unpackAccountReport({columns, ...identity}) {
  const months = columns?.year_month;
  if (!Array.isArray(months) ||
      STORED_FIELDS.some(field => !Array.isArray(columns[field]) || columns[field].length !== months.length)) {
    throw new Error("Invalid account creation columns for " + identity.wiki);
  }
  const rows = months.map((year_month, i) => {
    const row = Object.fromEntries(STORED_FIELDS.map(field => [field, columns[field][i]]));
    return {
      ...row,
      accounts_without_edits: row.accounts_created - row.accounts_with_edits,
      indefinitely_blocked_accounts: row.indefinitely_blocked_with_edits + row.indefinitely_blocked_without_edits,
    };
  });
  return {...identity, rows};
}
