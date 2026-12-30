import {unpackMonths} from "./month-series.js";

const add = (one, other) => one.map((value, i) => value + other[i]);
const date = month => new Date(Date.UTC(2001, month));

/** People with at least so many edits, per month, in articles and on all pages. */
export function coreSeries({levels, months}, level) {
  const total = scope => levels[scope].slice(level).map(packed => unpackMonths(packed, months)).reduce(add);
  const [articles, all] = [total("articles"), total("all_pages")];
  const first = all.findIndex(people => people > 0);
  return first < 0 ? [] : all.map((people, month) => ({date: date(month), articles: articles[month], all: people})).slice(first);
}

/** The sum over all editions and the number of different people, per month. */
export function countedOnce({once, months}, scope, least) {
  const [sum, people, several] = once[scope][least].map(packed => unpackMonths(packed, months));
  const first = sum.findIndex(value => value > 0);
  return sum.map((value, month) => ({date: date(month), sum: value, people: people[month], several: several[month]})).slice(first);
}
