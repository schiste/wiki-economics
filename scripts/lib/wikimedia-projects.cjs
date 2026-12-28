"use strict";

// Database names of every Wikimedia project the pipeline accepts, for the
// server and the operator scripts. The program compiles in the same file.
const {projects, databases} = require("../../config/wikimedia-projects.json");

/** Matches "frwiki" and "frwiktionary"; for use inside larger expressions. */
const WIKI_PATTERN = `[a-z0-9_]+(?:${projects.map(({suffix}) => suffix).join("|")})`;
const WIKI_NAME = new RegExp(`^${WIKI_PATTERN}$`);

/** The reviewed editions of the projects other than Wikipedia. */
function otherProjectWikis() {
  return Object.values(databases).flat();
}

module.exports = {WIKI_NAME, WIKI_PATTERN, otherProjectWikis};
