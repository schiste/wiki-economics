export const ACCOUNT_SCOPE_ALL = "all_permanent_accounts";
export const ACCOUNT_SCOPE_EXCLUDE_INDEFINITE = "exclude_indefinitely_blocked";

const COUNT_FIELDS = [
  "accounts_created",
  "accounts_with_edits",
  "accounts_without_edits",
  "indefinitely_blocked_accounts",
  "indefinitely_blocked_with_edits",
  "indefinitely_blocked_without_edits",
];

function requireCount(row, field) {
  const value = row[field];
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`invalid non-negative account count for ${field}`);
  }
  return value;
}

/**
 * Apply the staging account scope to one mutually exclusive monthly cohort.
 *
 * The report contains exact blocked-with-edits and blocked-without-edits
 * subsets, so exclusion is lossless and remains additive when the caller
 * subsequently groups months into quarters or years.
 */
export function applyAccountScope(row, scope) {
  for (const field of COUNT_FIELDS) requireCount(row, field);

  if (row.accounts_created !== row.accounts_with_edits + row.accounts_without_edits) {
    throw new Error("account edit-status cohorts do not conserve the created total");
  }
  if (row.indefinitely_blocked_accounts
      !== row.indefinitely_blocked_with_edits + row.indefinitely_blocked_without_edits) {
    throw new Error("blocked edit-status cohorts do not conserve the blocked total");
  }
  if (row.indefinitely_blocked_with_edits > row.accounts_with_edits
      || row.indefinitely_blocked_without_edits > row.accounts_without_edits) {
    throw new Error("blocked cohorts are not subsets of their account cohorts");
  }

  if (scope === ACCOUNT_SCOPE_ALL) {
    return {
      ...row,
      account_scope: scope,
      excluded_indefinitely_blocked_accounts: 0,
    };
  }
  if (scope !== ACCOUNT_SCOPE_EXCLUDE_INDEFINITE) {
    throw new Error(`unsupported account scope: ${scope}`);
  }

  return {
    ...row,
    account_scope: scope,
    accounts_created: row.accounts_created - row.indefinitely_blocked_accounts,
    accounts_with_edits: row.accounts_with_edits - row.indefinitely_blocked_with_edits,
    accounts_without_edits: row.accounts_without_edits - row.indefinitely_blocked_without_edits,
    indefinitely_blocked_accounts: 0,
    indefinitely_blocked_with_edits: 0,
    indefinitely_blocked_without_edits: 0,
    excluded_indefinitely_blocked_accounts: row.indefinitely_blocked_accounts,
  };
}


const WIKI_ID = /^[a-z0-9_]+wiki$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Check the report identity and monthly conservation before any rendering. */
export function validateAccountReport(report, expectedWiki = report?.wiki) {
  if (report?.schema_version !== 2 || report.license_spdx !== "MIT" ||
      !WIKI_ID.test(expectedWiki) || report.wiki !== expectedWiki ||
      !MONTH.test(report.snapshot) || typeof report.metric_version !== "string" ||
      !/^\d{8}$/.test(report.logging_dump_date) || !Array.isArray(report.rows) ||
      !report.rows.length) {
    throw new Error("Invalid account creation report for " + expectedWiki);
  }
  const months = new Set();
  for (const row of report.rows) {
    if (!MONTH.test(row.year_month) || row.year_month > report.snapshot || months.has(row.year_month)) {
      throw new Error("Invalid or duplicate account creation month for " + expectedWiki);
    }
    months.add(row.year_month);
    applyAccountScope(row, ACCOUNT_SCOPE_ALL);
    requireCount(row, "temporary_accounts_excluded");
  }
  return report;
}

export function accountReportIndex(document) {
  if (document?.schema_version !== 1 || document.license_spdx !== "MIT" || !Array.isArray(document.reports)) {
    throw new Error("Invalid account creation index");
  }
  const reports = new Map();
  for (const report of document.reports) {
    validateAccountReport(report);
    if (reports.has(report.wiki)) throw new Error("Duplicate account creation report for " + report.wiki);
    reports.set(report.wiki, report);
  }
  return reports;
}

/** Use the exact edition requested, including editions still awaiting a report. */
export function accountReportFor(reports, wiki) {
  return reports.get(wiki) ?? null;
}
