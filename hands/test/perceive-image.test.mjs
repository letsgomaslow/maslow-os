// Lane B: pixel buffers (lib/perceive/image.mjs). Fixtures were made with
// ImageMagick (an independent encoder): the RGB PNG uses all five PNG row
// filters, and each PNG has a raw twin (PPM / raw RGBA / raw grey) of the same
// pixels to compare against.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync, crc32 } from 'node:zlib';

import { loadavg, availableParallelism } from 'node:os';
import {
  decodePng, encodePng, parsePpm, scaleImg, cropImg, fillRect, drawMarks, drawGrid, makeImg,
  pngSize, jpegSize, tagSize, MARK_COLORS, clipRect,
} from '../lib/perceive/image.mjs';

const RGB_PNG = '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';
const RGB_PPM = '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';
const RGBA_PNG = 'iVBORw0KGgoAAAANSUhEUgAAABMAAAALCAYAAACd1bY6AAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRAD/AP8A/6C9p5MAAAAHdElNRQfqDBUXOTYBa3U+AAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTEyLTIxVDIzOjU3OjU0KzAwOjAwZmo1vAAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0xMi0yMVQyMzo1Nzo1NCswMDowMBc3jQAAAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMTItMjFUMjM6NTc6NTQrMDA6MDBAIqzfAAABa0lEQVQozz2RMYptVQAEq/vcSGZUEMRIfmTmHl2iCxBDNRM1fafLYL6mBQ1FdQw/IQileTFO8EIfutfkxCTxhYRQjJQwRyN6EJ+ff+Q9wUBUTNtorv5Hb+QINL035tkcZdBjEq6vnOeXH/I2laTgAsew07i7NHBJz9wlybNkhUh0L+NTmeb59RNfCVBv5ay7x/ZmHlJuJGMQHAniZkhDnOYEMM9v3+dNudYDGGg272KjOWQQxhBzks22GepIDsbA88e3+2JPMxIuqzuA1gQUc8xekQqEOEaFcVJZsEue37/jvcggmQESuIM+p/O1+BF5voL5/PsywqlwD/O6569veLuzlGTchnMLSLLNkgoTIx+64RS9i6lUJvT580u+5nRDvbYNaigqnuAubcgVTsgt96y90SO9ZRnJ+9/8Q4DLOByJ1WwsCdUtnDZssVluuJHToSHw0TJYswkJ5bMwKk0ggKAQiPgxLeL/KAP7L8ZZL/J8xL6KAAAAAElFTkSuQmCC';
const RGBA_RGBA = '/wEAgP8AAID+AACC/gIBfv4AAYH/AAB+/wACgv8CAH79AQCB/gABgv8BAH7/AAB//wEAgf8AAYD/AgGB/wAAf/8CAX7/AQCB/wAAgM8uAI3QLwCM0S8AjdAuAI3PLwKP0TAAjtItAY3SLAGN0i0AjM8uAIzSLQCM0i8Bjs8sAo3QMACLzy4Ajc8sAI3RLwCO0jAAi9EsAY6rVAGZqVMAmKlUAZqpVACYqlQCm6lVAJmsVwKYqlQAmaxVAJmpVQGbrFMAmalTApqqVwCbq1UCm6tWAZusVQCZqFQBmKxWAJiqVQCZiXQBqIh0AKiIdgClinUAqIh3AKWLdgKniHcApot3AaiLdAKni3UAp4l1AKiJdACoinUAp4p0AKWJdQCmi3YAp4p0AKaLdwGmi3cAp2+SArRukQGxbZMAtG2TALNukwC1b5EAtGyPAbNukACyb5MBs22TALRtkQCybZAAsW6TAbJskQC0bpMBsm6SALFskgGyb5IAs26TALNXqAC+VawCv1OsAsBTqQK+VagAwVWoAMBUqgDBVaoAwFSqAMFXqQG/U6oAv1WpAL9VqgHAVKgAvlSqAL5UqADBVaoAwVOrAMBVqQHBPsAAy0DAAcs+wAHMP74AzT++AM5AvgDLPr4AzULBAstBvQDMQMAAzUHBAMtAvQHLP74Ayz/AAM1AvgHLQL8BzkK+Ac4/wQHMPr4Ayi/TANcs0QDZLNMA2i3RANcv0gDaLNQA2izTANst0QDZLNMA2i7SANos0QDZLdAB2C7RANgt0gDbL9IA2izQAdkt0gDZL9EA1y7RANke4QDnHuQC5RzkAeQb4QDmHeMB5hziAOcc5ADmG+MA5R7kAOQc4QDmHuIA5xvhAece4gDoG+QA5R7iAucb4wHmHuIA6BvkAOYc4gDnDfIA8w3zAPMN8ADxDfMA9AzzAfMO8gD0DPAA8g3xAfIP8ADwDfEA8w/zAfMN8QLyD/IA8wzzAPAN8gDzD/AA8g7xAPMO8QDzDvIA9AD/Av8B/QD+Af0B/wH/Af4B/QD+Af8A/QD+AP8B/wD/Av8A/wH/AP4A/wD/AP8B/gD+Af4A/gH/Av4A/wH+Af8B/wD/AP8B/QD/AP8=';
const GREY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAA0AAAAJCAAAAADMEfm2AAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAACYktHRAD/h4/MvwAAAAd0SU1FB+oMFRc5NgFrdT4AAAAldEVYdGRhdGU6Y3JlYXRlADIwMjYtMTItMjFUMjM6NTc6NTQrMDA6MDBmajW8AAAAJXRFWHRkYXRlOm1vZGlmeQAyMDI2LTEyLTIxVDIzOjU3OjU0KzAwOjAwFzeNAAAAACh0RVh0ZGF0ZTp0aW1lc3RhbXAAMjAyNi0xMi0yMVQyMzo1Nzo1NCswMDowMEAirN8AAAAaSURBVAjXY2BABowKyDwW4nnyxKpk/I/MAwBQAAH5HnflaAAAAABJRU5ErkJggg==';
const GREY_RAW = 'AAAAAAAAAAAAAAAAACAgICAgICAgICAgICBAQEBAQEBAQEBAQEBAYGBgYGBgYGBgYGBgYICAgICAgICAgICAgICfn5+fn5+fn5+fn5+fv7+/v7+/v7+/v7+/v9/f39/f39/f39/f39//////////////////';
const SMALL_JPG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAoAEADASIAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAAAAcGBf/EAC4QAAECBAIJAgcAAAAAAAAAAAABAgMEBQYR0hITFhchVFWTozZRBzFBdIOys//EABgBAQEBAQEAAAAAAAAAAAAAAAAEBQMG/8QAKBEAAQMBBgUFAAAAAAAAAAAAAgABAwQRFBUhUVIFgaHR8BIxQXHB/9oADAMBAAIRAxEAPwCzAE6uq6q1TbjmpSUndXAh6Gi3VMXDFiKvFUx+alFPTnUG4B95rjNMMI+olRQSPbi4+o+CHlG3Fx9R8EPKXYRPq3XspcQi0fzmq4CR7cXH1HwQ8o24uPqPgh5RhE+rdeyYhFo/nNVwGcsiqztXo0aYn42uitmHMR2i1uCaLVw4InupozNljeI3B/dlbGbGLE3yhI749Xz34/5tK4YW47IqdXrszPy8eVbCi6OikR7kdwaiccGr7F3DZQimdzexrP1lLWxkcbMLW591Pga7dtWeZke4/KN21Z5mR7j8pvX2n3ssm6zbVkQa7dtWeZke4/KN21Z5mR7j8ovtPvZLrNtXf+G3p6Y+7d+jDXHCtGiTNApUWVmokJ73x1iIsJVVMFa1Pqiex3TzFWQnORC+Vq3KcXGIWdAATLugACIAAiAAIv/Z';

