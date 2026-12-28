export function saveFile(blob, name) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
  } finally {
    URL.revokeObjectURL(url);
    link.remove();
  }
}

/**
 * Inline computed styles from source SVG onto a clone so it renders
 * correctly when serialized (CSS variables won't resolve otherwise).
 */
function inlineStyles(source, clone) {
  const props = ["fill", "stroke", "color", "opacity", "font-family", "font-size",
    "font-weight", "stroke-width", "stroke-dasharray", "stroke-opacity",
    "fill-opacity", "text-anchor", "dominant-baseline"];
  const from = source.querySelectorAll("*");
  const to = clone.querySelectorAll("*");
  for (let i = 0; i < from.length && i < to.length; i++) {
    const style = getComputedStyle(from[i]);
    for (const prop of props) {
      const value = style.getPropertyValue(prop);
      if (value) to[i].style.setProperty(prop, value);
    }
  }
}

/** The SVG as it looks on the page, ready to draw on a canvas at the given size. */
export async function svgImage(svg, width, height) {
  // A transition caught halfway would leave parts faded or out of place.
  await Promise.allSettled(svg.getAnimations({subtree: true}).map(({finished}) => finished));
  const clone = svg.cloneNode(true);
  clone.setAttribute("width", width);
  clone.setAttribute("height", height);
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  inlineStyles(svg, clone);
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], {type: "image/svg+xml;charset=utf-8"}));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function canvasBlob(canvas) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG encoding failed")), "image/png"));
}
