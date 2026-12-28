import {languageName} from "./edition-name.js";
import {parseWiki} from "./wiki-projects.js";

/** Letters that do not lose their mark when text is decomposed. */
const LETTERS = {"ı": "i", "ł": "l", "ø": "o", "đ": "d", "ð": "d", "ß": "ss", "æ": "ae", "œ": "oe"};
/** Codes people know from articles and addresses, for editions whose database keeps an older one. */
const OTHER_CODES = {als: "gsw", bat_smg: "sgs", be_x_old: "be-tarask", fiu_vro: "vro", no: "nb",
  roa_rup: "rup", zh_classical: "lzh", zh_min_nan: "nan", zh_yue: "yue"};

/** Text as it is compared: without case, accents and other marks. */
export const plain = text => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/[ıłøđðßæœ]/g, letter => LETTERS[letter]).replaceAll("_", "-").trim();

function ownName(code) {
  try { return new Intl.DisplayNames([code], {type: "language"}).of(code); } catch { return code; }
}

/** Everything a visitor may type for each edition, published here or not. */
export function editionIndex({published, missing}) {
  const names = new Map();
  return [...published, ...missing].flatMap((wiki, i) => {
    const {project, language} = parseWiki(wiki) ?? {};
    if (!project) return [];
    const code = plain(language);
    if (!names.has(code)) names.set(code, [languageName(language), ownName(code)].map(plain));
    return [{wiki, project, code: plain(wiki), codes: [code, OTHER_CODES[language] ?? code], names: names.get(code), published: i < published.length}];
  });
}
