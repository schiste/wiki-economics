"use strict";
const {themeMask} = require("./article-theme-map.cjs");

const TAG = "classification.prediction.articletopic/";
const INDEX = Buffer.from('{"index":');
const TAB = 9;
// Column positions in the MediaWiki history dump, as listed in src/schema.rs.
const [ENTITY, EVENT, TIME, BOT, PAGE, TITLE, NAMESPACE] = [2, 3, 4, 15, 28, 30, 33];

function number(buffer, start, end) {
  let value = 0;
  for (let i = start; i < end; i++) value = value * 10 + buffer[i] - 48;
  return value;
}

/** Position of an item in the sorted list of known subjects, or -1. */
function find(items, item) {
  let low = 0;
  let high = items.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    if (items[middle] === item) return middle;
    if (items[middle] < item) low = middle + 1;
    else high = middle - 1;
  }
  return -1;
}

/** Fill pages[page_id] with themes: the shared subject first, then the article's own topics. */
function topicReader({pages, items, masks}) {
  const known = new Map();
  let page = 0;
  let articles = 0;
  // Quotes inside article text are escaped, so a quoted key can only be a real field.
  const after = (line, key, opening) => {
    const at = line.indexOf(`"${key}": ${opening}`);
    return at < 0 ? -1 : at + key.length + 4 + opening.length;
  };
  function own(line) {
    const start = after(line, "weighted_tags", "[");
    if (start < 0 || line[start] === 93) return 0;
    const tags = line.toString("utf8", start, line.indexOf('"]', start));
    if (!tags.includes(TAG)) return 0;
    const topics = tags.split('"').filter(tag => tag.startsWith(TAG)).map(tag => tag.slice(TAG.length, tag.lastIndexOf("|"))).sort();
    const key = topics.join();
    if (!known.has(key)) known.set(key, themeMask(topics));
    return known.get(key);
  }
  return {
    visit(buffer, start, end) {
      const line = buffer.subarray(start, end);
      if (line.subarray(0, 9).equals(INDEX)) {
        page = Number(/"_id": "?(\d+)/.exec(line.toString("utf8"))[1]);
        return;
      }
      if (!(page > 0 && page < pages.length)) throw new Error("Unexpected page number " + page);
      const item = after(line, "wikibase_item", '"Q');
      const subject = item < 0 ? -1 : find(items, number(line, item, line.indexOf('"', item)));
      const mask = subject < 0 ? own(line) : masks[subject];
      if (mask || subject >= 0) pages[page] = mask;
      articles++;
      page = 0;
    },
    result: () => ({articles}),
  };
}

/** Count article edits per month, people or bots, and exact combination of themes. */
function editReader({pages, months, surges}) {
  const counts = new Float64Array(months * 2 * 128);
  const titles = new Map(Object.entries(surges).map(([month, names]) => [Number(month), new Set(names)]));
  const surgeMasks = {};
  const at = new Int32Array(NAMESPACE + 2);
  return {
    visit(buffer, start, end) {
      let column = 0;
      at[0] = start;
      for (let i = start; i < end && column <= NAMESPACE; i++) if (buffer[i] === TAB) at[++column] = i + 1;
      if (column <= NAMESPACE) throw new Error("Unexpected history row");
      // Entities are page, user or revision; "r" and "c" identify a new revision.
      if (buffer[at[ENTITY]] !== 114 || buffer[at[EVENT]] !== 99) return;
      if (at[NAMESPACE + 1] - at[NAMESPACE] !== 2 || buffer[at[NAMESPACE]] !== 48) return;
      const time = at[TIME];
      const month = (number(buffer, time, time + 4) - 2001) * 12 + number(buffer, time + 5, time + 7) - 1;
      // Yearly dumps run into the unfinished month after the snapshot, which is not published.
      if (month >= months) return;
      if (!(month >= 0)) throw new Error("Unexpected edit date");
      const page = number(buffer, at[PAGE], at[PAGE + 1] - 1);
      const mask = pages[page] ?? 0;
      const bot = at[BOT + 1] - at[BOT] > 1 ? 1 : 0;
      counts[(month * 2 + bot) * 128 + mask]++;
      const wanted = titles.get(month);
      if (wanted) {
        const title = buffer.toString("utf8", at[TITLE], at[TITLE + 1] - 1);
        if (wanted.has(title)) surgeMasks[title] = mask;
      }
    },
    result: () => ({counts, surgeMasks}),
  };
}

module.exports = {editReader, topicReader};
