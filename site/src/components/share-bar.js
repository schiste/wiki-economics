import {html} from "npm:htl@1.0.0";
import {canvasBlob, saveFile} from "./save-image.js";
import {experimentLink} from "./share-link.js";

/** Copy a text, or offer it for copying by hand where the browser refuses. */
export async function copyText(text, status, done) {
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = done;
  } catch {
    const field = html`<input readonly aria-label="Copy this text" value=${text}>`;
    status.replaceChildren(field);
    field.select();
  }
}

/** A button that makes a picture and hands it to `use`, and says so when that fails. */
export function pictureButton(label, status, draw, use) {
  const button = html`<button type="button" class="exp-button">${label}</button>`;
  button.addEventListener("click", async () => {
    button.disabled = true;
    status.textContent = "Drawing the picture…";
    try {
      const {canvas, name} = await draw();
      status.textContent = await use(await canvasBlob(canvas), name + ".png");
    } catch (error) {
      status.textContent = error.name === "AbortError" ? "" : "The picture could not be made. Try again.";
      if (error.name !== "AbortError") console.error("Could not make the picture", error);
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

export const savePicture = (blob, name) => { saveFile(blob, name); return "Picture saved"; };

/** Ways to pass on one experiment exactly as it is shown. */
export function shareBar({id, state = () => ({}), draw}) {
  const status = html`<span class="share-status" role="status"></span>`;
  const link = () => experimentLink(id, state(), location.href);
  const copy = html`<button type="button" class="exp-button">Copy link</button>`;
  copy.addEventListener("click", () => copyText(link(), status, "Link copied"));
  const bar = html`<div class="share-bar">${copy}</div>`;
  if (draw) {
    const picture = () => draw(link());
    // Phones hand the picture straight to another app.
    const probe = {files: [new File([], "a.png", {type: "image/png"})]};
    if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.(probe)) {
      bar.append(pictureButton("Share picture", status, picture, async (blob, name) => {
        await navigator.share({files: [new File([blob], name, {type: "image/png"})], text: link()});
        return "";
      }));
    }
    bar.append(pictureButton("Save picture", status, picture, savePicture));
  }
  bar.append(status);
  return bar;
}
