import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";

export function homepageJavaScriptSyntaxErrors(markdown) {
  const cells = [...markdown.matchAll(/```js\s*([\s\S]*?)```/g)].map(([, source]) => source);
  if (!cells.length) return ["no fenced JavaScript cells"];
  const directory = mkdtempSync(join(tmpdir(), "wiki-econ-homepage-js-"));
  try {
    return cells.flatMap((source, index) => {
      const path = join(directory, `${index}.mjs`);
      writeFileSync(path, source);
      const result = spawnSync(process.execPath, ["--check", path], {encoding: "utf8"});
      return result.status === 0 ? [] : [`cell ${index + 1}: ${(result.stderr || result.stdout || "node --check failed").trim()}`];
    });
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}
