import {html, svg} from "npm:htl@1.0.0";
import {fmtNum} from "./filters.js";
import {roleName, roleText} from "./role-names.js";

function line(held) {
  const most = Math.max(...held, 1);
  const points = held.map((people, i) => `${(100 * i / Math.max(1, held.length - 1)).toFixed(2)},${(29 - 28 * people / most).toFixed(2)}`);
  return svg`<svg viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><path d=${"M" + points.join("L")}></path></svg>`;
}

/** Every role of an edition, with its numbers now and its line since 2001. */
export function roleTable(roles, activeEditors) {
  return html`<table class="role-table">
    <thead><tr><th>Role</th><th>People now</th><th>At most</th><th>Per 100 active editors</th><th>Since 2001</th></tr></thead>
    <tbody>${roles.map(({role, held, people, most}) => html`<tr>
      <td>${roleName(role)}<small>${roleText(role)}</small></td>
      <td>${fmtNum(people)}</td><td>${fmtNum(most)}</td>
      <td>${activeEditors ? (100 * people / activeEditors).toFixed(1) : "—"}</td>
      <td>${line(held)}</td></tr>`)}</tbody>
  </table>`;
}
