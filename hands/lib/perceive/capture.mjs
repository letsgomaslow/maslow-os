// Screenshots of the run's target only (WAVE1-FULL-PRODUCT.md §2.2).
//
// Chrome: CDP Page.captureScreenshot of the viewport through cdp/snapshot.mjs
// screenshot(), which keeps the origin checks (ERP and raced navigations are
// refused). Desktop: grim of the target window's logical rect, run without a
// shell. Either way the result is a Shot in memory; nothing here writes to disk
// or logs. Refusals throw `{code:'IMAGE_REFUSED', reason}` and the run goes on
// with text only.
//
// Coordinates: image px map back with toSpace():
//   Chrome:  css    = clip.xy + img.xy * (clip.wh / img.wh)
//   Desktop: layout = rect.xy + img.xy * (rect.wh / img.wh)

import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

import { screenshot } from '../cdp/snapshot.mjs';
import { decodePng, parsePpm, encodePng, scaleImg, cropImg, fillRect, drawMarks, drawGrid, jpegSize } from './image.mjs';
import { scaleMarks } from './som.mjs';
import { clampMaxEdge, MAX_IMAGE_BYTES } from './policy.mjs';

/**
 * @typedef {{mime:'image/png'|'image/jpeg', data:string, w:number, h:number,
 *            space:'css'|'layout', origin:{x:number,y:number}, sx:number, sy:number,
 *            bytes:number, marks?:object[]}} Shot
 * A decoded Shot also has a non-enumerable `img` (the pixels before marks were
 * drawn, for cropAround); JSON.stringify never sees it.
 */

/** Most attempts at fitting the byte budget before giving up. */
const MAX_TRIES = 5;
/** Smallest long edge the byte budget may shrink to. */
const MIN_EDGE = 256;
/** Extra px blacked out around each redact rect (image px). */
const REDACT_PAD = 2;
const BLACK = [0, 0, 0, 255];
const GRIM_TIMEOUT_MS = 5000;

/** Throw a capture refusal. */
export function refused(reason) {
  const e = new Error(`screenshot refused: ${reason}`);
  e.code = 'IMAGE_REFUSED';
  e.reason = reason;
  return e;
}

const round4 = (v) => Math.round(v * 10000) / 10000;
const round2 = (v) => Math.round(v * 100) / 100;

/** Marks for a geometry: a function of it, an array for the planned scale, or none. */
function resolveMarks(marks, geom, plannedScale) {
  if (typeof marks === 'function') return marks(geom) ?? [];
  if (Array.isArray(marks)) {
    const k = plannedScale > 0 ? geom.scale / plannedScale : 1;
    return Math.abs(k - 1) < 1e-6 ? marks : scaleMarks(marks, k);
  }
  return null;
}

function withPixels(shot, img) {
  Object.defineProperty(shot, 'img', { value: img, enumerable: false, writable: false });
  return shot;
}

/**
 * Fit decoded pixels to the long edge and byte budget, draw marks, encode PNG.
 * @param {import('./image.mjs').Img} base redacted pixels at capture resolution
 * @param {{edge:number, marks:any, plannedScale:number, geomOf:(w:number,h:number)=>object, grid:boolean, maxBytes:number}} o
 */
function finishDecoded(base, { edge, marks, plannedScale, geomOf, maxBytes }) {
  let k = Math.min(1, edge / Math.max(base.w, base.h));
  for (let t = 0; t < MAX_TRIES; t++) {
    const w = Math.max(1, Math.round(base.w * k));
    const h = Math.max(1, Math.round(base.h * k));
    const plain = w === base.w && h === base.h ? base : scaleImg(base, w, h);
    const geom = geomOf(w, h);
    const list = resolveMarks(marks, geom, plannedScale);
    const drawn = { w, h, data: plain.data.slice() };
    if (list && list.length) drawMarks(drawn, list);
    else if (list) drawGrid(drawn, 100);
    const png = encodePng(drawn);
    if (png.length <= maxBytes || Math.max(w, h) * 0.75 < MIN_EDGE) {
      if (png.length > maxBytes) throw refused('too_large');
      return { png, w, h, plain, list };
    }
    k *= 0.75;
  }
  throw refused('too_large');
}

