#!/usr/bin/env node
"use strict";

// Writes the site's copies of config/wikimedia-projects.json and config/namespace-names.json. Use --check in tests.
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const target = path.join(root, "site/src/components/wiki-project-data.js");
const namesTarget = path.join(root, "site/src/components/namespace-names.js");
const editionsTarget = path.join(root, "site/src/wikimedia-editions.json");

function browserCopy() {
  const {projects, content_namespaces} = JSON.parse(fs.readFileSync(path.join(root, "config/wikimedia-projects.json"), "utf8"));
  const rows = projects.map(project => `  ${JSON.stringify(project)},`).join("\n");
  const spaces = Object.entries(content_namespaces).map(([wiki, list]) => `  ${wiki}: ${JSON.stringify(list)},`).join("\n");
  return "// Written by scripts/generate-wiki-projects.cjs from config/wikimedia-projects.json.\n" +
    `export const PROJECTS = [\n${rows}\n];\n\n` +
    "/** Editions whose content is not only in the main namespace, 0. */\n" +
    `export const CONTENT_NAMESPACES = {${spaces ? `\n${spaces}\n` : ""}};\n`;
}

function namespaceNames() {
  const {names} = JSON.parse(fs.readFileSync(path.join(root, "config/namespace-names.json"), "utf8"));
  const rows = Object.entries(names).map(([wiki, list]) =>
    `  ${wiki}: {${Object.entries(list).map(([n, name]) => `${n}: ${JSON.stringify(name)}`).join(", ")}},`);
  return "// Written by scripts/generate-wiki-projects.cjs from config/namespace-names.json.\n" +
    "/** Names that an edition outside Wikipedia gives to its own namespaces. */\n" +
    `export const NAMESPACE_NAMES = {\n${rows.join("\n")}\n};\n`;
}

/** Every edition Wikimedia has, so that the search can tell "not published here" from "does not exist". */
function editionList() {
  const {databases} = JSON.parse(fs.readFileSync(path.join(root, "config/wikimedia-projects.json"), "utf8"));
  const [, wikipedias] = fs.readFileSync(path.join(root, "src/fetch.rs"), "utf8").match(/WIKIPEDIA_DATABASES: &\[&str\] = &\[([^\]]+)\]/);
  const all = new Set([...Object.values(databases).flat(), ...Array.from(wikipedias.matchAll(/"(\w+)"/g), ([, wiki]) => wiki)]);
  return JSON.stringify([...all].sort()) + "\n";
}

if (require.main === module) {
  for (const [file, contents] of [[target, browserCopy()], [namesTarget, namespaceNames()], [editionsTarget, editionList()]]) {
    if (!process.argv.includes("--check")) fs.writeFileSync(file, contents);
    else if (fs.readFileSync(file, "utf8") !== contents) {
      console.error(`${path.relative(root, file)} is out of date: run node scripts/generate-wiki-projects.cjs`);
      process.exitCode = 1;
    }
  }
}

module.exports = {browserCopy, editionList, editionsTarget, namesTarget, namespaceNames, target};