const b64 = (s) => Buffer.from(s, 'base64');
const px = (img, x, y) => Array.from(img.data.subarray((y * img.w + x) * 4, (y * img.w + x) * 4 + 4));

/** A deterministic, screenshot-like synthetic image: flat areas, text-ish stripes, a gradient. */
function synthetic(w, h) {
  const img = makeImg(w, h, [250, 250, 250, 255]);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (y < 60) {
        img.data[o] = 30; img.data[o + 1] = 60; img.data[o + 2] = 120;
      } else if ((x >> 3) % 7 === 0 && (y >> 4) % 3 === 0) {
        img.data[o] = img.data[o + 1] = img.data[o + 2] = (x * 7 + y * 13) & 0xff;
      } else if (x > w * 0.6) {
        img.data[o] = (x * 255 / w) | 0; img.data[o + 1] = (y * 255 / h) | 0; img.data[o + 2] = 128;
      }
    }
  }
  return img;
}

test('decodePng: RGB fixture with all five filter types equals its PPM twin', () => {
  const png = b64(RGB_PNG);
  // the fixture really exercises every filter
  let off = 8; const idat = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    if (png.toString('latin1', off + 4, off + 8) === 'IDAT') idat.push(png.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const filters = new Set();
  for (let y = 0; y < 23; y++) filters.add(raw[y * (37 * 3 + 1)]);
  assert.deepEqual([...filters].sort(), [0, 1, 2, 3, 4]);

  const a = decodePng(png);
  const b = parsePpm(b64(RGB_PPM));
  assert.equal(a.w, 37);
  assert.equal(a.h, 23);
  assert.deepEqual([b.w, b.h], [37, 23]);
  assert.deepEqual(a.data, b.data);
  assert.deepEqual(pngSize(png), { w: 37, h: 23 });
});

test('decodePng: RGBA and grey fixtures match their raw twins', () => {
  const a = decodePng(b64(RGBA_PNG));
  assert.deepEqual([a.w, a.h], [19, 11]);
  assert.deepEqual(a.data, new Uint8Array(b64(RGBA_RGBA)));
  const g = decodePng(b64(GREY_PNG));
  const raw = b64(GREY_RAW);
  assert.deepEqual([g.w, g.h], [13, 9]);
  for (let i = 0; i < 13 * 9; i++) assert.deepEqual(Array.from(g.data.subarray(i * 4, i * 4 + 4)), [raw[i], raw[i], raw[i], 255]);
});

test('decodePng refuses broken, interlaced, 16-bit and non-PNG input', () => {
  const png = Buffer.from(b64(RGB_PNG));
  assert.throws(() => decodePng(Buffer.from('nope')), (e) => e.code === 'BAD_IMAGE');
  const badCrc = Buffer.from(png);
  badCrc[40] ^= 0xff;
  assert.throws(() => decodePng(badCrc), (e) => e.code === 'BAD_IMAGE');
  assert.throws(() => decodePng(png.subarray(0, png.length - 20)), (e) => e.code === 'BAD_IMAGE');
  // Re-encode an IHDR with interlace=1 / depth=16 (with valid CRC) and expect refusal.
  for (const [idx, val] of [[24 + 4, 1], [16 + 8, 16]]) {
    const p = Buffer.from(png);
    p[idx] = val;
    p.writeUInt32BE(crc32(p.subarray(12, 29)), 29);
    assert.throws(() => decodePng(p), (e) => e.code === 'BAD_IMAGE', `byte ${idx}`);
  }
});

test('encodePng round trip: opaque as RGB, transparent as RGBA', () => {
  const img = synthetic(97, 61);
  const png = encodePng(img);
  assert.equal(png[25], 2, 'colour type RGB');
  assert.deepEqual(decodePng(png), img);
  const t = makeImg(5, 4, [10, 20, 30, 128]);
  const p2 = encodePng(t, { level: 1 });
  assert.equal(p2[25], 6, 'colour type RGBA');
  assert.deepEqual(decodePng(p2), t);
  // and the fixture survives decode -> encode -> decode
  const f = decodePng(b64(RGBA_PNG));
  assert.deepEqual(decodePng(encodePng(f)), f);
});

test('parsePpm handles comments and refuses other kinds', () => {
  const body = Buffer.from([1, 2, 3, 4, 5, 6]);
  const img = parsePpm(Buffer.concat([Buffer.from('P6\n# grim\n2 1\n255\n'), body]));
  assert.deepEqual(Array.from(img.data), [1, 2, 3, 255, 4, 5, 6, 255]);
  assert.throws(() => parsePpm(Buffer.from('P3\n1 1\n255\n0 0 0')), (e) => e.code === 'BAD_IMAGE');
  assert.throws(() => parsePpm(Buffer.from('P6\n1 1\n65535\n')), (e) => e.code === 'BAD_IMAGE');
  assert.throws(() => parsePpm(Buffer.from('P6\n2 2\n255\n\x00')), (e) => e.code === 'BAD_IMAGE');
});

test('jpegSize reads the SOF marker; pngSize refuses JPEG', () => {
  const j = b64(SMALL_JPG);
  assert.deepEqual(jpegSize(j), { w: 64, h: 40 });
  assert.equal(pngSize(j), null);
  assert.equal(jpegSize(b64(RGB_PNG)), null);
  assert.equal(jpegSize(Buffer.from([0xff, 0xd8])), null);
});

test('scaleImg: area average when shrinking, exact on flat colour, repeat when growing', () => {
  const img = makeImg(4, 2);
  // left half white, right half black
  for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) img.data.set([255, 255, 255, 255], (y * 4 + x) * 4);
  const s = scaleImg(img, 2, 1);
  assert.deepEqual(px(s, 0, 0), [255, 255, 255, 255]);
  assert.deepEqual(px(s, 1, 0), [0, 0, 0, 255]);
  const half = scaleImg(img, 1, 1);
  assert.deepEqual(px(half, 0, 0), [128, 128, 128, 255]);
  // fractional: 3 -> 2 columns
  const t = makeImg(3, 1);
  t.data.set([0, 0, 0, 255, 90, 90, 90, 255, 180, 180, 180, 255]);
  const u = scaleImg(t, 2, 1);
  assert.deepEqual(px(u, 0, 0), [30, 30, 30, 255]); // (0*1 + 90*0.5) / 1.5
  assert.deepEqual(px(u, 1, 0), [150, 150, 150, 255]); // (90*0.5 + 180*1) / 1.5
  const flat = scaleImg(makeImg(1920, 1080, [12, 34, 56, 255]), 1280, 720);
  assert.deepEqual([flat.w, flat.h], [1280, 720]);
  assert.deepEqual(px(flat, 639, 359), [12, 34, 56, 255]);
  const big = scaleImg(t, 6, 2);
  assert.deepEqual(px(big, 5, 1), [180, 180, 180, 255]);
});