function redactInto(img, rects, toImg) {
  for (const r of rects ?? []) {
    if (!r || ![r.x, r.y, r.w, r.h].every(Number.isFinite)) continue;
    const a = toImg(r.x, r.y);
    const b = toImg(r.x + r.w, r.y + r.h);
    fillRect(img, { x: a.x - REDACT_PAD, y: a.y - REDACT_PAD, w: b.x - a.x + 2 * REDACT_PAD, h: b.y - a.y + 2 * REDACT_PAD }, BLACK);
  }
}

// ---------------------------------------------------------------- Chrome

/**
 * Screenshot of the Chrome viewport (CSS px space).
 *
 * `marks`: a function `({clip, scale, w, h}) => Mark[]` (preferred: called with
 * the final image geometry, e.g. `(g) => marksFromDom(snap, g)`), an array of
 * marks in image px for the planned scale, `[]` for a plain 100 px grid, or
 * null for nothing. `redact`: viewport CSS rects blacked out in the pixels
 * (see som.mjs sensitiveRects). With marks, redact or `keepPixels` the image
 * is PNG and the Shot carries its pixels for cropAround; else JPEG.
 *
 * @param {{send: Function}} session
 * @param {{origin:string, erpOrigins:Iterable<string>, viewport:{w:number,h:number,dpr?:number},
 *          maxEdge?:number, marks?:any, redact?:object[], keepPixels?:boolean, quality?:number,
 *          maxBytes?:number, shoot?:Function}} opts
 * @returns {Promise<Shot>}
 */
export async function captureChrome(session, {
  origin, erpOrigins, viewport, maxEdge, marks = null, redact = [], keepPixels = false, quality = 70,
  maxBytes = MAX_IMAGE_BYTES, shoot = screenshot,
} = {}) {
  if (erpOrigins != null && typeof erpOrigins !== 'string' && typeof erpOrigins[Symbol.iterator] === 'function'
    && new Set(erpOrigins).has(origin)) throw refused('erp_origin');
  const vw = Number(viewport?.w);
  const vh = Number(viewport?.h);
  if (!(vw > 0 && vh > 0)) throw refused('no_viewport');
  const dpr = Number(viewport?.dpr) > 0 ? Number(viewport.dpr) : 1;
  const edge = clampMaxEdge(maxEdge);
  const clip = { x: 0, y: 0, w: vw, h: vh };
  const planned = Math.min(1, edge / Math.max(vw, vh)); // image px per CSS px
  let cdpScale = planned / dpr; // CDP output is CSS * clip.scale * devicePixelRatio
  const take = async (format) => {
    try {
      const data = await shoot(session, { origin, erpOrigins, viewport: { w: vw, h: vh }, format, quality, scale: round4(cdpScale) });
      return Buffer.from(String(data ?? ''), 'base64');
    } catch (e) {
      if (e?.code === 'NOT_ALLOWED') throw refused('origin');
      throw e;
    }
  };
  const decode = marks != null || (redact?.length ?? 0) > 0 || keepPixels;
  const shotOf = (mime, buf, w, h, list) => ({
    mime, data: buf.toString('base64'), w, h, space: 'css', origin: { x: clip.x, y: clip.y },
    sx: round4(clip.w / w), sy: round4(clip.h / h), bytes: buf.length, ...(list ? { marks: list } : {}),
  });

  if (!decode) {
    for (let t = 0; t < MAX_TRIES; t++) {
      const buf = await take('jpeg');
      const size = jpegSize(buf);
      if (!size) throw new Error('capture: not a JPEG');
      const long = Math.max(size.w, size.h);
      if (long > edge * 1.02) {
        cdpScale *= edge / long; // the DPR guess was off: aim again
        continue;
      }
      if (buf.length > maxBytes) {
        if (long * 0.75 < MIN_EDGE) break;
        cdpScale *= 0.75;
        continue;
      }
      return shotOf('image/jpeg', buf, size.w, size.h, null);
    }
    throw refused('too_large');
  }

  const raw = decodePng(await take('png'));
  const k0 = raw.w / clip.w;
  redactInto(raw, redact, (x, y) => ({ x: Math.floor((x - clip.x) * k0), y: Math.floor((y - clip.y) * (raw.h / clip.h)) }));
  const { png, w, h, plain, list } = finishDecoded(raw, {
    edge, marks, plannedScale: planned, maxBytes,
    geomOf: (w2, h2) => ({ clip: { ...clip }, scale: w2 / clip.w, w: w2, h: h2 }),
  });
  return withPixels(shotOf('image/png', png, w, h, list), plain);
}

