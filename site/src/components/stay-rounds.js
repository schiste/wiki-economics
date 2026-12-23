const SMALLEST_CLASS = 100;
const POINTS_LOST_PER_PERSON = 5;

/** Five rounds that tell a story: a warm-up, the loyal pioneers, the crowded years, a second look, the last ones standing. */
const PLAN = [
  {joined: [2008, 2020], later: [1, 1]},
  {joined: [2001, 2005], later: [1, 2]},
  {joined: [2006, 2014], later: [5, 8]},
  {joined: [2008, 2022], later: [2, 3]},
  {joined: [2001, 2006], later: [15, 20]}
];

/** Every group of newcomers large enough to ask about, with the number still editing each full year later. */
export function newcomerClasses({editions, months}) {
  // The newest year is unfinished: its members may simply not have edited yet.
  const lastYear = 2001 + Math.ceil(months / 12) - 2;
  return Object.entries(editions).flatMap(([wiki, {classes}]) => Object.entries(classes)
    .filter(([year, stayed]) => Number(year) < lastYear && stayed[0] >= SMALLEST_CLASS)
    .map(([year, stayed]) => ({wiki, joined: Number(year), stayed: stayed.slice(0, lastYear - Number(year) + 1)})));
}

/** People left out of 100 after a number of years, which can fall between two birthdays. */
export function remaining(stayed, years) {
  const year = Math.floor(years);
  const next = stayed[year + 1] ?? stayed[year];
  return 100 * (stayed[year] + (next - stayed[year]) * (years - year)) / stayed[0];
}

/** Deal one game. The first question is about `home`; no group of newcomers is asked about twice. */
export function dealRounds(classes, home, random = Math.random) {
  const used = [];
  return PLAN.map(({joined, later}, round) => {
    const fresh = classes.filter(item => !used.includes(item));
    const fits = fresh.filter(item => item.joined >= joined[0] && item.joined <= joined[1] && item.stayed.length > later[0]);
    const preferred = round === 0 ? fits.filter(item => item.wiki === home) : fits.filter(item => !used.some(({wiki}) => wiki === item.wiki));
    const pool = [preferred, fits, fresh].find(list => list.length);
    const chosen = pool[Math.floor(random() * pool.length)];
    used.push(chosen);
    const longest = Math.min(later[1], chosen.stayed.length - 1);
    const shortest = Math.min(later[0], longest);
    const years = shortest + Math.floor(random() * (longest - shortest + 1));
    return {...chosen, years, answer: Math.round(remaining(chosen.stayed, years))};
  });
}

/** Points for a guess, and what to say about it. */
export function scoreGuess(guess, answer) {
  const gap = Math.abs(guess - answer);
  const verdict = gap === 0 ? "Spot on!" : gap <= 3 ? "So close!" : gap <= 8 ? "Good guess." : guess > answer ? "Too hopeful." : "Too gloomy.";
  return {points: Math.max(0, 100 - POINTS_LOST_PER_PERSON * gap), verdict};
}
