/** The directions of a tree, clockwise from the top. Ids match config/article-themes.json. */
export const THEMES = [
  {id: "people", label: "Biographies"},
  {id: "media", label: "Film, music & games"},
  {id: "sport", label: "Sport"},
  {id: "arts", label: "Arts & ideas"},
  {id: "places", label: "Places"},
  {id: "society", label: "History & society"},
  {id: "science", label: "Science & tech"},
  {id: "other", label: "Other"},
];

/** All themes of each year together. */
export function yearlyTotals({people, bots}) {
  const [humans, automated] = [people, bots].map(rows => rows.map(row => row.reduce((a, b) => a + b, 0)));
  return humans.map((edits, i) => ({year: 2001 + i, people: edits, bots: automated[i]}));
}

/**
 * Stack years into growth rings. Each theme is a direction, and the area added
 * in that direction each year follows the number of edits, so a large theme does
 * not look larger than it is. The furthest theme reaches 1.
 */
export function growthRings({people, bots}) {
  let total = Array(THEMES.length).fill(0);
  const rings = people.map((row, i) => {
    const inner = total;
    const middle = inner.map((edits, theme) => edits + row[theme]);
    const outer = middle.map((edits, theme) => edits + bots[i][theme]);
    total = outer;
    return {year: 2001 + i, inner, middle, outer};
  });
  const largest = Math.max(...total, 1);
  const scale = sums => sums.map(edits => Math.sqrt(edits / largest));
  return rings.map(({year, inner, middle, outer}) => ({year, inner: scale(inner), middle: scale(middle), outer: scale(outer)}));
}

/** Position on the axis of a theme; the first theme points up and the others follow clockwise. */
export function ringPoint(radius, theme) {
  const angle = (theme / THEMES.length) * 2 * Math.PI - Math.PI / 2;
  return [radius * Math.cos(angle), radius * Math.sin(angle)];
}

/** Smooth closed SVG outline through one radius per theme. */
export function ringOutline(radii, size) {
  const points = radii.map((r, theme) => ringPoint(r * size, theme));
  const at = i => points[(i + points.length) % points.length];
  const text = ([x, y]) => x.toFixed(1) + "," + y.toFixed(1);
  // One sixth of the chord between neighbours gives a Catmull-Rom curve.
  const handle = (i, direction) => at(i).map((v, axis) => v + direction * (at(i + 1)[axis] - at(i - 1)[axis]) / 6);
  return "M" + text(at(0)) + points.map((_, i) =>
    "C" + [handle(i, 1), handle(i + 1, -1), at(i + 1)].map(text).join(" ")).join("") + "Z";
}
