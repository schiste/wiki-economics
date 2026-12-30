import {readFileSync} from "node:fs";
import path from "node:path";
import {cohortData} from "./cohort-data.js";
import {experimentsData} from "./experiments-data.js";
import {roleData} from "./role-data.js";
import {peopleTogether} from "./people-files.js";
import {accountData, accountReports} from "./account-data.js";
import {projectOverview} from "./project-overview.js";
import {PROJECTS, parseWiki} from "../src/components/wiki-projects.js";

const read = file => JSON.parse(readFileSync(file, "utf8"));

/** The published editions, and those that exist in Wikimedia only. The search needs nothing else. */
export function editionList(inputs, known) {
  const published = read(path.join(inputs, "defaults_gdp.json")).wikis.map(({wiki}) => wiki).filter(wiki => parseWiki(wiki));
  const here = new Set(published);
  return JSON.stringify({published, missing: known.filter(wiki => !here.has(wiki))});
}

/**
 * The files that pages load, one set per project, so that a page about Wikipedia does not get
 * heavier with every edition of another project. `output` holds the metrics and `inputs` the summaries.
 */
export function* siteFiles(output, inputs) {
  yield ["cohort-data.json", cohortData(output)];
  yield ["experiments-data.json", experimentsData(output)];
  yield ["editions.json", editionList(inputs, read(new URL("../src/wikimedia-editions.json", import.meta.url)))];
  yield ["registrations.json", JSON.stringify(Object.fromEntries(Array.from(accountReports(inputs), ({wiki, snapshot}) => [wiki, snapshot])))];
  const {byWiki} = read(path.join(inputs, "defaults_edit_variation.json"));
  for (const {id} of PROJECTS) {
    const surges = byWiki.filter(({wiki}) => parseWiki(wiki)?.project.id === id);
    yield [`projects/${id}/surges.json`, JSON.stringify({byWiki: surges})];
    yield [`projects/${id}/roles.json`, roleData(output, id)];
    yield [`projects/${id}/people.json`, peopleTogether(output, id)];
    if (id === "wikipedia") continue;
    yield [`projects/${id}/cohorts.json`, cohortData(output, id)];
    yield [`projects/${id}/experiments.json`, experimentsData(output, id)];
    yield [`projects/${id}/accounts.json`, accountData(inputs, id)];
    yield [`projects/${id}/overview.json`, projectOverview(output, id, surges)];
  }
}
