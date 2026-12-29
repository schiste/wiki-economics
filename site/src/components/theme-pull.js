import {ringPoint} from "./ring-geometry.js";

const ENOUGH_EDITS = 500;

/**
 * How strongly each theme pulls each edition in one year: its share of the
 * edition's edits, divided by the average share across editions. 1 is average.
 * Editions with few edits that year are left out, because their mix is chance.
 */
export function themePulls(editions, series, year) {
  const shares = Object.entries(editions).flatMap(([wiki, {themes}]) => {
    const edits = themes?.[series][year - 2001] ?? [];
    const total = edits.reduce((a, b) => a + b, 0);
    return total < ENOUGH_EDITS ? [] : [{wiki, total, share: edits.map(value => value / total)}];
  });
  const average = Array.from({length: 8}, (_, theme) => shares.reduce((sum, {share}) => sum + share[theme], 0) / shares.length);
  return shares.map(({wiki, total, share}) => ({wiki, total, share,
    pull: share.map((value, theme) => average[theme] ? value / average[theme] : 1)}));
}

/** Where the pulls balance, in a circle of radius 1. The distance is stretched to open up the crowded middle. */
export function balancePoint(pull) {
  const total = pull.reduce((a, b) => a + b, 0);
  const [x, y] = pull.map((force, theme) => ringPoint(force / total, theme)).reduce(([a, b], [c, d]) => [a + c, b + d], [0, 0]);
  const distance = Math.hypot(x, y);
  const stretch = distance ? (1 - Math.exp(-3 * distance)) / distance : 0;
  return [x * stretch, y * stretch];
}

/** Nudge overlapping dots apart until each can be read. */
export function separate(points, gap) {
  const placed = points.map(([x, y]) => [x, y]);
  for (let round = 0; round < 80; round++) {
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        // Two dots on the same spot part along a direction that depends on their order.
        const dx = placed[j][0] - placed[i][0] || Math.cos(i + j) * 0.01;
        const dy = placed[j][1] - placed[i][1] || Math.sin(i + j) * 0.01;
        const distance = Math.hypot(dx, dy);
        if (distance >= gap) continue;
        const push = (gap - distance) / 2 / distance;
        placed[i][0] -= dx * push; placed[i][1] -= dy * push;
        placed[j][0] += dx * push; placed[j][1] += dy * push;
      }
    }
  }
  return placed;
}
