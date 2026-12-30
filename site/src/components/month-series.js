/**
 * A number for every month, written the shorter way: either all months from the first that is not
 * zero, or only the months in which the number changes.
 */
export function packMonths(values) {
  const from = values.findIndex(value => value !== 0);
  if (from < 0) return [];
  const all = [from, ...values.slice(from)];
  const at = values.flatMap((value, month) => value === (values[month - 1] ?? 0) ? [] : [month]);
  const changes = {at, to: at.map(month => values[month])};
  return JSON.stringify(changes).length < JSON.stringify(all).length ? changes : all;
}

/** The reverse of packMonths. */
export function unpackMonths(packed, months) {
  const values = Array(months).fill(0);
  if (Array.isArray(packed)) {
    const [from, ...rest] = packed;
    rest.forEach((value, i) => { values[from + i] = value; });
  } else {
    packed.at.forEach((month, i) => values.fill(packed.to[i], month, packed.at[i + 1] ?? months));
  }
  return values;
}

/** The sum of every year. */
export const yearSums = values => Array.from({length: Math.ceil(values.length / 12)}, (_, year) =>
  values.slice(year * 12, year * 12 + 12).reduce((sum, value) => sum + value, 0));
