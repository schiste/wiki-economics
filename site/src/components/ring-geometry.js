/** Sum a monthly series into calendar years. */
export function yearlyTotals({people, bots}) {
  return Array.from({length: Math.ceil(people.length / 12)}, (_, y) => {
    const sum = series => series.slice(y * 12, y * 12 + 12).reduce((a, b) => a + b, 0);
    return {year: 2001 + y, people: sum(people), bots: sum(bots)};
  });
}

/**
 * Stack months into growth rings. Each calendar month is a direction, and the
 * distance added in that direction each year is the number of edits. Radii are
 * scaled so that the furthest month reaches 1.
 */
export function growthRings({people, bots}) {
  const radius = Array(12).fill(0);
  const rings = [];
  for (let start = 0; start < people.length; start += 12) {
    const inner = [...radius];
    const middle = inner.map((r, m) => r + (people[start + m] ?? 0));
    const outer = middle.map((r, m) => r + (bots[start + m] ?? 0));
    outer.forEach((r, m) => { radius[m] = r; });
    rings.push({year: 2001 + start / 12, inner, middle, outer});
  }
  const largest = Math.max(...radius, 1);
  for (const ring of rings) {
    for (const key of ["inner", "middle", "outer"]) ring[key] = ring[key].map(r => r / largest);
  }
  return rings;
}

/** Position of a month on a ring; January points up and time runs clockwise. */
export function ringPoint(radius, month) {
  const angle = (month / 12) * 2 * Math.PI - Math.PI / 2;
  return [radius * Math.cos(angle), radius * Math.sin(angle)];
}

/** Smooth closed SVG outline through one radius per calendar month. */
export function ringOutline(radii, size) {
  const points = radii.map((r, month) => ringPoint(r * size, month));
  const at = i => points[(i + points.length) % points.length];
  const text = ([x, y]) => x.toFixed(1) + "," + y.toFixed(1);
  // One sixth of the chord between neighbours gives a Catmull-Rom curve.
  const handle = (i, direction) => at(i).map((v, axis) => v + direction * (at(i + 1)[axis] - at(i - 1)[axis]) / 6);
  return "M" + text(at(0)) + points.map((_, i) =>
    "C" + [handle(i, 1), handle(i + 1, -1), at(i + 1)].map(text).join(" ")).join("") + "Z";
}
