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
  return !markdown.includes('const ranking = await FileAttachment("top-wikipedias.json").json()') ||
    !markdown.includes("ranking.editions.map") || !markdown.includes("top50Wikis.map") ||
    !markdown.includes("publishedWikiIds.has(wiki)");
}

export function missingTop50CampaignProtocol({server, dispatcher, qualificationWrapper, admin, homepage}) {
  const routeStart = server.indexOf('if (action === "onboard-top50")');
  const routeEnd = server.indexOf('if (action === "update-lifecycle")', routeStart);
  const route = routeStart >= 0 && routeEnd > routeStart ? server.slice(routeStart, routeEnd) : "";
  const qualifyWindow = source => {
    const start = source.indexOf('case "qualify"');
    const end = source.indexOf('case "promote-qualification"', start);
    const block = start >= 0 && end > start ? source.slice(start, end) : "";
    return block.includes("qualify-wiki") && /--source-window-size[\s\S]{0,32}[\"']1[\"']/.test(block);
  };
  const homepageCells = [...String(homepage || "").matchAll(/```js\s*([\s\S]*?)```/g)].map(([, cell]) => cell);
  const plotCell = homepageCells.find((cell) => cell.includes("Plot.plot(")) || "";
  const checks = [
    ["authenticated queue route", route.includes('ADMIN_EXECUTION_MODE !== "queue"')],
    ["single-flight queue guard", /operations\.running\.length > 0 \|\| operations\.queued\.length > 0/.test(route)],
    ["hidden qualification registration", /registerWikiLifecycle\(\{\s*wiki: candidateWiki,\s*mode: "qualification"/s.test(route)],
    ["bounded medium worker qualification", /resourceClass: "medium_large"/.test(route)
      && /top50Campaign: true/.test(route) && /action: "qualify"/.test(route)
      && !route.includes("promote-qualification")],
    ["one-at-a-time source window", qualifyWindow(server) && qualifyWindow(dispatcher)],
    ["resource-governed qualification wrapper", /request\.top50Campaign === true[\s\S]{0,180}run-qualify-wiki\.sh/.test(dispatcher)
      && /childEnvironment\.WIKI_ECON_SOURCE_WINDOW_SIZE = "1"/.test(dispatcher)
      && /WIKI_ECON_PREPARE_COMMAND=qualify-wiki/.test(qualificationWrapper)
      && /WIKI_ECON_PERSISTENT_STORAGE_RESERVE_BYTES/.test(qualificationWrapper)
      && /WIKI_ECON_MEMORY_CEILING_BYTES/.test(qualificationWrapper)],
    ["success-only sequential continuation", /completed\.state === "succeeded" && request\.top50Campaign === true/.test(dispatcher)
      && /queueNextTop50Qualification\(request, dirs, runningPath\)/.test(dispatcher)],
    ["admin progress and monthly promotion notice", /runCommand\("onboard-top50"/.test(admin)
      && /Monthly refresh begins only after it is explicitly promoted as published and scheduled/.test(admin)],
    ["homepage roster renders independently of chart modules", homepageCells.length > 1
      && !homepageCells[0].includes('import * as Plot from "npm:@observablehq/plot"')
      && plotCell.includes('import * as Plot from "npm:@observablehq/plot"')],
  ];
  return checks.filter(([, passed]) => !passed).map(([name]) => name);
}
