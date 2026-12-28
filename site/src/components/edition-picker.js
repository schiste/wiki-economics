import {html} from "npm:htl@1.0.0";
import {homeEdition, rememberedEdition} from "./edition-home.js";
import {languageName} from "./edition-name.js";
import {readPersistedFilters, writePersistedFilters} from "./filter-storage.js";
import {PROJECTS, parseWiki, wikiId} from "./wiki-projects.js";

let created = 0;

/** Two steps to an edition: its project, then its language. One project needs only the second step. */
export function editionSelects(wikis, value, {placeholder = "", taken = () => []} = {}) {
  const byProject = new Map(PROJECTS.map(({id}) => [id, wikis.filter(wiki => parseWiki(wiki)?.project.id === id)
    .map(wiki => ({wiki, name: languageName(parseWiki(wiki).language)})).sort((a, b) => a.name.localeCompare(b.name))]));
  const projects = PROJECTS.filter(({id}) => byProject.get(id).length);
  const project = html`<select aria-label="Project">${projects.map(({id, name}) => html`<option value=${id}>${name}</option>`)}</select>`;
  const language = html`<select aria-label=${projects.length > 1 ? "Language" : projects[0]?.name ?? "Edition"}></select>`;
  const element = html`<span class="edition-picker">${projects.length > 1 ? project : ""}${language}</span>`;

  function fill(wiki) {
    const unavailable = taken();
    language.replaceChildren(...placeholder ? [html`<option value="">${placeholder}</option>`] : [],
      ...(byProject.get(project.value) ?? []).filter(item => !unavailable.includes(item.wiki))
        .map(item => html`<option value=${item.wiki}>${item.name}</option>`));
    language.value = wiki;
  }

  project.addEventListener("input", event => {
    event.stopPropagation();
    if (placeholder) return fill("");
    const same = wikiId(project.value, parseWiki(language.value).language);
    fill(homeEdition(byProject.get(project.value).map(({wiki}) => wiki), same));
    language.dispatchEvent(new Event("input", {bubbles: true}));
  });
  project.value = (parseWiki(value ?? "")?.project ?? projects[0])?.id;
  fill(placeholder ? "" : value);
  return Object.assign(element, {language, fill, several: projects.length > 1});
}

/** The edition control of a page. It keeps the choice for other pages and, with `sync`, in the address. */
export function createWikiPicker(wikis, defaultWiki, sync = true) {
  const preferred = rememberedEdition();
  const selects = editionSelects(wikis, homeEdition(wikis, wikis.includes(preferred) ? preferred : defaultWiki));
  const id = "edition-" + ++created;
  selects.language.id = id;
  const form = html`<form class="edition-form"><label for=${id}>${selects.several ? "Edition" : selects.language.getAttribute("aria-label")}</label>${selects}</form>`;
  form.addEventListener("submit", event => event.preventDefault());
  Object.defineProperty(form, "value", {get: () => selects.language.value});
  if (sync) {
    const update = () => {
      const current = form.value;
      writePersistedFilters({...readPersistedFilters(), wiki: current});
      const url = new URL(location.href);
      url.searchParams.set("wiki", current);
      history.replaceState(history.state, "", url);
    };
    form.addEventListener("input", update);
    update();
  }
  return form;
}
