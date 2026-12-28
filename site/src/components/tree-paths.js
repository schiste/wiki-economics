import {growthRings, ringOutline} from "./ring-geometry.js";

/**
 * A whole tree in two paths: even-odd filling leaves only the wanted bands.
 * A tree of a single theme has no width, so its outline is drawn as a line below them.
 */
export function treePaths(themes, size) {
  const rings = growthRings(themes);
  const band = (from, to) => rings.map(ring => ringOutline(ring[from], size) + ringOutline(ring[to], size)).join("");
  const sum = rows => rows.flat().reduce((a, b) => a + b, 0);
  return {people: band("inner", "middle"), bots: band("middle", "outer"), outline: ringOutline(rings.at(-1).outer, size),
    mostly: sum(themes.bots) > sum(themes.people) ? "bots" : "people"};
}
