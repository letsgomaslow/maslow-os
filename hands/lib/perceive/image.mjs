// Pixel buffers for the pixel route (WAVE1-FULL-PRODUCT.md §2.2, §2.3). Zero
// dependencies: PNG through node:zlib, PPM by hand. Everything here is pure and
// works on Img = {w, h, data: Uint8Array RGBA (w*h*4)}.
//
// Screenshots never touch the disk from here: callers hold the buffers in
// memory and drop them after the provider call.

import { inflateSync, deflateSync, crc32 } from 'node:zlib';

/** @typedef {{w:number, h:number, data:Uint8Array}} Img */
/** @typedef {{x:number, y:number, w:number, h:number}} Rect */

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Largest image this module accepts (pixels), against decompression bombs. */
export const MAX_PIXELS = 4096 * 4096;

function bad(msg) {
  const e = new Error(msg);
  e.code = 'BAD_IMAGE';
  return e;
}

/**
 * A blank RGBA image.
 * @param {number} w
 * @param {number} h
 * @param {[number,number,number,number]} [rgba]
 * @returns {Img}
 */
export function makeImg(w, h, rgba = [0, 0, 0, 255]) {
  if (!(Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w * h <= MAX_PIXELS)) throw bad('bad size');
  const data = new Uint8Array(w * h * 4);
  if (rgba.some((v) => v !== 0)) {
    for (let i = 0; i < data.length; i += 4) {
      data[i] = rgba[0];
      data[i + 1] = rgba[1];
      data[i + 2] = rgba[2];
      data[i + 3] = rgba[3];
    }
  }
  return { w, h, data };
}

// ---------------------------------------------------------------- sizes from headers

/**
 * Width and height from a PNG header, or null.
 * @param {Uint8Array} buf
 */
export function pngSize(buf) {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 24 || !b.subarray(0, 8).equals(PNG_SIG) || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

/**
 * Width and height from a JPEG's first SOF marker, or null.
 * @param {Uint8Array} buf
 */
export function jpegSize(buf) {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) {
      i += 1;
      continue;
    }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = b.readUInt16BE(i + 2);
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC)
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (i + 9 > b.length) return null;
      return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
    }
    if (m === 0xda || m === 0xd9) return null;
    i += 2 + len;
  }
  return null;
}

// ---------------------------------------------------------------- PNG

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Decode an 8-bit, non-interlaced PNG (RGB, RGBA, grey or grey+alpha) into RGBA.
 * CRCs are checked. Throws `{code:'BAD_IMAGE'}` on anything else.
 * @param {Uint8Array} buf
 * @returns {Img}
 */
export function decodePng(buf) {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 8 || !b.subarray(0, 8).equals(PNG_SIG)) throw bad('not a PNG');
  let off = 8;
  let ihdr = null;
  const idat = [];
  let ended = false;
  while (off + 12 <= b.length) {
    const len = b.readUInt32BE(off);
    const type = b.toString('latin1', off + 4, off + 8);
    if (off + 12 + len > b.length) throw bad('truncated chunk');
    const body = b.subarray(off + 8, off + 8 + len);
    if (crc32(b.subarray(off + 4, off + 8 + len)) !== b.readUInt32BE(off + 8 + len)) throw bad(`bad CRC in ${type}`);
    if (type === 'IHDR') {
      ihdr = {
        w: body.readUInt32BE(0), h: body.readUInt32BE(4), depth: body[8], color: body[9],
        comp: body[10], filter: body[11], interlace: body[12],
      };
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') {
      ended = true;
      break;
    }
    off += 12 + len;
  }
  if (!ihdr || !ended || !idat.length) throw bad('missing chunks');
  const { w, h, depth, color, comp, filter, interlace } = ihdr;
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[color];
  if (depth !== 8 || !channels || comp !== 0 || filter !== 0 || interlace !== 0) throw bad('unsupported PNG format');
  if (!(w > 0 && h > 0 && w * h <= MAX_PIXELS)) throw bad('bad size');
  const stride = w * channels;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * h + 1 });
  if (raw.length < (stride + 1) * h) throw bad('short image data');
  const px = new Uint8Array(stride * h);
  const bpp = channels;
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let x = 0; x < stride; x++) {
      const r = raw[src + x];
      const a = x >= bpp ? px[dst + x - bpp] : 0;
      const u = y > 0 ? px[up + x] : 0;
      let v;
      switch (ft) {
        case 0: v = r; break;
        case 1: v = r + a; break;
        case 2: v = r + u; break;
        case 3: v = r + ((a + u) >> 1); break;
        case 4: v = r + paeth(a, u, x >= bpp && y > 0 ? px[up + x - bpp] : 0); break;
        default: throw bad('bad filter type');
      }
      px[dst + x] = v & 0xff;
    }
  }
  if (channels === 4) return { w, h, data: px };
  const data = new Uint8Array(w * h * 4);
  for (let i = 0, j = 0; i < w * h; i++, j += channels) {
    const o = i * 4;
    if (channels === 3) {
      data[o] = px[j];
      data[o + 1] = px[j + 1];
      data[o + 2] = px[j + 2];
      data[o + 3] = 255;
    } else {
      data[o] = data[o + 1] = data[o + 2] = px[j];
      data[o + 3] = channels === 2 ? px[j + 1] : 255;
    }
  }
  return { w, h, data };
}

