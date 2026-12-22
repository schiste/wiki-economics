/**
 * Loudness per month, from 0 to 1. A month sounds only when it beats the
 * average of the twelve before it by a tenth, so the score follows growth and
 * events instead of playing every edition all the time.
 */
export function accents(series) {
  return series.map((value, i) => {
    const before = series.slice(Math.max(0, i - 12), i);
    const usual = before.reduce((a, b) => a + b, 0) / (before.length || 1);
    if (value < 50 || value <= usual * 1.1) return 0;
    return Math.min(1, 0.25 + (usual ? (value / usual - 1.1) : 1) * 0.75);
  });
}
