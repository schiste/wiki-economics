const names = new Intl.DisplayNames(["en"], {type: "language"});

// Browsers do not know these codes, or name them differently.
const OWN_NAMES = {
  all: "All Wikipedias",
  arzwiki: "Egyptian Arabic",
  azbwiki: "South Azerbaijani",
  cebwiki: "Cebuano",
  cewiki: "Chechen",
  minwiki: "Minangkabau",
  shwiki: "Serbo-Croatian",
  simplewiki: "Simple English",
  warwiki: "Waray",
  zh_min_nanwiki: "Minnan",
  zh_yuewiki: "Cantonese",
};

/** The English name of an edition, such as "French" for frwiki. */
export function editionName(wiki) {
  if (Object.hasOwn(OWN_NAMES, wiki)) return OWN_NAMES[wiki];
  const code = wiki.replace(/wiki$/, "").replaceAll("_", "-");
  try { return names.of(code) ?? code; } catch { return code; }
}
