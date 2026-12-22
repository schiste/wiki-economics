/** Percentage of a class still editing after each full year, from year 0. */
export function stayCurve(stayed) {
  return stayed.map(count => 100 * count / stayed[0]);
}

/** Years at which readers place a guess: early, middle and last. */
export function guessYears(lastYear) {
  const middle = Math.max(2, Math.round(lastYear / 3));
  return [...new Set([1, middle, lastYear])].filter(year => year <= lastYear);
}

/** Straight lines from 100% through the guesses, one value per year. */
export function guessCurve(guesses) {
  const points = [[0, 100], ...guesses];
  const curve = [100];
  for (let i = 1; i < points.length; i++) {
    const [[x0, y0], [x1, y1]] = [points[i - 1], points[i]];
    for (let year = x0 + 1; year <= x1; year++) curve[year] = y0 + (y1 - y0) * (year - x0) / (x1 - x0);
  }
  return curve;
}

/** Average distance in percentage points, ignoring the shared start. */
export function guessError(guess, actual) {
  const gaps = guess.slice(1).map((value, i) => Math.abs(value - actual[i + 1]));
  return gaps.reduce((a, b) => a + b, 0) / gaps.length;
}
