import {html} from "npm:htl@1.0.0";
import {PROJECTS} from "./wiki-projects.js";

/** Links between the projects that have published editions; nothing while there is only one. */
export function projectTabs(published, current, address) {
  const projects = PROJECTS.filter(({id}) => published.includes(id));
  if (projects.length < 2) return "";
  return html`<nav class="project-tabs" aria-label="Projects">${projects.map(project =>
    html`<a href=${address(project)} aria-current=${project.id === current.id ? "page" : null}>${project.name}</a>`)}</nav>`;
}
