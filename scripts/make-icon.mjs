/*
  Draws `build/icon.png`, the one source image electron-builder turns into the macOS .icns, the
  Windows .ico and the Linux hicolor set.

  Why a script and not a designer's file: the alternative was shipping with Electron's own icon,
  which tells a stranger looking at their Dock that this is a half-built Electron app rather than
  a tool. A `>` prompt and a cursor is what the thing is — you type a kubectl command — and it is
  drawable from arithmetic, so the repository carries the drawing rather than an opaque blob
  nobody can change. Rerun with `node scripts/make-icon.mjs`; the PNG is committed so a build
  needs nothing but the checkout.

  No dependencies: an RGBA raster, 3x3 supersampled for the edges, deflated into a PNG by hand.
  The colours are the splash screen's, so the icon and the first frame of the window agree.
*/

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SIZE = 1024;
const SS = 3; // supersampling factor per axis

const BG = [0x1b, 0x1c, 0x21]; // the splash's background
const EDGE = [0x2e, 0x30, 0x37]; // a hairline so the tile reads on a dark wallpaper
const INK = [0xff, 0x6c, 0x37]; // the splash's accent

/** Distance from p to the segment ab. */
function distToSegment(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / (abx * abx + aby * aby)));
  return Math.hypot(px - (ax + t * abx), py - (ay + t * aby));
}

/** Signed distance to a rounded rectangle: negative inside. */
function sdRoundRect(px, py, x0, y0, x1, y1, r) {
  const cx = Math.max(x0 + r, Math.min(x1 - r, px));
  const cy = Math.max(y0 + r, Math.min(y1 - r, py));
  const d = Math.hypot(px - cx, py - cy) - r;
  // Inside the inner rectangle the formula above is 0; make it properly negative.
  if (px > x0 + r && px < x1 - r && py > y0 + r && py < y1 - r) {
    return -Math.min(px - x0, x1 - px, py - y0, y1 - py);
  }
  if (px > x0 && px < x1 && py > y0 + r && py < y1 - r) return -Math.min(px - x0, x1 - px);
  if (py > y0 && py < y1 && px > x0 + r && px < x1 - r) return -Math.min(py - y0, y1 - py);
  return d;
}

// The tile. Inset a little so the mark is not flush with the canvas on Linux and Windows, where
// the OS adds no padding of its own.
const PAD = 48;
const RADIUS = 206;

// `>` and the cursor under it, as thick round-capped strokes.
const STROKE = 74;
const CHEVRON = [
  [352, 316, 568, 512],
  [568, 512, 352, 708],
];
const CURSOR = [616, 708, 790, 708];

function sample(x, y) {
  // Outside the tile: transparent.
  const tile = sdRoundRect(x, y, PAD, PAD, SIZE - PAD, SIZE - PAD, RADIUS);
  if (tile > 0) return null;

  const mark = Math.min(
    ...CHEVRON.map((s) => distToSegment(x, y, ...s)),
    distToSegment(x, y, ...CURSOR),
  ) - STROKE / 2;
  if (mark <= 0) return INK;
  // A hairline edge, just inside the tile boundary.
  if (tile > -3) return EDGE;
  return BG;
}

const raster = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const c = sample(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS);
        if (c === null) continue;
        r += c[0];
        g += c[1];
        b += c[2];
        a += 255;
      }
    }
    const n = SS * SS;
    const i = (y * SIZE + x) * 4;
    // Straight (non-premultiplied) alpha: average the colour over the covered samples only.
    const covered = a / 255;
    raster[i] = covered === 0 ? 0 : Math.round(r / covered);
    raster[i + 1] = covered === 0 ? 0 : Math.round(g / covered);
    raster[i + 2] = covered === 0 ? 0 : Math.round(b / covered);
    raster[i + 3] = Math.round(a / n);
  }
}

/* ------------------------------------------------------------------------------- PNG out */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
// 10..12: deflate, adaptive filtering, no interlace — all zero.

// One filter byte (0 = none) per scanline, which is what the encoder is allowed to choose.
const rows = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  rows[y * (SIZE * 4 + 1)] = 0;
  raster.copy(rows, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(rows, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

const out = fileURLToPath(new URL('../build/icon.png', import.meta.url));
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, png);
console.log(`wrote ${out}  ${SIZE}x${SIZE}  ${(png.length / 1024).toFixed(0)} KiB`);
