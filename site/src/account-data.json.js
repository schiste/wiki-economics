import {existsSync, readdirSync, readFileSync} from "node:fs";
import {validateAccountReport} from "./components/account-cohorts.js";
import {packAccountReport} from "./components/account-columns.js";

const directory = new URL("./data/_staging/account-creations/", import.meta.url);
const reports = [];
for (const entry of (existsSync(directory) ? readdirSync(directory, {withFileTypes: true}) : []).sort((a, b) => a.name.localeCompare(b.name))) {
  if (!entry.isFile() || !/^[a-z0-9_]+wiki\.json$/.test(entry.name)) continue;
  const wiki = entry.name.slice(0, -5);
  const report = validateAccountReport(JSON.parse(readFileSync(new URL(entry.name, directory), "utf8")), wiki);
  const {schema_version, snapshot, logging_dump_date, metric_version, license_spdx, rows} = report;
  reports.push(packAccountReport(validateAccountReport({schema_version, wiki, snapshot, logging_dump_date, metric_version, license_spdx, rows})));
}
process.stdout.write(JSON.stringify({schema_version: 2, license_spdx: "MIT", reports}));
