export function invalidEditionRanking(ranking) {
  if (!ranking || ranking.source !== "https://meta.wikimedia.org/wiki/List_of_Wikipedias" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(ranking.rankedOn) || !Array.isArray(ranking.editions) || ranking.editions.length !== 50) {
    return true;
  }
  const codes = new Set();
  const databaseNames = new Set();
  return ranking.editions.some((edition, index) => {
    const code = edition?.code;
    const databaseName = typeof code === "string" ? code.replaceAll("-", "_") + "wiki" : "";
    if (edition?.rank !== index + 1 || typeof code !== "string" || !/^[a-z]+(?:-[a-z]+)*$/.test(code) ||
        typeof edition.name !== "string" || !edition.name.trim() || codes.has(code) || databaseNames.has(databaseName)) {
      return true;
    }
    codes.add(code);
    databaseNames.add(databaseName);
    return false;
  });
}

export function unsupportedEditionDatabases(ranking, source) {
  const inventory = source.split("const WIKIPEDIA_DATABASES: &[&str] = &[")[1]?.split("];", 1)[0] ?? "";
  const available = new Set([...inventory.matchAll(/"([a-z0-9_]+wiki)"/g)].map(([, wiki]) => wiki));
  return (Array.isArray(ranking.editions) ? ranking.editions : [])
    .map(edition => typeof edition?.code === "string" ? `${edition.code.replaceAll("-", "_")}wiki` : null)
    .filter(wiki => wiki && !available.has(wiki));
}

export function missingRankedRoster(markdown) {
  return !markdown.includes('import ranking from "./top-wikipedias.json"') ||
    !markdown.includes("ranking.editions.map") || !markdown.includes("top50Wikis.map") ||
    !markdown.includes("publishedWikiIds.has(wiki)");
}
