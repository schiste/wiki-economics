import {treePaths} from "./tree-paths.js";

const WIDTH = 1200;
const EDGE = 80;
const HEAD = 270;
const FOOT = 110;

/** A canvas in the colors and typefaces of the page, with a title above and the address below. */
function sheet(root, {width, height, title, note, keys, link}) {
  const style = getComputedStyle(root);
  const color = name => style.getPropertyValue(name).trim();
  const canvas = document.createElement("canvas");
  Object.assign(canvas, {width, height});
  const context = canvas.getContext("2d");
  // Words grow with the sheet, so that they can be read when all of it is on a screen.
  const scale = width / WIDTH;
  context.scale(scale, scale);
  const write = (text, y, size, {ink = "--wk-text-secondary", face = "--wk-sans", weight = 400} = {}) => {
    context.fillStyle = color(ink);
    context.font = `${weight} ${size}px ${color(face)}`;
    context.fillText(text, EDGE, y, WIDTH - 2 * EDGE);
  };
  context.fillStyle = color("--theme-background");
  context.fillRect(0, 0, WIDTH, height / scale);
  write(title, 130, 64, {ink: "--wk-text-primary", face: "--wk-serif", weight: 600});
  write(note, 185, 32);
  write(link.replace(/^https?:\/\//, ""), height / scale - 50, 26);
  let x = EDGE;
  context.font = `400 28px ${color("--wk-sans")}`;
  for (const [label, paint] of keys) {
    context.fillStyle = color(paint);
    context.fillRect(x, 215, 24, 24);
    context.fillStyle = color("--wk-text-secondary");
    context.fillText(label, x + 36, 237);
    x += 84 + context.measureText(label).width;
  }
  context.resetTransform();
  return {canvas, context, color};
}

/** One experiment as a picture to post or print. */
export async function experimentPicture(root, {drawing, ...words}) {
  const size = WIDTH - 2 * EDGE;
  const image = await drawing(size);
  const {canvas, context} = sheet(root, {...words, width: WIDTH, height: HEAD + size + FOOT});
  context.drawImage(image, EDGE, HEAD, size, size);
  return canvas;
}

/** Rows and columns that give the trees a poster a little taller than wide. */
export function posterGrid(count, width) {
  const columns = Math.max(1, Math.ceil(Math.sqrt(count)));
  const cell = width / columns;
  const row = cell * 1.25;
  return {cell, height: Math.ceil(count / columns) * row,
    places: Array.from({length: count}, (_, i) => [(i % columns + 0.5) * cell, Math.floor(i / columns) * row + cell / 2])};
}

/** Every tree of the forest on one poster. */
export function forestPicture(root, trees, words) {
  const scale = 2.5;
  const {cell, height, places} = posterGrid(trees.length, scale * (WIDTH - 2 * EDGE));
  const {canvas, context, color} = sheet(root, {...words, width: scale * WIDTH, height: Math.ceil(height + scale * (HEAD + FOOT))});
  context.textAlign = "center";
  context.font = `400 ${Math.min(40, cell * 0.12)}px ${color("--wk-sans")}`;
  trees.forEach(({name, themes}, i) => {
    const [x, y] = places[i];
    const {people, bots, outline, mostly} = treePaths(themes, cell * 0.42);
    context.setTransform(1, 0, 0, 1, scale * EDGE + x, scale * HEAD + y);
    context.strokeStyle = color(`--exp-${mostly}`);
    context.lineWidth = cell * 0.012;
    context.stroke(new Path2D(outline));
    for (const [path, paint] of [[people, "--exp-people"], [bots, "--exp-bots"]]) {
      context.fillStyle = color(paint);
      context.fill(new Path2D(path), "evenodd");
    }
    context.fillStyle = color("--wk-text-primary");
    context.fillText(name, 0, cell * 0.6, cell * 0.94);
  });
  return canvas;
}
