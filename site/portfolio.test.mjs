import {test} from "node:test"
import assert from "node:assert/strict"
import {copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {spawnSync} from "node:child_process"

test("portfolio projects the latest metrics and bounds the encoded payload", t => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-"))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  mkdirSync(join(root, "data"))
  const loader = join(root, "portfolio.mjs")
  copyFileSync(new URL("./src/portfolio.json.js", import.meta.url), loader)
  mkdirSync(join(root, "components"))
  for (const name of ["wiki-projects.js", "wiki-project-data.js"]) {
    copyFileSync(new URL("./src/components/" + name, import.meta.url), join(root, "components", name))
  }
  const write = (name, data) => writeFileSync(join(root, "data", "defaults_" + name + ".json"), JSON.stringify(data))
  const run = () => spawnSync(process.execPath, [loader], {encoding: "utf8"})
  const row = {wiki: "frwiki", extra: "unused", period: "2025", total_edits: 8}
  write("gdp", {wikis: [row, {wiki: "frwiktionary"}], maxMonth: "2026-11", output: [{period: "2024"}, row], rangeByWiki: [{wiki: "all", mn: "2000", mx: "2026-08"}, {...row, mn: "2001", mx: "2026-08"}, {wiki: "frwiktionary", mn: "2000", mx: "2026-07"}]})
  write("labor", {workforce: [], churn: []})
  write("patrol", {patrol: []})
  write("inequality", {data: []})
  write("edit_variation", {topVariation: Array(9).fill(row)})
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  assert.equal(value.output.length, 2)
  assert.deepEqual(value.wikis, [{wiki: "frwiki"}])
  assert.deepEqual(value.projects, ["wikipedia", "wiktionary"])
  assert.equal(value.latestOutput.total_edits, 8)
  assert.equal(value.coverageStart, "2001")
  assert.deepEqual(value.earlierEditions, [{wiki: "frwiki", through: "2026-08"}])
  assert.equal(value.topVariation.length, 5)
  assert.doesNotMatch(result.stdout, /unused/)
  write("edit_variation", {topVariation: [{page_title: "測".repeat(11000)}]})
  assert.match(run().stderr, /exceeds 30 KiB/)
})
