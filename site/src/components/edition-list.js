import {FileAttachment} from "observablehq:stdlib";

let editions;

/** The editions published here, and those that Wikimedia has but this site does not publish. */
export function loadEditions() {
  editions ??= FileAttachment("../editions.json").json().catch(error => {
    editions = undefined;
    throw error;
  });
  return editions;
}
