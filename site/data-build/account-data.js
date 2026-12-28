import {existsSync, readFileSync, readdirSync} from "node:fs";
import path from "node:path";
import {validateAccountReport} from "../src/components/account-cohorts.js";
import {packAccountReport} from "../src/components/account-columns.js";
import {parseWiki} from "../src/components/wiki-projects.js";

/** Every registration report the site has, checked, in the order of its database names. */
export function* accountReports(inputs) {
  const directory = path.join(inputs, "_staging/account-creations");
  for (const name of (existsSync(directory) ? readdirSync(directory) : []).sort()) {
    const wiki = path.basename(name, ".json");
    if (!name.endsWith(".json") || !parseWiki(wiki)) continue;
    const report = JSON.parse(readFileSync(path.join(directory, name), "utf8"));
    const {schema_version, snapshot, logging_dump_date, metric_version, license_spdx, rows} = validateAccountReport(report, wiki);
    yield {schema_version, wiki, snapshot, logging_dump_date, metric_version, license_spdx, rows};
  }
}

/** The reports of one project as one file, like account-data.json has those of Wikipedia. */
export function accountData(inputs, projectId) {
  const reports = Array.from(accountReports(inputs)).filter(({wiki}) => parseWiki(wiki).project.id === projectId).map(packAccountReport);
  return JSON.stringify({schema_version: 2, license_spdx: "MIT", reports});
}
