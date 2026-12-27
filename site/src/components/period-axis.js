const LABEL_WIDTH = 38;
const MARGINS = 90;
const YEAR_STEPS = [1, 2, 5, 10];

function yearStep(years, limit) {
  return YEAR_STEPS.find(step => years / step <= limit) ?? YEAR_STEPS.at(-1);
}

/**
 * Date labels for a band axis of sorted years, quarters or months. Every
 * period is named while there is room; longer ranges name only the years.
 */
export function periodAxis(periods) {
  const all = [...new Set(periods)].sort();
  return width => {
    const limit = Math.max(3, Math.floor((width - MARGINS) / LABEL_WIDTH));
    // "2026-11" and "2026-Q4" need more room than a year.
    const longest = Math.max(4, ...all.map(period => period.length));
    if (all.length * longest / 4 <= limit) return {label: null, ticks: all};
    const starts = all.filter(period => /^\d{4}(?:-01|-Q1)?$/.test(period));
    const step = yearStep(starts.length, limit);
    return {
      label: null,
      ticks: starts.filter(period => Number(period.slice(0, 4)) % step === 0),
      tickFormat: period => period.slice(0, 4),
    };
  };
}