function chunk(type, body) {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

/**
 * Encode as PNG. Opaque images are written as RGB (smaller), others as RGBA.
 * Each row uses Sub or Up, whichever has the smaller absolute sum (cheap and
 * good on screenshots).
 * @param {Img} img
 * @param {{level?: number}} [opts]
 * @returns {Buffer}
 */
export function encodePng(img, { level = 6 } = {}) {
  const { w, h, data } = img;
  if (!(w > 0 && h > 0) || data.length !== w * h * 4) throw bad('bad image');
  let opaque = true;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      opaque = false;
      break;
    }
  }
  const ch = opaque ? 3 : 4;
  const stride = w * ch;
  // Packed rows (no filter byte), so filters can look at the row above.
  const px = opaque ? new Uint8Array(stride * h) : data;
  if (opaque) {
    for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
      px[j] = data[i];
      px[j + 1] = data[i + 1];
      px[j + 2] = data[i + 2];
    }
  }
  const raw = Buffer.alloc((stride + 1) * h);
  const sub = new Uint8Array(stride);
  const upr = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const row = y * stride;
    let sSub = 0;
    let sUp = 0;
    for (let x = 0; x < stride; x++) {
      const v = px[row + x];
      const s = (v - (x >= ch ? px[row + x - ch] : 0)) & 0xff;
      const u = (v - (y > 0 ? px[row + x - stride] : 0)) & 0xff;
      sub[x] = s;
      upr[x] = u;
      sSub += s < 128 ? s : 256 - s;
      sUp += u < 128 ? u : 256 - u;
    }
    const o = y * (stride + 1);
    if (sUp < sSub) {
      raw[o] = 2;
      raw.set(upr, o + 1);
    } else {
      raw[o] = 1;
      raw.set(sub, o + 1);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = opaque ? 2 : 6;
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------- PPM

/**
 * Parse a binary PPM (P6, maxval 255), as `grim -t ppm` writes it.
 * @param {Uint8Array} buf
 * @returns {Img}
 */
export function parsePpm(buf) {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  let i = 0;
  const token = () => {
    for (;;) {
      while (i < b.length && /\s/.test(String.fromCharCode(b[i]))) i++;
      if (b[i] === 0x23) {
        while (i < b.length && b[i] !== 0x0a) i++;
        continue;
      }
      break;
    }
    const s = i;
    while (i < b.length && !/\s/.test(String.fromCharCode(b[i])) && b[i] !== 0x23) i++;
    return b.toString('latin1', s, i);
  };
  if (token() !== 'P6') throw bad('not a P6 PPM');
  const w = Number(token());
  const h = Number(token());
  const max = Number(token());
  if (!(Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w * h <= MAX_PIXELS)) throw bad('bad size');
  if (max !== 255) throw bad('unsupported maxval');
  i += 1; // the single whitespace byte after maxval
  if (b.length - i < w * h * 3) throw bad('short PPM data');
  const data = new Uint8Array(w * h * 4);
  for (let p = 0, j = i; p < w * h; p++, j += 3) {
    const o = p * 4;
    data[o] = b[j];
    data[o + 1] = b[j + 1];
    data[o + 2] = b[j + 2];
    data[o + 3] = 255;
  }
  return { w, h, data };
}

// ---------------------------------------------------------------- geometry

/**
 * Resize. Shrinking averages the covered source area (box filter with
 * fractional edges); growing repeats pixels.
 * @param {Img} img
 * @param {number} w
 * @param {number} h
 * @returns {Img}
 */
export function scaleImg(img, w, h) {
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  if (w === img.w && h === img.h) return { w, h, data: img.data.slice() };
  const tmp = new Float32Array(w * img.h * 4);
  const hx = spans(img.w, w);
  for (let y = 0; y < img.h; y++) {
    const srow = y * img.w * 4;
    const drow = y * w * 4;
    for (let x = 0; x < w; x++) {
      const { idx, wt, sum } = hx[x];
      let r = 0, g = 0, bl = 0, a = 0;
      for (let k = 0; k < idx.length; k++) {
        const o = srow + idx[k] * 4;
        const f = wt[k];
        r += img.data[o] * f;
        g += img.data[o + 1] * f;
        bl += img.data[o + 2] * f;
        a += img.data[o + 3] * f;
      }
      const o = drow + x * 4;
      tmp[o] = r / sum;
      tmp[o + 1] = g / sum;
      tmp[o + 2] = bl / sum;
      tmp[o + 3] = a / sum;
    }
  }
  const out = new Uint8Array(w * h * 4);
  const vy = spans(img.h, h);
  const rowLen = w * 4;
  const acc = new Float32Array(rowLen);
  for (let y = 0; y < h; y++) {
    const { idx, wt, sum } = vy[y];
    acc.fill(0);
    for (let k = 0; k < idx.length; k++) {
      const f = wt[k];
      const base = idx[k] * rowLen;
      for (let i = 0; i < rowLen; i++) acc[i] += tmp[base + i] * f;
    }
    const o = y * rowLen;
    for (let i = 0; i < rowLen; i++) out[o + i] = Math.round(acc[i] / sum);
  }
  return { w, h, data: out };
}

/** For each destination cell, the source indices and weights it covers. */
function spans(src, dst) {
  const out = new Array(dst);
  const k = src / dst;
  for (let d = 0; d < dst; d++) {
    if (k <= 1) {
      out[d] = { idx: [Math.min(src - 1, Math.floor(d * k))], wt: [1], sum: 1 };
      continue;
    }
    const a = d * k;
    const b = Math.min(src, (d + 1) * k);
    const idx = [];
    const wt = [];
    for (let s = Math.floor(a); s < b; s++) {
      const f = Math.min(b, s + 1) - Math.max(a, s);
      if (f > 1e-6) {
        idx.push(s);
        wt.push(f);
      }
    }
    out[d] = { idx, wt, sum: wt.reduce((p, q) => p + q, 0) };
  }
  return out;
}

/** Integer rect clipped to the image, or null when nothing is left. */
export function clipRect(img, rect) {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(img.w, Math.ceil(rect.x + rect.w));
  const y1 = Math.min(img.h, Math.ceil(rect.y + rect.h));
  if (!(x1 > x0 && y1 > y0)) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Copy of the part of the image inside `rect` (clipped). Throws when empty.
 * @param {Img} img
 * @param {Rect} rect
 * @returns {Img}
 */
export function cropImg(img, rect) {
  const r = clipRect(img, rect);
  if (!r) throw bad('empty crop');
  const data = new Uint8Array(r.w * r.h * 4);
  for (let y = 0; y < r.h; y++) {
    const s = ((r.y + y) * img.w + r.x) * 4;
    data.set(img.data.subarray(s, s + r.w * 4), y * r.w * 4);
  }
  return { w: r.w, h: r.h, data };
}

/**
 * Paint `rect` (clipped) with a solid colour, in place.
 * @param {Img} img
 * @param {Rect} rect
 * @param {[number,number,number,number]} rgba
 */
export function fillRect(img, rect, rgba) {
  const r = clipRect(img, rect);
  if (!r) return;
  const [cr, cg, cb, ca = 255] = rgba;
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let x = r.x; x < r.x + r.w; x++) {
      const o = (y * img.w + x) * 4;
      img.data[o] = cr;
      img.data[o + 1] = cg;
      img.data[o + 2] = cb;
      img.data[o + 3] = ca;
    }
  }
}