test('cropImg and fillRect clip to the image', () => {
  const img = synthetic(50, 40);
  const c = cropImg(img, { x: 45, y: 35, w: 20, h: 20 });
  assert.deepEqual([c.w, c.h], [5, 5]);
  assert.deepEqual(px(c, 0, 0), px(img, 45, 35));
  assert.throws(() => cropImg(img, { x: 60, y: 0, w: 5, h: 5 }), (e) => e.code === 'BAD_IMAGE');
  fillRect(img, { x: -5, y: -5, w: 10, h: 10 }, [0, 0, 0, 255]);
  assert.deepEqual(px(img, 4, 4), [0, 0, 0, 255]);
  assert.notDeepEqual(px(img, 5, 5), [0, 0, 0, 255]);
  fillRect(img, { x: 100, y: 100, w: 5, h: 5 }, [1, 1, 1, 255]); // no throw
  assert.equal(clipRect(img, { x: 100, y: 0, w: 1, h: 1 }), null);
});

test('drawMarks: outline in the mark colour, tag with white digits, kept inside the image', () => {
  const img = makeImg(200, 120, [255, 255, 255, 255]);
  drawMarks(img, [{ n: 7, x: 50, y: 40, w: 60, h: 30 }, { n: 12, x: 0, y: 0, w: 40, h: 20 }], { scale: 1 });
  const c7 = [...MARK_COLORS[7 % MARK_COLORS.length], 255];
  // outline corners and edges
  assert.deepEqual(px(img, 50, 69), c7);
  assert.deepEqual(px(img, 109, 69), c7);
  assert.deepEqual(px(img, 80, 69), c7);
  assert.deepEqual(px(img, 80, 55), [255, 255, 255, 255], 'inside stays clear');
  // the tag sits above the box: 1 digit at scale 1 = 9 x 11
  assert.deepEqual(tagSize(7, 1), { w: 9, h: 11 });
  assert.deepEqual(px(img, 50, 29), c7, 'tag background');
  // digit 7 top row is ##### at tag x+2..x+6, y+2
  for (let x = 52; x <= 56; x++) assert.deepEqual(px(img, x, 31), [255, 255, 255, 255]);
  // mark 12 at the top edge: tag moves inside the box
  const c12 = [...MARK_COLORS[12 % MARK_COLORS.length], 255];
  assert.deepEqual(px(img, 0, 0), c12);
  assert.deepEqual(tagSize(12, 1), { w: 15, h: 11 });
  // '1' has ink at column 2 of row 0 → x=0+2+2, y=0+2
  assert.deepEqual(px(img, 4, 2), [255, 255, 255, 255]);
  // auto scale doubles digits on big images
  const big = makeImg(1280, 720, [255, 255, 255, 255]);
  drawMarks(big, [{ n: 3, x: 600, y: 300, w: 80, h: 40 }]);
  assert.deepEqual(tagSize(3, 2), { w: 14, h: 18 });
  assert.deepEqual(px(big, 600, 282), [...MARK_COLORS[3], 255]);
  // junk marks are skipped
  drawMarks(img, [null, { n: -1, x: 0, y: 0, w: 5, h: 5 }, { n: 1.5, x: 0, y: 0, w: 5, h: 5 }, { n: 2, x: 5, y: 5, w: 0, h: 0 }]);
});