// ---------------------------------------------------------------- desktop

function classDenied(cls, list) {
  const c = String(cls ?? '').toLowerCase();
  if (!c) return false;
  for (const raw of list ?? []) {
    const p = String(raw ?? '').toLowerCase();
    if (!p) continue;
    if (p.endsWith('*') ? c.startsWith(p.slice(0, -1)) : c === p) return true;
  }
  return false;
}

function titleHit(title, list) {
  const t = String(title ?? '').toLowerCase();
  return (list ?? []).some((s) => {
    const p = String(s ?? '').toLowerCase().trim();
    return p && t.includes(p);
  });
}

/**
 * Why a desktop window may not be captured, or null. Exported for the
 * integrator's pre-checks (the same rules captureWindow applies).
 * @param {{cls?:string, title?:string}} target
 * @param {{erpTitles?:string[], denyTitles?:string[], denyClasses?:string[], password?:boolean}} refuse
 * @returns {string|null}
 */
export function windowRefusal(target, refuse = {}) {
  if (!target || typeof target !== 'object') return 'no_target';
  if (classDenied(target.cls, refuse.denyClasses)) return 'deny_class';
  if (titleHit(target.title, refuse.erpTitles)) return 'erp_title';
  if (titleHit(target.title, refuse.denyTitles)) return 'deny_title';
  if (refuse.password) return 'password';
  return null;
}

const defaultExecFile = promisify(execFileCb);

async function runGrim(execFile, grim, argv) {
  const res = await execFile(grim, argv, { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: GRIM_TIMEOUT_MS, windowsHide: true });
  const out = Buffer.isBuffer(res) ? res : res?.stdout;
  if (!out || !out.length) throw new Error('capture: grim returned nothing');
  return Buffer.isBuffer(out) ? out : Buffer.from(out);
}

/**
 * The grim argv for a logical rect at scale `s`: `-g "X,Y WxH" -s S -t fmt [-q Q] -`.
 * @param {{x:number,y:number,w:number,h:number}} r integer layout px
 * @param {number} s
 * @param {'ppm'|'jpeg'} fmt
 * @param {number} quality
 */
export function grimArgs(r, s, fmt, quality = 70) {
  const argv = ['-g', `${r.x},${r.y} ${r.w}x${r.h}`, '-s', String(round4(s)), '-t', fmt];
  if (fmt === 'jpeg') argv.push('-q', String(quality));
  argv.push('-');
  return argv;
}

/** A Hyprland window `stableId`, which is its ext-foreign-toplevel identifier (grim -T). */
const TOPLEVEL_RE = /^[0-9a-f]{1,16}$/i;
/** How far a toplevel capture's aspect may differ from the window rect's before it is not trusted. */
const TOPLEVEL_ASPECT_TOLERANCE = 0.02;

