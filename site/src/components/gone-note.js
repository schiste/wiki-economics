import {html} from "npm:htl@1.0.0";

const count = new Intl.NumberFormat("en", {notation: "compact", maximumSignificantDigits: 3});

/** What the tree leaves out: edits to pages that were deleted since. */
export function goneNote(gone, kept, {edits}) {
  const lost = gone.flat().reduce((sum, n) => sum + n, 0);
  if (!lost) return null;
  const share = 100 * lost / (lost + kept);
  const percent = share < 1 ? "under 1%" : share > 99 && kept ? "over 99%" : Math.round(share) + "%";
  return html`<p class="rings-gone">Not in the tree: <strong>${count.format(lost)}</strong> more ${edits} (${percent} of all) went to pages that no longer exist.</p>`;
}
