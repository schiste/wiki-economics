/** Address of a page on its own edition; titles come from the dumps with underscores. */
export function articleUrl(wiki, title) {
  return `https://${wiki.replace(/wiki$/, "").replaceAll("_", "-")}.wikipedia.org/wiki/${encodeURIComponent(title)}`;
}