/**
 * Screenshot of one desktop window (layout px space).
 *
 * With `target.toplevel` (the window's Hyprland `stableId`) the window itself is captured
 * (`grim -T`): nothing composited over it is in the pixels, so `covers` are not needed and the
 * overlay is not hidden (2026-12-28: Maslow Voice's orb is a full-screen Overlay layer, mostly
 * transparent; as a cover it blacked out every window). If that fails, or the image is not the
 * window's shape, the window's rect is captured from the screen (`grim -g`), with the overlay asked
 * to hide first (`hideOverlay()` may return a restore function) and `covers` blacked out.
 * `marks` follows captureChrome, with geometry `{rect, scale, w, h}`, so
 * `(g) => marksFromAtspi(nodes, g)` works as is. `redact` rects (always blacked out) and `covers`
 * are layout px. `refuse.password` (an AT-SPI password box with text) refuses the capture.
 * Pixels are kept by default (PPM, then PNG) so the click check can crop.
 *
 * @param {{rect:{x:number,y:number,w:number,h:number}, cls?:string, title?:string, toplevel?:string|null}} target
 * @param {{maxEdge?:number, marks?:any, redact?:object[], covers?:object[], refuse?:object, execFile?:Function,
 *          hideOverlay?:Function, keepPixels?:boolean, quality?:number, maxBytes?:number, grim?:string}} opts
 * @returns {Promise<Shot>}
 */
export async function captureWindow(target, {
  maxEdge, marks = null, redact = [], covers = [], refuse = {}, execFile = defaultExecFile, hideOverlay = null,
  keepPixels = true, quality = 70, maxBytes = MAX_IMAGE_BYTES, grim = 'grim',
} = {}) {
  const why = windowRefusal(target, refuse);
  if (why) throw refused(why);
  const r0 = target.rect;
  if (!r0 || ![r0.x, r0.y, r0.w, r0.h].every(Number.isFinite) || !(r0.w >= 1 && r0.h >= 1)) throw refused('no_rect');
  const rect = { x: Math.round(r0.x), y: Math.round(r0.y), w: Math.round(r0.w), h: Math.round(r0.h) };
  const edge = clampMaxEdge(maxEdge);

  if (typeof target.toplevel === 'string' && TOPLEVEL_RE.test(target.toplevel)) {
    let raw = null;
    try {
      raw = parsePpm(await runGrim(execFile, grim, ['-T', target.toplevel, '-t', 'ppm', '-']));
    } catch {
      raw = null; // the handle is gone or the compositor cannot: capture from the screen
    }
    const want = rect.w / rect.h;
    if (raw && raw.w > 0 && raw.h > 0 && Math.abs(raw.w / raw.h - want) / want <= TOPLEVEL_ASPECT_TOLERANCE) {
      const kx = raw.w / rect.w;
      const ky = raw.h / rect.h;
      redactInto(raw, redact, (x, y) => ({ x: Math.floor((x - rect.x) * kx), y: Math.floor((y - rect.y) * ky) }));
      const { png, w, h, plain, list } = finishDecoded(raw, {
        edge, marks, plannedScale: Math.min(1, edge / Math.max(raw.w, raw.h)) * kx, maxBytes,
        geomOf: (w2, h2) => ({ rect: { ...rect }, scale: w2 / rect.w, w: w2, h: h2 }),
      });
      return withPixels({
        mime: 'image/png', data: png.toString('base64'), w, h, space: 'layout', origin: { x: rect.x, y: rect.y },
        sx: round4(rect.w / w), sy: round4(rect.h / h), bytes: png.length, ...(list ? { marks: list } : {}),
      }, plain);
    }
  }
  redact = [...(redact ?? []), ...(covers ?? [])];

  let s = Math.min(2, edge / Math.max(rect.w, rect.h));
  const decode = marks != null || (redact?.length ?? 0) > 0 || keepPixels;

  const shoot = async (fmt) => {
    const restore = typeof hideOverlay === 'function' ? await hideOverlay() : null;
    try {
      return await runGrim(execFile, grim, grimArgs(rect, s, fmt, quality));
    } finally {
      if (typeof restore === 'function') await restore();
    }
  };
  const shotOf = (mime, buf, w, h, list) => ({
    mime, data: buf.toString('base64'), w, h, space: 'layout', origin: { x: rect.x, y: rect.y },
    sx: round4(rect.w / w), sy: round4(rect.h / h), bytes: buf.length, ...(list ? { marks: list } : {}),
  });

  if (!decode) {
    for (let t = 0; t < MAX_TRIES; t++) {
      const buf = await shoot('jpeg');
      const size = jpegSize(buf);
      if (!size) throw new Error('capture: not a JPEG');
      if (buf.length <= maxBytes) return shotOf('image/jpeg', buf, size.w, size.h, null);
      if (Math.max(size.w, size.h) * 0.75 < MIN_EDGE) break;
      s *= 0.75;
    }
    throw refused('too_large');
  }

  const raw = parsePpm(await shoot('ppm'));
  const kx = raw.w / rect.w;
  const ky = raw.h / rect.h;
  redactInto(raw, redact, (x, y) => ({ x: Math.floor((x - rect.x) * kx), y: Math.floor((y - rect.y) * ky) }));
  const { png, w, h, plain, list } = finishDecoded(raw, {
    edge, marks, plannedScale: s, maxBytes,
    geomOf: (w2, h2) => ({ rect: { ...rect }, scale: w2 / rect.w, w: w2, h: h2 }),
  });
  return withPixels(shotOf('image/png', png, w, h, list), plain);
}

