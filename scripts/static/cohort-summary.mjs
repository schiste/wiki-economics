import {readFileSync} from "node:fs";

const cohortPage = "site/src/cohorts.md";
function unsafeCohortSummaryInterpolation(source) {
  return /\$\{\s*visibleCohorts\.length\s*>\s*0\s*\?/.test(source);
}
const cohortSummaryReference = /\$\{\s*cohortSummaryMarkup\s*\}/;
if (process.argv.includes("--probe")) {
  const leakedConditional = "${visibleCohorts.length > 0 ? html`<div>` : null}";
  const precomputedMarkup = "${cohortSummaryMarkup}";
  if (!unsafeCohortSummaryInterpolation(leakedConditional)
      || unsafeCohortSummaryInterpolation(precomputedMarkup)
      || !cohortSummaryReference.test(precomputedMarkup)) {
    throw new Error("Missed cohort summary interpolation regression");
  }
}
const cohortPageSource = readFileSync(cohortPage, "utf8");
if (unsafeCohortSummaryInterpolation(cohortPageSource) || !cohortSummaryReference.test(cohortPageSource)) {
  throw new Error(cohortPage + ": Compute conditional summary markup in a JavaScript cell before Markdown interpolation");
}

function localBucketChanges(source) {
  const cells = source.split("```js").map(block => block.split("```")[0]);
  return !/makeRowsLoader|loadCohortRows/.test(source)
    && cells.some(cell => cell.includes("editionCohorts(editions, wiki)") && !cell.includes("activityTiers"))
    && cells.some(cell => cell.includes("Generators.input(controls.tierInput)") && !cell.includes("wikiInput"));
}
if (!localBucketChanges(cohortPageSource)) throw new Error("Keep cohort bucket changes independent of edition loading");
if (process.argv.includes("--probe") && localBucketChanges(cohortPageSource.replace(
  "editionCohorts(editions, wiki)", "editionCohorts(editions, wiki, activityTiers)"
))) throw new Error("Missed cohort filter recomputation");
