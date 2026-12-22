"use strict";

const fs = require("node:fs");

// Observable puts a content hash in the name of every built asset: the bytes
// behind such a URL never change, so browsers may keep them without asking.
const HASHED_ASSET = /^\/_(?:observablehq|npm|import|file)\/(?:.*[./])?[0-9a-f]{8}\.[a-z0-9]+$/;

// `isPrivate` comes from the directory being served, never from the URL: a
// signed-in operator gets admin files from ordinary root paths too.
function staticCacheControl(assetPath, isPrivate) {
  const scope = isPrivate ? "private" : "public";
  // Pages, browser data and other stable names: reuse only after a 304.
  return HASHED_ASSET.test(assetPath) ? `${scope}, max-age=31536000, immutable` : `${scope}, no-cache`;
}

// The inode and change time tell two releases apart even when a build step
// copies the same modification time onto files of the same size.
function staticEntityTag(filePath) {
  const {size, ino, mtimeNs, ctimeNs} = fs.statSync(filePath, {bigint: true});
  return `W/"${[size, ino, mtimeNs, ctimeNs].map((part) => part.toString(36)).join("-")}"`;
}

function matchesEntityTag(header, entityTag) {
  return typeof header === "string"
    && header.split(",").some((candidate) => candidate.trim() === entityTag);
}

module.exports = {matchesEntityTag, staticCacheControl, staticEntityTag};