// ---------------------------------------------------------------- coordinates

/**
 * Image px of a Shot to its space (CSS px for Chrome, layout px for desktop).
 * @param {Shot} shot
 * @param {{x:number,y:number}} pt
 */
export function toSpace(shot, { x, y }) {
  return { x: round2(shot.origin.x + x * shot.sx), y: round2(shot.origin.y + y * shot.sy) };
}

/**
 * The inverse of toSpace: a point in the Shot's space to image px.
 * @param {Shot} shot
 * @param {{x:number,y:number}} pt
 */
export function fromSpace(shot, { x, y }) {
  return { x: round2((x - shot.origin.x) / shot.sx), y: round2((y - shot.origin.y) / shot.sy) };
}

/**
 * A small PNG centred on an image point, for the click check (§4.3). Uses the
 * Shot's unmarked pixels (`img`, normally `shot.img`). Null when there are no
 * pixels (a JPEG Shot) or the point is off the image.
 * @param {Shot} shot
 * @param {import('./image.mjs').Img|null|undefined} img
 * @param {{x:number,y:number}} pt image px of the Shot
 * @param {{w?:number, h?:number}} [size]
 * @returns {{mime:'image/png', data:string, w:number, h:number}|null}
 */
export function cropAround(shot, img, { x, y }, { w = 192, h = 96 } = {}) {
  if (!img || !shot || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (x < 0 || y < 0 || x >= shot.w || y >= shot.h) return null;
  const px = (x * img.w) / shot.w;
  const py = (y * img.h) / shot.h;
  const cw = Math.min(w, img.w);
  const ch = Math.min(h, img.h);
  const x0 = Math.max(0, Math.min(img.w - cw, Math.round(px - cw / 2)));
  const y0 = Math.max(0, Math.min(img.h - ch, Math.round(py - ch / 2)));
  const crop = cropImg(img, { x: x0, y: y0, w: cw, h: ch });
  return { mime: 'image/png', data: encodePng(crop).toString('base64'), w: crop.w, h: crop.h };
}

/**
 * Dev engines only (`HANDS_DEV_SHOTS`, policy.devShotDir): keep a copy of a Shot.
 * @param {Shot} shot
 * @param {string|null} dir from devShotDir(); nothing is written when null
 * @param {{writeFile: Function, now?: () => number, tag?: string}} deps
 * @returns {Promise<string|null>} the path written
 */
export async function saveDevShot(shot, dir, { writeFile, now = Date.now, tag = 'shot' } = {}) {
  if (!dir || !shot?.data || typeof writeFile !== 'function') return null;
  const ext = shot.mime === 'image/png' ? 'png' : 'jpg';
  const safe = String(tag).replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'shot';
  const file = path.join(dir, `${now()}-${safe}.${ext}`);
  await writeFile(file, Buffer.from(shot.data, 'base64'), { mode: 0o600 });
  return file;
}
