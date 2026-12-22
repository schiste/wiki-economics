const names = new Intl.DisplayNames(["en"], {type: "language"});

/** The English name of an edition, such as "French" for frwiki. */
export function editionName(wiki) {
  if (wiki === "all") return "All Wikipedias";
  if (wiki === "arzwiki") return "Egyptian Arabic";
  if (wiki === "warwiki") return "Waray";
  if (wiki === "cewiki") return "Chechen";
  if (wiki === "cebwiki") return "Cebuano";
  if (wiki === "zh_min_nanwiki") return "Minnan";
  if (wiki === "simplewiki") return "Simple English";
  const code = wiki.replace(/wiki$/, "").replaceAll("_", "-");
  try { return names.of(code) ?? code; } catch { return code; }
}
