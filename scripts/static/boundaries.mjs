import {dirname, join} from "node:path";
import {globSync, readFileSync} from "node:fs";

export const sources = new Map();
for (const path of globSync([
  "scripts/*.{cjs,mjs}", "deploy/toolforge/*.cjs", "site/src/**/*.{js,md}",
  "site/*.{js,mjs,cjs}", "site/data-build/*.cjs", "package.json", "site/package.json",
])) {
  sources.set(path, readFileSync(path, "utf8"));
}

// Each policy includes a minimal regression fixture. Exercise it with
// node scripts/static/preflight.mjs --probe before committing a new policy.
const check = (name, paths, violates, fixture) => {
  if (process.argv.includes("--probe") && !violates(fixture)) {
    throw new Error(`Gate missed synthetic violation: ${name}`);
  }
  for (const path of paths) {
    if (violates(sources.get(path))) {
      console.error(`${path}: ${name}`);
      process.exitCode = 1;
    }
  }
};

// Observable executes these data-file loaders in Node during the build. They
// are server modules even though the framework requires them beside the data
// attachments in the source directory. Keep the exception explicit.
const dataLoaders = new Set(["site/src/portfolio.json.js", "site/src/account-data.json.js"]);
const isClient = path => path.startsWith("site/src/") && !dataLoaders.has(path);
const client = [...sources.keys()].filter(isClient);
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

const modules = new Map([...sources].filter(([path]) =>
  path.startsWith("site/src/") || /^site\/[^/]+\.cjs$/.test(path) && !path.endsWith(".test.cjs")));

