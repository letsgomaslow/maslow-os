// Set-of-Mark: numbered boxes for the screenshot and the matching text lines
// for the prompt (WAVE1-FULL-PRODUCT.md §2.3).
//
// DOM marks reuse the snapshot's element numbers, so `click {i}` and mark [i]
// always name the same element. AT-SPI marks reuse the sidecar's node numbers.

import { safeText } from '../log.mjs';

/** @typedef {{n:number, x:number, y:number, w:number, h:number, role:string, name:string}} Mark */

/** Snapshot roles that are structure, not controls: listed but never marked. */
export const UNMARKED_ROLES = new Set(['dialog', 'alertdialog', 'alert', 'status', 'row', 'heading']);
/** AT-SPI roles that are containers, not controls. */
const ATSPI_UNMARKED = new Set(['frame', 'window', 'filler', 'panel', 'scroll pane', 'viewport', 'application',
  'layered pane', 'split pane', 'section', 'document frame', 'redundant object', 'unknown']);
/** Below this size in image px a box is noise. */
const MIN_PX = 3;
const REDACTED = '[redacted]';

function toImageBox(r, origin, scale, imgW, imgH) {
  if (!r || ![r.x, r.y, r.w, r.h].every(Number.isFinite) || r.w <= 0 || r.h <= 0) return null;
  let x0 = (r.x - origin.x) * scale;
  let y0 = (r.y - origin.y) * scale;
  let x1 = x0 + r.w * scale;
  let y1 = y0 + r.h * scale;
  if (Number.isFinite(imgW)) {
    x0 = Math.max(0, x0);
    x1 = Math.min(imgW, x1);
  }
  if (Number.isFinite(imgH)) {
    y0 = Math.max(0, y0);
    y1 = Math.min(imgH, y1);
  }
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < MIN_PX || h < MIN_PX) return null;
  return { x: Math.round(x0), y: Math.round(y0), w: Math.round(w), h: Math.round(h) };
}

/**
 * Marks from a DOM Snapshot (`_index` rects are viewport CSS px).
 * @param {{elements: [number,string,string,object][], _index: Map<number,{rect:object}>, viewport?:{w:number,h:number}}} snapshot
 * @param {{clip?: {x:number,y:number,w:number,h:number}, scale?: number}} opts
 *   clip: the captured CSS rect (default the viewport); scale: image px per CSS px.
 * @returns {Mark[]}
 */
export function marksFromDom(snapshot, { clip, scale = 1 } = {}) {
  const c = clip ?? { x: 0, y: 0, w: snapshot?.viewport?.w, h: snapshot?.viewport?.h };
  const imgW = Number.isFinite(c.w) ? c.w * scale : undefined;
  const imgH = Number.isFinite(c.h) ? c.h * scale : undefined;
  const out = [];
  for (const el of snapshot?.elements ?? []) {
    const [n, role, name] = el;
    if (UNMARKED_ROLES.has(role)) continue;
    const box = toImageBox(snapshot._index?.get(n)?.rect, c, scale, imgW, imgH);
    if (!box) continue;
    out.push({ n, ...box, role: String(role), name: String(name ?? '') });
  }
  return out;
}

/**
 * Marks from AT-SPI nodes (`{n, role, name, states, rect}`). Node rects are
 * layout logical px by default; pass `relative:true` when they are relative to
 * the window (AT-SPI on Wayland only knows window coordinates).
 * @param {{n:number, role:string, name:string, states?:string[], rect:object}[]} nodes
 * @param {{rect: {x:number,y:number,w:number,h:number}, scale?: number, relative?: boolean}} opts
 *   rect: the captured window rect (layout px); scale: image px per layout px.
 * @returns {Mark[]}
 */
export function marksFromAtspi(nodes, { rect, scale = 1, relative = false } = {}) {
  const origin = relative ? { x: 0, y: 0 } : { x: rect?.x ?? 0, y: rect?.y ?? 0 };
  const imgW = Number.isFinite(rect?.w) ? rect.w * scale : undefined;
  const imgH = Number.isFinite(rect?.h) ? rect.h * scale : undefined;
  const out = [];
  for (const node of nodes ?? []) {
    if (!Number.isInteger(node?.n)) continue;
    const role = String(node.role ?? '');
    if (ATSPI_UNMARKED.has(role)) continue;
    const st = Array.isArray(node.states) ? node.states : null;
    if (st && (!st.includes('showing') || !st.includes('visible'))) continue;
    const box = toImageBox(node.rect, origin, scale, imgW, imgH);
    if (!box) continue;
    const name = role === 'password text' ? '' : String(node.name ?? '');
    out.push({ n: node.n, ...box, role, name });
  }
  return out;
}

/**
 * Scale marks drawn for one image size to another (the size budget shrank it).
 * @param {Mark[]} marks
 * @param {number} k
 * @returns {Mark[]}
 */
export function scaleMarks(marks, k) {
  return (marks ?? []).map((m) => ({ ...m, x: Math.round(m.x * k), y: Math.round(m.y * k), w: Math.max(1, Math.round(m.w * k)), h: Math.max(1, Math.round(m.h * k)) }));
}

/**
 * The marks as prompt lines, `[n] role "name" at x,y wxh` (image px). The
 * caller fences them as page data.
 * @param {Mark[]} marks
 * @param {{max?: number}} [opts]
 * @returns {string}
 */
export function renderMarks(marks, { max = 150 } = {}) {
  const list = marks ?? [];
  const lines = list.slice(0, max).map((m) => {
    const role = safeText(m.role, 24) || 'item';
    const name = safeText(m.name, 60);
    return `[${m.n}] ${role} ${JSON.stringify(name)} at ${m.x},${m.y} ${m.w}x${m.h}`;
  });
  if (list.length > max) lines.push(`(${list.length - max} more marks not listed)`);
  return lines.join('\n');
}

/**
 * Viewport CSS rects of a DOM Snapshot to black out in pixels: password
 * inputs and every element whose value or name the snapshot redacted.
 * @param {{elements: [number,string,string,object][], _index: Map<number,{rect:object, attrs?:object}>}} snapshot
 * @returns {{x:number,y:number,w:number,h:number}[]}
 */
export function sensitiveRects(snapshot) {
  const out = [];
  for (const [n, , name, state] of snapshot?.elements ?? []) {
    const ix = snapshot._index?.get(n);
    if (!ix?.rect) continue;
    const secret = ix.attrs?.type === 'password' || state?.value === REDACTED || String(name ?? '').includes(REDACTED);
    if (secret) out.push({ ...ix.rect });
  }
  return out;
}

/**
 * AT-SPI password boxes (role `password text`): rects to black out, and
 * whether any of them holds text (then the capture is refused instead).
 * @param {{role:string, rect:object, text?:string, chars?:number}[]} nodes
 * @returns {{rects: object[], withText: boolean}}
 */
export function passwordBoxes(nodes) {
  const rects = [];
  let withText = false;
  for (const node of nodes ?? []) {
    if (node?.role !== 'password text') continue;
    if (node.rect) rects.push({ ...node.rect });
    if ((typeof node.text === 'string' && node.text.length > 0) || node.chars > 0) withText = true;
  }
  return { rects, withText };
}
