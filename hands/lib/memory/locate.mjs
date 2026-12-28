// Saved steps, lane `memory` (design/WAVE2.md §2.1, §2.2): locators, not pixels.
//
// A recorded step finds its element again by what it is, never by where it was:
//   dom    role + accessible name, then stable attributes (tag, type, name, aria-label),
//          then the ordinal among equals (only while their count is unchanged);
//   atspi  role + name, then the role/name path from the window down;
//   nav    no element (key, press, scroll, type_text into the focused field, the app
//          start page, look, done);
//   mcp / adapter  a named outside tool;
//   brain  nothing stable: the step keeps only its intent and always goes back to the brain
//          (drags, scroll_at, ERP reads, lookups, questions, window switches, a pixel click
//          with no AT-SPI label, a redacted or unnamed element).
// resolveLocator never guesses: not found is `missing`, several left is `ambiguous`.

import { safeText } from '../log.mjs';

export const VIA = Object.freeze(['dom', 'atspi', 'mcp', 'adapter', 'nav', 'brain']);
/** Attributes a DOM locator keeps (a subset of risk/policy.fingerprint's, none positional). */
export const LOCATOR_ATTRS = Object.freeze(['tag', 'type', 'name', 'ariaLabel', 'placeholder', 'id']);
/** Kinds that need no element. */
const NAV_KINDS = new Set(['key', 'press', 'scroll', 'type_text', 'look', 'done']);
/** Kinds that always go back to the brain. */
const BRAIN_KINDS = new Set(['drag', 'scroll_at', 'erp_read', 'lookup', 'ask', 'focus_window', 'highlight', 'fail']);
const REDACTED = '[redacted]';

/** Comparable accessible name. */
export const normName = (s) => safeText(s, 80).toLowerCase();

/** Element `i` of a snapshot: `{i, role, name, attrs, node}` or null (risk/policy.elementAt's fields). */
export function elementOf(snapshot, i) {
  if (!Number.isSafeInteger(i)) return null;
  const row = snapshot?.elements?.find?.((e) => e[0] === i);
  if (!row) return null;
  const idx = snapshot?._index?.get?.(i) ?? {};
  return { i, role: String(row[1] ?? ''), name: String(row[2] ?? ''), attrs: idx.attrs ?? {}, node: idx.node ?? null };
}

/** Role/name path of an AT-SPI element, from its node `ref` ("0.3.2") through the ancestors in the snapshot. */
export function atspiPathOf(snapshot, i) {
  const el = elementOf(snapshot, i);
  if (!el) return [];
  const ref = typeof el.node?.ref === 'string' ? el.node.ref : '';
  if (!ref) return [[el.role, normName(el.name)]];
  const byRef = new Map();
  for (const [n, entry] of snapshot?._index?.entries?.() ?? []) {
    if (typeof entry?.node?.ref === 'string') byRef.set(entry.node.ref, n);
  }
  const path = [];
  const segs = ref.split('.');
  for (let k = 1; k <= segs.length; k++) {
    const n = byRef.get(segs.slice(0, k).join('.'));
    const e = n === undefined ? null : elementOf(snapshot, n);
    if (e) path.push([e.role, normName(e.name)]);
  }
  return path;
}

/**
 * A URL's path as a pattern: segments with digits, long ones and the given values become `*`;
 * no query, no fragment. '' for a page without a URL (desktop windows).
 * @param {string} url @param {{values?:string[]}} [o]
 */
export function pathPatternOf(url, { values = [] } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return '';
  }
  const vs = new Set(values.map((v) => String(v).trim().toLowerCase()).filter(Boolean));
  const segs = u.pathname.split('/').map((s) => {
    let d = s;
    try {
      d = decodeURIComponent(s);
    } catch { /* keep raw */ }
    if (/\d/.test(d) || d.length > 40 || vs.has(d.trim().toLowerCase()) || /[^\w.-]/.test(d)) return '*';
    return d;
  });
  return segs.join('/') || '/';
}

/** Does a URL's path fit a pattern (`*` is one segment)? An empty pattern fits anything. */
export function pathMatches(pattern, url) {
  if (!pattern) return true;
  let p;
  try {
    p = new URL(url).pathname;
  } catch {
    return false;
  }
  const a = pattern.split('/');
  const b = p.split('/').map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  return a.length === b.length && a.every((seg, j) => seg === '*' || seg === b[j]);
}

