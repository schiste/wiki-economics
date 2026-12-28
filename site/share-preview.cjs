"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {editionName} = require("./src/components/edition-name.js");
const {matchesEntityTag, staticEntityTag} = require("./static-cache.cjs");
const {treeImage} = require("./tree-image.cjs");

const IMAGE = /^\/experiments\/tree\/([a-z_]+)\.png$/;
const DATA = /^experiments-data\.[0-9a-f]+\.json$/;

/** The trees of the published site, read again only after a new release. */
function createTrees(distDir) {
  let known = {tag: null};
  return () => {
    const folder = path.join(distDir, "_file");
    const name = fs.existsSync(folder) && fs.readdirSync(folder).find((file) => DATA.test(file));
    if (!name) return null;
    const tag = staticEntityTag(path.join(folder, name));
    if (tag !== known.tag) {
      const {editions} = JSON.parse(fs.readFileSync(path.join(folder, name), "utf8"));
      known = {tag, images: new Map(), themes: new Map(Object.entries(editions).flatMap(([wiki, {themes}]) => themes ? [[wiki, themes]] : []))};
    }
    return known;
  };
}

/** What a messenger or social site shows for a link. The names come from the data, never from the address. */
function previewTags(wiki, origin) {
  const title = wiki ? `${editionName(wiki)} Wikipedia, cut open` : "Five ways to meet Wikipedia";
  const description = "Every year adds a ring, and each direction is a theme. See what the editors of any Wikipedia write about.";
  const tags = {"og:type": "website", "og:site_name": "Wiki Economics", "og:title": title, "og:description": description,
    "og:image": `${origin}/experiments/tree/${wiki || "enwiki"}.png`, "og:image:width": 1200, "og:image:height": 630,
    "og:image:alt": `Growth rings of ${editionName(wiki || "enwiki")} Wikipedia`};
  const attribute = (value) => String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  return `<meta name="description" content="${attribute(description)}">\n<meta name="twitter:card" content="summary_large_image">\n`
    + Object.entries(tags).map(([name, value]) => `<meta property="${name}" content="${attribute(value)}">\n`).join("");
}

/** Answers for the experiments page and its pictures, or returns false to leave the request to others. */
function createSharePreview(distDir) {
  const currentTrees = createTrees(distDir);
  return function sharePreview(req, res, url, origin) {
    const asked = IMAGE.exec(url.pathname)?.[1];
    const page = path.join(distDir, "experiments.html");
    if (!asked && (url.pathname !== "/experiments" || !fs.existsSync(page))) return false;
    const trees = currentTrees();
    const wiki = asked ?? url.searchParams.get("wiki");
    const themes = trees?.themes.get(wiki);
    if (!trees || (asked && !themes)) return false;
    const chosen = themes ? wiki : null;
    const [, base] = (asked ? trees.tag : staticEntityTag(page)).split('"');
    const ETag = `W/"${base}-${chosen ?? "all"}"`;
    const headers = {ETag, "Cache-Control": asked ? "public, max-age=86400" : "public, no-cache"};
    if (matchesEntityTag(req.headers["if-none-match"], ETag)) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    if (asked && !trees.images.has(wiki)) trees.images.set(wiki, treeImage(themes));
    const body = asked ? trees.images.get(wiki)
      : Buffer.from(fs.readFileSync(page, "utf8").replace("</head>", () => previewTags(chosen, origin()) + "</head>"));
    res.writeHead(200, {...headers, "Content-Type": asked ? "image/png" : "text/html; charset=utf-8", "Content-Length": body.length});
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  };
}

module.exports = {createSharePreview};
