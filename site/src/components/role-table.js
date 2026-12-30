import {html, svg} from "npm:htl@1.0.0";
import {fmtNum} from "./filters.js";
import {monthPlayer} from "./month-player.js";
import {roleName, roleText} from "./role-names.js";

const place = (month, months) => 100 * month / Math.max(1, months - 1);

function line({people, most}) {
  const points = people.map((count, i) => `${place(i, people.length).toFixed(2)},${(29 - 28 * count / most).toFixed(2)}`);
  const cursor = svg`<line y1="0" y2="30"></line>`;
  return Object.assign(svg`<svg viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><path d=${"M" + points.join("L")}></path>${cursor}</svg>`, {cursor});
}

/** Every role through the months of the period. All rows show the month under the pointer; a click opens a role. */
export function roleTable(roles, periods, {selected, open, invalidation}) {
  const signed = change => (change > 0 ? "+" : change < 0 ? "−" : "") + fmtNum(Math.abs(change));
  const rows = roles.map(({role, people, most, change, gained, lost}) => {
    const count = html`<td></td>`;
    const chart = line({people, most});
    const name = html`<button type="button" aria-pressed=${String(role === selected)} onclick=${() => open(role)}>${roleName(role)}</button>`;
    const show = month => {
      count.textContent = fmtNum(people[month]);
      for (const end of ["x1", "x2"]) chart.cursor.setAttribute(end, place(month, people.length));
    };
    return {show, element: html`<tr data-selected=${String(role === selected)}><td>${name}<small>${roleText(role)}</small></td>${count}
      <td>${fmtNum(most)}</td><td>${signed(change)}</td><td>${fmtNum(gained)}</td><td>${fmtNum(lost)}</td><td class="role-line">${chart}</td></tr>`};
  });
  const player = monthPlayer(periods, month => rows.forEach(({show}) => show(month)), invalidation);
  const table = html`<table class="role-table">
    <thead><tr><th>Role</th><th>People</th><th>At most</th><th>Change</th><th>Got it</th><th>Lost it</th><th>${periods[0].slice(0, 4)} to ${periods.at(-1).slice(0, 4)}</th></tr></thead>
    <tbody>${rows.map(({element}) => element)}</tbody>
  </table>`;
  table.addEventListener("pointermove", event => {
    const chart = event.target.closest(".role-line")?.firstElementChild.getBoundingClientRect();
    if (chart) player.move(Math.round(Math.min(1, Math.max(0, (event.clientX - chart.left) / chart.width)) * (periods.length - 1)));
  });
  return html`<div class="role-timeline">${player}${table}</div>`;
}
