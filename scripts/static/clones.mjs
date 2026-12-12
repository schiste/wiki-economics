import {execFileSync} from "node:child_process";
import {globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";

// Compare production code across the CLI, admin server, workers and dashboard.
// Rust fixtures live in inline test modules. Preserve any code after the module.
const scratch = mkdtempSync(join(tmpdir(), "wiki-econ-clones-"));
try {
  for (const path of globSync(["src/**/*.rs", "site/*.cjs", "site/data-build/*.cjs",
    "site/src/**/*.js", "site/src/*.md", "deploy/toolforge/*.cjs"])) {
    if (path.includes(".test.") || path.endsWith("/tests.rs") || path === "src/test_support.rs") continue;
    let source = readFileSync(path, "utf8");
    if (path.endsWith(".rs")) {
      source = source.replace(/^#\[cfg\(test\)\]\s*mod \w+ \{[\s\S]*?^}/gm, "");
    }
    const cells = path.endsWith(".md");
    if (cells) {
      source = [...source.matchAll(/^\x60{3}js\b[^\n]*\n([\s\S]*?)^\x60{3}/gm)].map(match => match[1]).join("\n");
    }
    const file = join(scratch, cells ? path + ".js" : path);
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, source);
  }
  execFileSync("scripts/static/node_modules/.bin/jscpd", [
    "--min-tokens", "60", "--threshold", "2", "--reporters", "threshold", scratch,
  ], {stdio: "inherit"});
} finally {
  rmSync(scratch, {recursive: true, force: true});
}
