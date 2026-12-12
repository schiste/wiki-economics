import {readFileSync, globSync} from "node:fs";

// Each policy includes a minimal regression fixture. Exercise it with
// node scripts/static/preflight.mjs --probe before committing a new policy.
const check = (name, paths, violates, fixture) => {
  if (process.argv.includes("--probe") && !violates(fixture)) {
    throw new Error(`Gate missed synthetic violation: ${name}`);
  }
  for (const path of paths) {
    if (violates(readFileSync(path, "utf8"))) {
      console.error(`${path}: ${name}`);
      process.exitCode = 1;
    }
  }
};

const client = globSync(["site/src/**/*.js", "site/src/**/*.md"]);
check("Keep heavy utility barrels out of the dashboard", client,
  source => /(?:from\s+|import\s*\(\s*)["'](?:npm:)?(?:lodash|moment|lucide-react|@mui\/icons-material)(?:@[\d.]+)?["']/.test(source),
  'import icons from "npm:lucide-react"');
check("Keep test and lint tools outside application dependencies", ["package.json", "site/package.json"],
  source => Object.keys(JSON.parse(source).dependencies ?? {}).some(name =>
    ["knip", "stylelint", "vitest", "typescript", "@playwright/test"].includes(name)),
  '{"dependencies":{"knip":"1"}}');
