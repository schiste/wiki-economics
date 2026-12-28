/** Address of one experiment as it is shown now. */
export function experimentLink(id, state, base) {
  const url = new URL(base);
  url.search = "";
  for (const [name, value] of Object.entries(state)) if (value != null) url.searchParams.set(name, value);
  url.hash = id;
  return url.href;
}

/** What a shared address asks for: an edition everywhere, and the rest only in the experiment it names. */
export function sharedState(id, base) {
  const {hash, searchParams} = new URL(base);
  const wiki = searchParams.get("wiki");
  return hash === "#" + id ? {wiki, year: Number(searchParams.get("year")) || null, by: searchParams.get("by")} : {wiki, year: null, by: null};
}

/** Lets several experiments follow the edition chosen in one of them. */
export function sharedEdition(onPick) {
  const parts = new Set();
  return {
    join(part) { parts.add(part); return part; },
    pick(wiki, from) {
      for (const part of parts) if (part !== from) part.choose(wiki);
      onPick(wiki);
    },
  };
}
