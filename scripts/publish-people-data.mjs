#!/usr/bin/env node
// One small file per edition, so that a page about one edition does not load all of them.
import {mkdirSync, writeFileSync} from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {peopleFiles} from "../site/data-build/people-files.js";

export function publishPeopleData(outputDir, distDir) {
  const directory = path.join(distDir, "people-data");
  mkdirSync(directory, {recursive: true});
  let files = 0;
  for (const [wiki, text] of peopleFiles(outputDir)) {
    writeFileSync(path.join(directory, `${wiki}.json`), text);
    files += 1;
  }
  return files;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [outputDir, distDir] = process.argv.slice(2);
  if (!distDir) throw new Error("usage: publish-people-data.mjs OUTPUT_DIR DIST_DIR");
  process.stdout.write(`Published the people of ${publishPeopleData(outputDir, distDir)} editions.\n`);
}
