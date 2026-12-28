import assert from "node:assert/strict";
import {test} from "node:test";
import {
  ACCOUNT_SCOPE_ALL,
  ACCOUNT_SCOPE_EXCLUDE_INDEFINITE,
  applyAccountScope,
} from "./src/components/account-cohorts.js";

const cohort = {
  year_month: "2026-01",
  accounts_created: 20,
  accounts_with_edits: 8,
  accounts_without_edits: 12,
  indefinitely_blocked_accounts: 5,
  indefinitely_blocked_with_edits: 3,
  indefinitely_blocked_without_edits: 2,
  temporary_accounts_excluded: 4,
};

test("the all-account scope preserves every cohort count", () => {
  assert.deepEqual(applyAccountScope(cohort, ACCOUNT_SCOPE_ALL), {
    ...cohort,
    account_scope: ACCOUNT_SCOPE_ALL,
    excluded_indefinitely_blocked_accounts: 0,
  });
});

test("indefinite-block exclusion subtracts exact edit-status subsets", () => {
  const filtered = applyAccountScope(cohort, ACCOUNT_SCOPE_EXCLUDE_INDEFINITE);
  assert.deepEqual(filtered, {
    ...cohort,
    account_scope: ACCOUNT_SCOPE_EXCLUDE_INDEFINITE,
    accounts_created: 15,
    accounts_with_edits: 5,
    accounts_without_edits: 10,
    indefinitely_blocked_accounts: 0,
    indefinitely_blocked_with_edits: 0,
    indefinitely_blocked_without_edits: 0,
    excluded_indefinitely_blocked_accounts: 5,
  });
  assert.equal(filtered.accounts_created,
    filtered.accounts_with_edits + filtered.accounts_without_edits);
});

test("invalid scopes and non-conserving cohort rows fail closed", () => {
  assert.throws(() => applyAccountScope(cohort, "blocked-ish"), /unsupported account scope/);
  assert.throws(() => applyAccountScope({...cohort, accounts_created: 19}, ACCOUNT_SCOPE_ALL),
    /do not conserve/);
  assert.throws(() => applyAccountScope({
    ...cohort,
    indefinitely_blocked_with_edits: 9,
    indefinitely_blocked_accounts: 11,
  }, ACCOUNT_SCOPE_EXCLUDE_INDEFINITE), /not subsets/);
  assert.throws(() => applyAccountScope({...cohort, accounts_created: NaN}, ACCOUNT_SCOPE_ALL),
    /invalid non-negative account count/);
});

test("the registration index validates each edition and leaves missing data unavailable", async () => {
  const {accountReportIndex, validateAccountReport} = await import("./src/components/account-cohorts.js");
  const {packAccountReport} = await import("./src/components/account-columns.js");
  const report = {schema_version: 2, wiki: "svwiki", snapshot: "2026-01",
    license_spdx: "MIT", metric_version: "test", logging_dump_date: "20260201", rows: [cohort]};
  const french = {...report, wiki: "frwiki"};
  const index = accountReportIndex({schema_version: 2, license_spdx: "MIT", reports: [report, french].map(packAccountReport)});
  assert.deepEqual(index.get("svwiki"), report);
  assert.deepEqual(index.get("frwiki"), french);
  assert.equal(index.get("enwiki"), undefined);
  assert.equal(accountReportIndex({schema_version: 2, license_spdx: "MIT", reports: []}).size, 0);
  assert.throws(() => validateAccountReport(french, "svwiki"), /Invalid account creation report/);
  assert.throws(() => validateAccountReport({...report, rows: [cohort, cohort]}), /duplicate account creation month/);
  assert.throws(() => validateAccountReport({...report, snapshot: "2025-12"}), /account creation month/);
  assert.throws(() => accountReportIndex({schema_version: 2, license_spdx: "MIT", reports: [report, report].map(packAccountReport)}), /Duplicate account creation report/);
  const packed = packAccountReport(report);
  packed.columns.accounts_created = [];
  assert.throws(() => accountReportIndex({schema_version: 2, license_spdx: "MIT", reports: [packed]}), /Invalid account creation columns/);
});

test("the offline loader includes every validated edition and supports missing reports", async () => {
  const {execFileSync} = await import("node:child_process");
  const {cp, mkdir, mkdtemp, rm, writeFile} = await import("node:fs/promises");
  const {tmpdir} = await import("node:os");
  const {join} = await import("node:path");
  const temporary = await mkdtemp(join(tmpdir(), "account-index-"));
  try {
    await mkdir(join(temporary, "components"));
    await cp(new URL("./src/account-data.json.js", import.meta.url), join(temporary, "account-data.json.js"));
    for (const name of ["account-cohorts.js", "account-columns.js", "wiki-projects.js", "wiki-project-data.js"]) {
      await cp(new URL("./src/components/" + name, import.meta.url), join(temporary, "components", name));
    }
    const loader = join(temporary, "account-data.json.js");
    const run = () => JSON.parse(execFileSync(process.execPath, [loader], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}));
    assert.deepEqual(run(), {schema_version: 2, license_spdx: "MIT", reports: []});
    const {packAccountReport} = await import("./src/components/account-columns.js");
    const directory = join(temporary, "data", "_staging", "account-creations");
    await mkdir(directory, {recursive: true});
    const report = {schema_version: 2, wiki: "svwiki", snapshot: "2026-01",
      license_spdx: "MIT", metric_version: "test", logging_dump_date: "20260201", rows: [cohort]};
    await writeFile(join(directory, "svwiki.json"), JSON.stringify({...report, unused_metadata: "not projected"}));
    assert.deepEqual(run().reports, [packAccountReport(report)]);
    const french = {...report, wiki: "frwiki"};
    await writeFile(join(directory, "frwiki.json"), JSON.stringify(french));
    assert.deepEqual(run().reports, [french, report].map(packAccountReport));
    await writeFile(join(directory, "enwiki.json"), JSON.stringify(report));
    assert.throws(run, /Invalid account creation report for enwiki/);
  } finally {
    await rm(temporary, {recursive: true, force: true});
  }
});
