"use strict";
const {themes} = require("../../config/article-themes.json");

/** Months since January 2001, the month Wikipedia started. */
function monthIndex(month) {
  return (Number(month.slice(0, 4)) - 2001) * 12 + Number(month.slice(5, 7)) - 1;
}

/** One bit per theme an article belongs to; 0 means "Other". */
function themeMask(topics) {
  // "Media.Media*" is a catch-all: ignore it when a more precise Media topic is present.
  const precise = topics.filter(topic => !topic.endsWith("*") ||
    !topics.some(other => other !== topic && other.startsWith(topic.slice(0, topic.lastIndexOf(".") + 1))));
  const match = key => themes.reduce((mask, theme, bit) =>
    (theme[key] ?? []).some(name => precise.some(topic => name.endsWith(".") ? topic.startsWith(name) : topic === name))
      ? mask | 1 << bit : mask, 0);
  // Nearly every article has a region, so a region alone decides only when nothing else does.
  return match("topics") || match("otherwise");
}

/** Share an article's edits equally between its themes, in whole edits that keep the exact total. */
function shareEdits(counts) {
  const exact = Array(themes.length).fill(0);
  counts.forEach((edits, mask) => {
    const members = themes.map((_, i) => i).filter(i => mask >> i & 1);
    if (!members.length) members.push(themes.length - 1);
    for (const i of members) exact[i] += edits / members.length;
  });
  const whole = exact.map(value => Math.floor(value + 1e-6));
  const missing = Math.round(counts.reduce((a, b) => a + b, 0)) - whole.reduce((a, b) => a + b, 0);
  exact.map((value, i) => [value - whole[i], i]).sort((a, b) => b[0] - a[0]).slice(0, missing).forEach(([, i]) => { whole[i]++; });
  return whole;
}

module.exports = {monthIndex, shareEdits, themeMask};