function checkLayers(files) {
  const visited = new Set();
  const visiting = new Set();
  function visit(path) {
    if (visiting.has(path)) throw new Error("Circular dependency: " + [...visiting, path].join(" -> "));
    if (visited.has(path)) return;
    visiting.add(path);
    const imports = /\b(?:from\s+|(?:import|require)\s*(?:\(\s*)?)["']([^"']+)["']/g;
    for (const [, specifier] of files.get(path).matchAll(imports)) {
      const target = specifier.startsWith("/") ? join("site/src", specifier) : join(dirname(path), specifier);
      if (isClient(path) &&
          (specifier.startsWith("node:") || specifier.endsWith(".cjs") || dataLoaders.has(target) ||
           (specifier.startsWith(".") && !target.startsWith("site/src/")))) {
        throw new Error(path + " imports a server dependency: " + specifier);
      }
      if ((specifier.startsWith(".") || specifier.startsWith("/")) && files.has(target)) visit(target);
    }
    visiting.delete(path);
    visited.add(path);
  }
  for (const path of files.keys()) visit(path);
}

checkLayers(modules);
if (process.argv.includes("--probe")) {
  checkLayers(new Map([["site/src/account-data.json.js", 'import "node:fs"']]));
  for (const source of ['import "./a.js"', 'import "../admin-server.cjs"',
    'import "./account-data.json.js"', 'import "./portfolio.json.js"', 'import "/account-data.json.js"']) {
    let rejected = false;
    try { checkLayers(new Map([["site/src/a.js", source]])); }
    catch (error) { rejected = /Circular dependency|server dependency/.test(error.message); }
    if (!rejected) throw new Error("Missed invalid import: " + source);
  }
}

const admin = globSync("site/src/components/admin-*.js").filter(path => path !== "site/src/components/admin-console.js");
const adminClient = ["site/src/components/admin-client.js"];
const adminApp = ["site/src/components/admin-app.js"];
const controls = ["site/src/components/admin-console.js"];
check("Use the common operation state policy", [...admin, ...controls, "site/admin-operation-status.cjs"],
  source => /\b(?:entry|run|direct|operation)\.exitCode\s*[!=]==?\s*0/.test(source),
  "run.exitCode === 0");
check("Bind poll lifecycle to an abortable request", controls,
  source => !source.includes("previous.controller.abort()") || !source.includes("if (state !== request) return"),
  "let stopped = false");
check("Guard admin submissions before dispatch", adminClient,
  source => !source.includes("const runCommand = createCommandRunner("), "async function runCommand() {}");
check("Surface failed admin responses", adminClient,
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

const browserCache = ["site/src/components/browser-cache.js"];
check("Never scan partition payloads to compute the cache budget", browserCache,
  source => /objectStore\(STORE_NAME\)\.getAll\(|current\.shift\(\)/.test(source),
  "db.objectStore(STORE_NAME).getAll()");
check("Update metadata and payloads atomically", browserCache,
  source => !source.includes('database.transaction([METADATA, STORE_NAME], "readwrite")'),
  'database.transaction(STORE_NAME, "readwrite")');
check("Bound partition reads and clear pending entries", loader,
  source => !source.includes("Promise.all(entries.slice(") || !source.includes("pending.delete(key)"),
  "for (const entry of entries) await fetch(entry.file)");
check("Persist dashboard state in versioned adapters", client.filter(path =>
  !["site/src/components/admin-console.js", "site/src/components/filters.js"].includes(path)),
  source => /\b(?:localStorage|sessionStorage)\s*\.\s*setItem\s*\(/.test(source),
  "localStorage.setItem(key, value)");
check("Clear operator data on logout", adminClient,
  source => !source.includes("receiptSession.clear()"), "signedOut = () => redirect()");
check("Sign out through the client", adminApp,
  source => !/onclick=\$\{signOut\}/.test(source) || !source.includes("client.signOut()"),
  "signOut = () => redirect()");

check("Release chart Blob URLs on failure", ["site/src/components/exports.js"],
  source => (source.match(/URL\.createObjectURL\(/g) || []).length !==
    (source.match(/finally\s*\{\s*URL\.revokeObjectURL\(/g) || []).length,
  "URL.createObjectURL(blob)");
check("Reuse the operator number formatter", admin,
  source => /new Intl\.NumberFormat|\.toLocaleDateString\(/.test(source),
  "new Intl.NumberFormat()");

const fingerprint = "src/fingerprint.rs";
sources.set(fingerprint, readFileSync(fingerprint, "utf8"));
check("Track registrations in both site and dashboard caches", [fingerprint],
  source => ["site_stage_inputs", "dashboard_defaults_inputs"].some(name =>
    !source.split(`fn ${name}(`)[1]?.split("\n}")[0].includes("registration_inputs(")),
  "fn site_stage_inputs() {\n}\nfn dashboard_defaults_inputs() { registration_inputs()\n}");

const patrol = "src/patrol.rs";
sources.set(patrol, readFileSync(patrol, "utf8"));
check("Keep registration names and months out of per-account hash maps", [patrol],
  source => /let\s+mut\s+(?:accounts|account_names)\s*=\s*HashMap\b/.test(source),
  "let mut account_names = HashMap::<i64, String>::new();");

const dashboardStyle = "site/src/style.css";
sources.set(dashboardStyle, readFileSync(dashboardStyle, "utf8"));
check("Separate charts and summary values with spacing", [dashboardStyle],
  css => /\.(?:chart-section|kpi-card|portfolio-figure|portfolio-split)\s*\{[^{}]*\b(?:border|box-shadow)\s*:\s*(?!\s*(?:0|none)\s*[;}])[^;}]+/.test(css),
  ".chart-section { border: 1px solid gray; }");
check("Keep shared control sizing and focus feedback", [dashboardStyle],
  css => !/:root\s*\{[^}]*--wk-control-height:\s*30px;/.test(css) ||
    !/@media \(pointer: coarse\)[^{]*\{\s*:root\s*\{[^}]*--wk-control-height:\s*36px;/.test(css) ||
    !/button, select, input[^{}]*\{[^}]*min-height:\s*var\(--wk-control-height\)[^}]*font:\s*var\(--wk-control-font\)/.test(css) ||
    !/button, input, textarea, select[^{}]*:focus-visible\s*\{[^}]*outline:/.test(css),
  ":root { --wk-control-height: 44px; } button { min-height: var(--wk-control-height); }");

check("Keep filter summaries sticky across screen sizes", [dashboardStyle],
  css => !/\.filters-bar\s*\{[^}]*position:\s*sticky/.test(css) ||
    !/\.observablehq--block:has\(> \.filters-bar\)\s*\{[^}]*display:\s*contents/.test(css) ||
    /\.filters-bar(?::not\(\.filters-collapsed\))?\s*\{[^}]*position:\s*(?:relative|static)/.test(css.replace(/@media print\s*\{(?:[^{}]|\{[^{}]*\})*\}/g, "")),
  ".filters-bar { position: sticky } .observablehq--block:has(> .filters-bar) { display: contents } @media(max-width:740px) { .filters-bar { position: relative } }");

check("Keep dashboard explanations as wide as their charts", [dashboardStyle],
  css => /\.(?:page-intro|portfolio-deck|note|methodology)\b[^{}]*\{[^{}]*\bmax-(?:width|inline-size):\s*\d+(?:\.\d+)?(?:ch|rem|em|px)\b/.test(css),
  "#observablehq-main .note { max-width: 80ch; }");

check("Leave space for account chart count labels", ["site/src/account-creations.md"],
  source => /y:\s*\{grid: true, label: "(?:Permanent local accounts|Accounts indefinitely locally blocked)/.test(source),
  'y: {grid: true, label: "Permanent local accounts", zero: true}');
