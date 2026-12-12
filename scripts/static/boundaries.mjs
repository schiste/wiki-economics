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

check("Parse environment settings only at startup", ["site/admin-server.cjs"],
  source => /parseInt\(\s*process\.env|process\.env\.WIKI_ECON_(?:ADMIN_(?:ENABLED|SECURE_COOKIES|PORT|SESSION_TTL_SECS|OPERATION_STALE_SECS|DISPATCH_MINUTES)|SITE_PORT)\b/.test(source),
  "Number.parseInt(process.env.WIKI_ECON_ADMIN_PORT)");
check("Keep environment variables out of client code", client,
  source => /\b(?:process\.env|import\.meta\.env)\b/.test(source), "process.env.INTERNAL_URL");

const loader = ["site/src/components/browser-data.js"];
check("Parse partition metadata before selecting rows", loader,
  source => !source.includes("validateBrowserIndex(await response.json())") || !source.includes("index.entries.every(validPartition)"),
  "return response.json()");
check("Use the complete metric selection without silent defaults", loader,
  source => /grouped\.get\([^)]+\)\s*(?:\|\||\?\?)\s*\[\]/.test(source), "grouped.get(name) ?? []");

import {dirname, join} from "node:path";
const modules = new Map([...client, ...globSync("site/*.cjs").filter(path => !path.endsWith(".test.cjs"))]
  .map(path => [path, readFileSync(path, "utf8")]));

function checkLayers(files) {
  const visited = new Set();
  const visiting = new Set();
  function visit(path) {
    if (visiting.has(path)) throw new Error("Circular dependency: " + [...visiting, path].join(" -> "));
    if (visited.has(path)) return;
    visiting.add(path);
    const imports = /\b(?:from\s+|(?:import|require)\s*(?:\(\s*)?)["']([^"']+)["']/g;
    for (const [, specifier] of files.get(path).matchAll(imports)) {
      const target = join(dirname(path), specifier);
      if (path.startsWith("site/src/") &&
          (specifier.startsWith("node:") || specifier.endsWith(".cjs") ||
           (specifier.startsWith(".") && !target.startsWith("site/src/")))) {
        throw new Error(path + " imports a server dependency: " + specifier);
      }
      if (specifier.startsWith(".") && files.has(target)) visit(target);
    }
    visiting.delete(path);
    visited.add(path);
  }
  for (const path of files.keys()) visit(path);
}

checkLayers(modules);
if (process.argv.includes("--probe")) {
  for (const source of ['import "./a.js"', 'import "../admin-server.cjs"']) {
    let rejected = false;
    try { checkLayers(new Map([["site/src/a.js", source]])); }
    catch (error) { rejected = /Circular dependency|server dependency/.test(error.message); }
    if (!rejected) throw new Error("Missed invalid import: " + source);
  }
}

const admin = ["site/src/admin.md"];
const controls = ["site/src/components/admin-console.js"];
check("Use the common operation state policy", [...admin, ...controls, "site/admin-operation-status.cjs"],
  source => /\b(?:entry|run|direct|operation)\.exitCode\s*[!=]==?\s*0/.test(source),
  "run.exitCode === 0");
check("Bind poll lifecycle to an abortable request", controls,
  source => !source.includes("previous.controller.abort()") || !source.includes("if (state !== request) return"),
  "let stopped = false");
check("Guard admin submissions before dispatch", admin,
  source => !source.includes("const runCommand = createCommandRunner("), "async function runCommand() {}");
check("Surface failed admin responses", admin,
  source => /onError:\s*\(\)\s*=>\s*\{\s*\}/.test(source) || !source.includes("!r.ok || data.error"),
  "if (data.error) return");

const machine = ["site/machine-api.cjs"];
check("Use pipeline to close file responses", [...machine, "site/admin-server.cjs", "site/file-response.cjs"],
  source => /\.pipe\s*\(/.test(source), "source.pipe(response)");
check("Avoid blocking and duplicate materialization during decode", machine,
  source => /readFileSync\((?:loaded\.file|file)\)|table\.toArray\(\)\.map|observed\.includes\(period\)/.test(source),
  "table.toArray().map(normalize)");
check("Bound decoded partitions by bytes and coalesce concurrent reads", machine,
  source => !source.includes("createMetricCache(METRIC_ROWS_CACHE_BUDGET_BYTES, ESTIMATED_BYTES_PER_ROW)"),
  "const metricRowsCache = new Map()");
