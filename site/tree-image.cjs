"use strict";

const {crc32, deflateSync} = require("node:zlib");
const {growthRings, ringOutline} = require("./src/components/ring-geometry.js");

// The size that link previews ask for. Drawing at twice the size smooths the edges.
const [WIDTH, HEIGHT, FINE] = [1200, 630, 2];
const RADIUS = 285;
const STEPS = 12;
/** Background, then people and bots, each in the two strengths that tell years apart. */
const COLORS = [[255, 255, 255], [185, 130, 43], [205, 165, 102], [54, 116, 168], [110, 155, 192]];

/** Points along the same smooth outline that the page draws. */
function outlinePoints(radii) {
  const numbers = ringOutline(radii, RADIUS * FINE).match(/-?\d+\.\d/g).map(Number);
  const points = [];
  for (let i = 0; i + 7 < numbers.length; i += 6) {
    const [x0, y0, x1, y1, x2, y2, x3, y3] = numbers.slice(i, i + 8);
    for (let step = 0; step < STEPS; step++) {
      const t = step / STEPS;
      const [a, b, c, d] = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3];
      points.push([WIDTH * FINE / 2 + a * x0 + b * x1 + c * x2 + d * x3, HEIGHT * FINE / 2 + a * y0 + b * y1 + c * y2 + d * y3]);
    }
  }
  return points;
}

function fill(pixels, points, color) {
  const width = WIDTH * FINE;
  const crossings = Array.from({length: HEIGHT * FINE}, () => []);
  for (let i = 0; i < points.length; i++) {
    const [start, end] = [points[i], points[(i + 1) % points.length]];
    const [[x1, y1], [x2, y2]] = start[1] < end[1] ? [start, end] : [end, start];
    // Pixel rows are crossed in their middle.
    for (let y = Math.ceil(y1 - 0.5); y < y2 - 0.5; y++) crossings[y].push(x1 + (y + 0.5 - y1) * (x2 - x1) / (y2 - y1));
  }
  crossings.forEach((row, y) => {
    row.sort((a, b) => a - b);
    for (let i = 0; i + 1 < row.length; i += 2) {
      // A tree of a single theme has no width. It still shows as a line.
      const from = Math.floor(row[i]);
      pixels.fill(color, y * width + from, y * width + Math.max(from + 3, Math.round(row[i + 1])));
    }
  });
}

function encodePng(rows) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** The growth rings of one edition as a PNG. */
function treeImage(themes) {
  const pixels = new Uint8Array(WIDTH * HEIGHT * FINE * FINE);
  // From the bark inwards, each year covers the middle of the one around it.
  growthRings(themes).reverse().forEach(({middle, outer}, i) => {
    fill(pixels, outlinePoints(outer), 3 + i % 2);
    fill(pixels, outlinePoints(middle), 1 + i % 2);
  });
  const rows = Buffer.alloc(HEIGHT * (1 + WIDTH * 3), 255);
  for (let y = 0; y < HEIGHT; y++) {
    const line = y * (1 + WIDTH * 3);
    rows[line] = 0;
    for (let x = 0; x < WIDTH; x++) {
      const at = (y * WIDTH * FINE + x) * FINE;
      const [a, b, c, d] = [pixels[at], pixels[at + 1], pixels[at + WIDTH * FINE], pixels[at + WIDTH * FINE + 1]];
      if (!(a | b | c | d)) continue;
      for (let channel = 0; channel < 3; channel++) {
        rows[line + 1 + x * 3 + channel] = (COLORS[a][channel] + COLORS[b][channel] + COLORS[c][channel] + COLORS[d][channel]) / 4;
      }
    }
  }
  return encodePng(rows);
}

module.exports = {treeImage};
