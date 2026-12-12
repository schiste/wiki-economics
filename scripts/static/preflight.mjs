// Cheap, conservative checks before Knip and Clippy resolve full graphs.
import {sources} from "./boundaries.mjs";
import {globSync, readFileSync} from "node:fs";

function fail(path, message) {
  console.error(`${path}: ${message}`);
  process.exitCode = 1;
}

// This binary crate uses conventional module paths throughout src/.
const modules = new Set(["src/main.rs"]);
function inventoryDropsErrors(source) {
  return /\.filter_map\(\s*\|entry\|\s*entry\.ok\(\)|\.filter_map\(\s*Result::ok\s*\)/.test(source);
}
if (process.argv.includes("--probe") && !inventoryDropsErrors("entries.filter_map(|entry| entry.ok())")) {
  throw new Error("Missed discarded inventory error");
}

function boundedValidation(source) {
  return /cache\.truncate\(MAX_VALIDATED_GENERATIONS\)/.test(source);
}
function exclusiveStaging(source) {
  return /File::create_new\(&temporary\)/.test(source);
}
if (process.argv.includes("--probe") &&
    (boundedValidation("cache.push_front(item);") || exclusiveStaging("File::create(&temporary)"))) {
  throw new Error("Missed unbounded cache or shared staging file");
}

const rustFiles = globSync("src/**/*.rs");
for (const path of rustFiles) {
  const source = readFileSync(path, "utf8");
  if (path === "src/storage.rs" && !boundedValidation(source)) fail(path, "Bound retained generation manifests");
  if (path === "src/atomic_json.rs" && !exclusiveStaging(source)) fail(path, "Create report staging files exclusively");
  if (inventoryDropsErrors(source)) fail(path, "Propagate directory entry errors");
  if (path === "src/patrol.rs" && (source.match(/static NAMED_DURATION:/g) ?? []).length > 1) {
    fail(path, "Share serialized duration matching between patrol readers");
  }
  if (path === "src/patrol/generation.rs" && /cfg_attr\(not\(test\), allow\(dead_code\)\)/.test(source)) {
    fail(path, "Compile test-only generation helpers under cfg(test)");
  }
  const base = path.replace(/\/(main|mod)\.rs$|\.rs$/, "");
  for (const [, name] of source.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gm)) {
    modules.add(`${base}/${name}.rs`);
    modules.add(`${base}/${name}/mod.rs`);
  }
}
for (const path of rustFiles) {
  if (!modules.has(path)) fail(path, "Rust file outside the module tree");
}

// An exported declaration with no mention in any other source is private.
// Knip handles aliases, barrel re-exports and unused imports.
for (const [path, source] of sources) {
  if (!path.startsWith("site/src/components/")) continue;
  const declarations = /^export (?:async )?(?:class|function|const|let|var) ([\w$]+)/gm;
  for (const [, name] of source.matchAll(declarations)) {
    if (!sources.entries().some(([other, text]) => path !== other && text.includes(name))) {
      fail(path, `unused export ${name}`);
    }
  }
}
