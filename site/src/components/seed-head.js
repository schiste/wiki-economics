const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/** Positions of the seeds of a sunflower, from the centre outwards. The nth seed is at distance √n. */
export function seedPositions(seeds) {
  const positions = new Float32Array(seeds * 2);
  for (let i = 0; i < seeds; i++) {
    const distance = Math.sqrt(i + 0.5);
    positions[i * 2] = distance * Math.cos(i * GOLDEN_ANGLE);
    positions[i * 2 + 1] = distance * Math.sin(i * GOLDEN_ANGLE);
  }
  return positions;
}

/** Something familiar that seats this many people. */
export function seating(people) {
  const places = [[5, "one car"], [16, "a minibus"], [50, "one bus"], [180, "a small airliner"], [500, "a jumbo jet"], [2500, "a concert hall"]];
  return places.find(([seats]) => people <= seats)?.[1] ?? "a football stadium";
}