/** Candidates for a dom/atspi locator: role (when set) and name, then attrs or path. */
function candidates(locator, snapshot) {
  const want = normName(locator.name);
  const rows = (snapshot?.elements ?? []).filter((e) => (locator.role == null || e[1] === locator.role) && normName(e[2]) === want);
  const first = rows.map((e) => e[0]);
  if (first.length <= 1) return { first, narrowed: first };
  let narrowed = first;
  if (locator.via === 'dom' && locator.attrs && Object.keys(locator.attrs).length) {
    narrowed = first.filter((i) => {
      const a = elementOf(snapshot, i)?.attrs ?? {};
      return Object.entries(locator.attrs).every(([k, v]) => String(a[k] ?? '') === String(v));
    });
  } else if (locator.via === 'atspi' && Array.isArray(locator.path) && locator.path.length) {
    const key = JSON.stringify(locator.path);
    narrowed = first.filter((i) => JSON.stringify(atspiPathOf(snapshot, i)) === key);
  }
  return { first, narrowed };
}

/**
 * A step's locator, taken when it was done (WAVE2 §2.1).
 * @param {object} step  the step's Action (types.md): kind, i, link, name …
 * @param {{snapshot?:object, element?:{role:string, name:string, attrs?:object},
 *          label?:{source:string, text:string}|string|null, atspiPath?:[string,string][],
 *          toolVia?:'mcp'|'adapter'}} [o]
 * @returns {object} Locator; `{via:'brain'}` when nothing stable identifies the target
 */
export function locatorFor(step, { snapshot, element, label, atspiPath, toolVia = 'mcp' } = {}) {
  const kind = step?.kind;
  const brain = { via: 'brain' };
  if (NAV_KINDS.has(kind)) return { via: 'nav' };
  if (kind === 'navigate' && step.link === 'start') return { via: 'nav' };
  if (kind === 'tool') return typeof step.name === 'string' && step.name ? { via: toolVia === 'adapter' ? 'adapter' : 'mcp', tool: step.name } : brain;
  if (BRAIN_KINDS.has(kind)) return brain;
  const desktop = snapshot?.route === 'desktop';
  if (kind === 'click_at') {
    // A pixel click is found again only by the AT-SPI label read at its point (never the
    // DOM hit-test or the crop check, which name no element the replay could click).
    const text = typeof label === 'string' ? label : label?.source === 'atspi' ? label.text : '';
    if (!desktop || !text || text.includes(REDACTED)) return brain;
    const name = safeText(text, 80);
    const n = (snapshot?.elements ?? []).filter((e) => normName(e[2]) === normName(name)).map((e) => e[0]);
    if (!n.length) return brain;
    return { via: 'atspi', role: null, name, path: [], ordinal: 0, count: n.length };
  }
  const i = kind === 'navigate' ? step.link : step.i;
  if (!['click', 'type', 'navigate'].includes(kind) || !Number.isSafeInteger(i)) return brain;
  const el = element ?? elementOf(snapshot, i);
  if (!el || !el.name || String(el.name).includes(REDACTED)) return brain;
  const name = safeText(el.name, 80);
  let loc;
  if (desktop) {
    loc = { via: 'atspi', role: el.role, name, path: Array.isArray(atspiPath) ? atspiPath : atspiPathOf(snapshot, i) };
  } else {
    const attrs = {};
    for (const k of LOCATOR_ATTRS) {
      const v = el.attrs?.[k];
      if (typeof v === 'string' && v && v.length <= 100 && !v.includes(REDACTED)) attrs[k] = v;
    }
    loc = { via: 'dom', role: el.role, name, attrs };
  }
  const { narrowed } = candidates(loc, snapshot);
  const at = narrowed.indexOf(i);
  loc.ordinal = at < 0 ? 0 : at;
  loc.count = Math.max(1, narrowed.length);
  return loc;
}

/**
 * Find a locator's element in a snapshot.
 * @param {object} locator @param {object} snapshot
 * @returns {{i:number}|{ambiguous:true}|{missing:true}}
 */
export function resolveLocator(locator, snapshot) {
  if (!locator || (locator.via !== 'dom' && locator.via !== 'atspi')) return { missing: true };
  if (typeof locator.name !== 'string' || !locator.name || /\{(s|ask)\d{1,2}\}/.test(locator.name)) return { missing: true };
  const { first, narrowed } = candidates(locator, snapshot);
  if (!first.length) return { missing: true };
  if (first.length === 1) return { i: first[0] };
  if (narrowed.length === 1) return { i: narrowed[0] };
  // Several equal elements: the recorded position counts only while their number is unchanged.
  if (narrowed.length > 1 && Number.isInteger(locator.ordinal) && locator.count === narrowed.length
    && locator.ordinal >= 0 && locator.ordinal < narrowed.length) {
    return { i: narrowed[locator.ordinal] };
  }
  return { ambiguous: true };
}
