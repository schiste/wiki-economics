#!/usr/bin/env node
"use strict";

// Writes the browser's copy of config/wikimedia-projects.json. Use --check in tests.
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const target = path.join(root, "site/src/components/wiki-project-data.js");

function browserCopy() {
  const {projects, content_namespaces} = JSON.parse(fs.readFileSync(path.join(root, "config/wikimedia-projects.json"), "utf8"));
  const rows = projects.map(project => `  ${JSON.stringify(project)},`).join("\n");
  const spaces = Object.entries(content_namespaces).map(([wiki, list]) => `  ${wiki}: ${JSON.stringify(list)},`).join("\n");
  return "// Written by scripts/generate-wiki-projects.cjs from config/wikimedia-projects.json.\n" +
    `export const PROJECTS = [\n${rows}\n];\n\n` +
    "/** Editions whose content is not only in the main namespace, 0. */\n" +
    `export const CONTENT_NAMESPACES = {${spaces ? `\n${spaces}\n` : ""}};\n`;
}

if (require.main === module) {
  if (!process.argv.includes("--check")) fs.writeFileSync(target, browserCopy());
  else if (fs.readFileSync(target, "utf8") !== browserCopy()) {
    console.error("site/src/components/wiki-project-data.js is out of date: run node scripts/generate-wiki-projects.cjs");
    process.exitCode = 1;
  }
}

module.exports = {browserCopy, target};
