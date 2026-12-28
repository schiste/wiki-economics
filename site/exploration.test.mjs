import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {relatedView} from "./src/components/view-links.js";

function link(source, target) {
  const base = "https://example.test";
  return relatedView(new URL(source, base), new URL(target, base));
}

test("navigation carries compatible filters and respects explicit edition links", () => {
  const src = "/gdp?wiki=frwiki&gran=year&start=2020-01&types=registered&ns=0&activityTiers=1200%2B+edits&breakdown=true";
  const cohort = link(src, "/cohorts?retention=age#curves");
  assert.equal(cohort.searchParams.get("wiki"), "frwiki");
  assert.equal(cohort.searchParams.get("activityTiers"), "1200+ edits");
  assert.equal(cohort.searchParams.get("retention"), "age");
  assert.equal(cohort.hash, "#curves");
  assert.equal(cohort.searchParams.has("ns"), false);
  assert.equal(link(src, "/account-creations").search, "?wiki=frwiki");
  assert.equal(link("/account-creations?wiki=frwiki&accountScope=exclude_indefinitely_blocked", "/cohorts").search, "?wiki=frwiki");
  assert.equal(link(src, "/labor").searchParams.get("start"), "2020-01");
  assert.equal(link(src, "/labor").searchParams.has("ns"), false);
  assert.equal(link(src, "/labor?wiki=svwiki").search, "?wiki=svwiki");
  assert.equal(link(src, "https://elsewhere.test/labor").search, "");
  assert.equal(link(src.replace("year", "month"), "/cohorts").searchParams.has("activityTiers"), false);
  assert.equal(link("/cohorts?wiki=frwiki&activityTiers=", "/labor").searchParams.get("activityTiers"), "");
  assert.equal(link("/compare?wikis=enwiki,frwiki", "/cohorts").search, "?wiki=enwiki");
  assert.equal(link("/gdp?wiki=frwiktionary", "/labor").search, "?wiki=frwiktionary");
  assert.equal(link("/gdp?wiki=nonsense", "/labor").search, "");
});

test("discovery routes are linked and built from tracked dashboard sources", async () => {
  const config = await readFile(new URL("./observablehq.config.js", import.meta.url), "utf8");
  for (const route of ["compare", "cohorts", "coverage", "saved", "learn", "edit-variation"]) {
    assert.ok(config.includes('path: "/' + route + '"'));
    assert.match(await readFile(new URL("./src/" + route + ".md", import.meta.url), "utf8"), /^# /m);
  }
  const filters = await readFile(new URL("./src/components/filters.js", import.meta.url), "utf8");
  assert.doesNotMatch(filters, /!(namespaces|userTypes)\?\.length\s*\|\|/);
});

test("edition labels match the roster when browsers omit language names", async () => {
  const roster = JSON.parse(await readFile(new URL("./src/top-wikipedias.json", import.meta.url), "utf8"));
  const controls = await readFile(new URL("./src/components/edition-name.js", import.meta.url), "utf8");
  for (const {code, name} of roster.editions.filter(d => ["war", "ceb", "arz", "zh-min-nan", "simple"].includes(d.code))) {
    assert.ok(controls.includes("  " + code.replaceAll("-", "_") + ': "' + name + '"'));
  }
});

test("every page with a next step shows its view actions", async () => {
  const read = name => readFile(new URL(`./src/${name}`, import.meta.url), "utf8");
  const [, connections] = (await read("components/explore.js")).match(/const connections = \{([\s\S]*?)\n\};/);
  for (const [, route] of connections.matchAll(/^ {2}"\/([\w-]*)":/gm)) {
    // filters.js installs them for the pages that use it; the others call it themselves.
    assert.match(await read(`${route || "index"}.md`), /from "\.\/components\/filters\.js"|^installExploration\(\)/m, route);
  }
});