/** Mix a colour into one pixel (alpha 0..1). */
function blend(img, x, y, rgb, alpha) {
  if (x < 0 || y < 0 || x >= img.w || y >= img.h) return;
  const o = (y * img.w + x) * 4;
  for (let c = 0; c < 3; c++) img.data[o + c] = Math.round(img.data[o + c] * (1 - alpha) + rgb[c] * alpha);
}

// ---------------------------------------------------------------- marks

// 5x7 digits, one string per row, '#' = ink.
const DIGITS = [
  ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
  ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  ['#####', '...#.', '..#..', '...#.', '....#', '#...#', '.###.'],
  ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  ['..##.', '.#...', '#....', '####.', '#...#', '#...#', '.###.'],
  ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  ['.###.', '#...#', '#...#', '.####', '....#', '...#.', '.##..'],
].map((rows) => rows.map((r) => [...r].map((c) => c === '#')));

/** Mark colours, cycled by number: dark enough for white digits, apart in hue. */
export const MARK_COLORS = Object.freeze([
  [214, 0, 110], [0, 98, 204], [196, 72, 0], [0, 128, 64], [120, 40, 200], [160, 0, 0],
]);

/**
 * The tag size for a number at a digit scale: 5x7 digits, 1 px apart, 2 px padding.
 * @param {number} n
 * @param {number} k digit scale (1 or 2)
 */