test('drawGrid: lines every step, darker ticks on the edges, flat elsewhere', () => {
  const img = makeImg(250, 220, [255, 255, 255, 255]);
  drawGrid(img, 100);
  assert.deepEqual(px(img, 100, 0), [40, 40, 40, 255], 'tick');
  assert.deepEqual(px(img, 0, 200), [40, 40, 40, 255], 'tick');
  const line = px(img, 100, 50);
  assert.ok(line[0] < 255 && line[0] > 180, `light line ${line}`);
  assert.deepEqual(px(img, 50, 50), [255, 255, 255, 255]);
});

test('performance on this machine: encode a 1280x800 synthetic PNG under 150 ms', () => {
  const img = synthetic(1280, 800);
  encodePng(img); // warm up
  const runs = [];
  let bytes = 0;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    bytes = encodePng(img).length;
    runs.push(performance.now() - t0);
  }
  const best = Math.min(...runs);
  const tall = synthetic(1080, 1920);
  const d0 = performance.now();
  const big = scaleImg(tall, 720, 1280);
  const scaleMs = performance.now() - d0;
  const m0 = performance.now();
  drawMarks(big, Array.from({ length: 150 }, (_, i) => ({ n: i + 1, x: (i * 37) % 680, y: (i * 53) % 1240, w: 40, h: 24 })));
  const marksMs = performance.now() - m0;
  console.log(`# perceive perf: encodePng 1280x800 best ${best.toFixed(1)} ms (${bytes} bytes); scale 1080x1920->720x1280 ${scaleMs.toFixed(1)} ms; 150 marks ${marksMs.toFixed(1)} ms`);
  // R1-F9: the limit grows with the machine's load (other agents, the shell), never below 150 ms
  const slack = Math.max(1, loadavg()[0] / availableParallelism());
  assert.ok(best < 150 * slack, `encode took ${best.toFixed(1)} ms (load slack ${slack.toFixed(2)})`);
});