export function tagSize(n, k = 1) {
  const len = String(n).length;
  return { w: (len * 6 - 1) * k + 4, h: 7 * k + 4 };
}

function drawDigits(img, text, x0, y0, k, rgb) {
  let x = x0;
  for (const ch of text) {
    const g = DIGITS[ch.charCodeAt(0) - 48];
    if (g) {
      for (let r = 0; r < 7; r++) {
        for (let c = 0; c < 5; c++) {
          if (!g[r][c]) continue;
          for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) blend(img, x + c * k + dx, y0 + r * k + dy, rgb, 1);
        }
      }
    }
    x += 6 * k;
  }
}

/**
 * Draw Set-of-Mark boxes in place: a 1 px outline and a number tag at the
 * top-left corner (inside the box when it would leave the image). Digits are
 * doubled on images whose long edge is 1000 px or more, unless `scale` is given.
 * @param {Img} img
 * @param {{n:number, x:number, y:number, w:number, h:number}[]} marks image px
 * @param {{scale?: 1|2}} [opts]
 */
export function drawMarks(img, marks, { scale } = {}) {
  const k = scale ?? (Math.max(img.w, img.h) >= 1000 ? 2 : 1);
  for (const m of marks ?? []) {
    if (!Number.isInteger(m?.n) || m.n < 0) continue;
    const rgb = MARK_COLORS[m.n % MARK_COLORS.length];
    const x0 = Math.round(m.x);
    const y0 = Math.round(m.y);
    const x1 = Math.round(m.x + m.w) - 1;
    const y1 = Math.round(m.y + m.h) - 1;
    if (x1 < x0 || y1 < y0) continue;
    for (let x = x0; x <= x1; x++) {
      blend(img, x, y0, rgb, 1);
      blend(img, x, y1, rgb, 1);
    }
    for (let y = y0; y <= y1; y++) {
      blend(img, x0, y, rgb, 1);
      blend(img, x1, y, rgb, 1);
    }
    const t = tagSize(m.n, k);
    let tx = Math.max(0, Math.min(x0, img.w - t.w));
    let ty = y0 - t.h;
    if (ty < 0) ty = Math.max(0, Math.min(y0, img.h - t.h));
    fillRect(img, { x: tx, y: ty, w: t.w, h: t.h }, [...rgb, 255]);
    drawDigits(img, String(m.n), tx + 2, ty + 2, k, [255, 255, 255]);
  }
}

/**
 * A light grid every `step` px with darker ticks on the edges, in place (no
 * numbers). For pages with no marks, so the brain can still judge positions.
 * @param {Img} img
 * @param {number} [step]
 */
export function drawGrid(img, step = 100) {
  step = Math.max(10, Math.round(step));
  const grey = [128, 128, 128];
  const ink = [40, 40, 40];
  const tick = 6;
  for (let x = step; x < img.w; x += step) {
    for (let y = 0; y < img.h; y++) blend(img, x, y, grey, y < tick || y >= img.h - tick ? 0.9 : 0.25);
    for (let y = 0; y < tick; y++) {
      blend(img, x, y, ink, 1);
      blend(img, x, img.h - 1 - y, ink, 1);
    }
  }
  for (let y = step; y < img.h; y += step) {
    for (let x = 0; x < img.w; x++) blend(img, x, y, grey, 0.25);
    for (let x = 0; x < tick; x++) {
      blend(img, x, y, ink, 1);
      blend(img, img.w - 1 - x, y, ink, 1);
    }
  }
}
