// Input on the pinned target (DESIGN.md §2 Lane 2, §8.5; design/chrome.md §5).
//
// Only runs.mjs calls this, and only in Do mode: Guide and dry_run get a
// throwing stub instead. Every input call records its dispatch window so
// watch.mjs can tell Hands' own (trusted) CDP input from a visitor's touch.
// `follow` is the only navigation path; it re-checks the link itself.

import { KEY_NAMES } from '../protocol.mjs';
import { checkLink, isInertHref } from '../risk/rules-generic.mjs';
import { isolatedWorld } from './snapshot.mjs';
import { parseCombo, cdpKeyEvents } from '../desktop/keys.mjs';
import { MAX_TYPE_CHARS_MULTI } from '../agent/reach-tools.mjs';

/** Error thrown by an act. `code` is a §3.2 error code (COVERED, NO_TARGET, NOT_ALLOWED, …). */
export class ActError extends Error {
  /** @param {string} code @param {string} [message] */
  constructor(code, message = code) {
    super(message);
    this.name = 'ActError';
    this.code = code;
  }
}

/** CDP key definitions for KEY_NAMES (design/chrome.md §5). */
export const KEY_DEFS = Object.freeze({
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  PageUp: { code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { code: 'PageDown', windowsVirtualKeyCode: 34 },
});

export const SCROLL_DELTA = 600;
export const MAX_TYPE_CHARS = 2000;
/** Dispatch windows kept for watch.mjs (older ones are dropped). */
const MAX_WINDOWS = 64;
const ACT_WORLD = 'hands-act';

// Runs in Hands' isolated world with `this` = the target node: true when the hit node is it
// or inside it (crossing open shadow roots).
const CONTAINS_FN = `function (hit) { let n = hit; while (n) { if (n === this) return true; n = n.parentNode || n.host || null; } return false; }`;
const SELECT_FN = `function () {
  if (typeof this.select === 'function') { this.select(); return true; }
  if (this.isContentEditable) { const r = document.createRange(); r.selectNodeContents(this);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r); return true; }
  return false; }`;
// Scroll the nearest scrollable ancestor of `this` (or the window) by dy CSS px. Odoo scrolls
// `.o_content`, not the window. Returns whether anything moved.
const SCROLL_BY_FN = `function (dy) { /* hands:reveal */
  let n = this.parentNode || this.host || null;
  while (n && n.nodeType === 1 && n !== document.documentElement && n !== document.body) {
    const cs = getComputedStyle(n);
    if (/(auto|scroll|overlay)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 1) {
      const before = n.scrollTop; n.scrollTop = before + dy;
      if (n.scrollTop !== before) return true;
    }
    n = n.parentNode || n.host || null;
  }
  const y = window.scrollY; window.scrollBy({ top: dy, left: 0, behavior: 'instant' });
  return window.scrollY !== y; }`;
// True for a node text can be typed into. `type` must never press a button.
const EDITABLE_FN = `function () { /* hands:editable */
  const t = (this.tagName || '').toLowerCase();
  if (t === 'textarea') return !this.disabled && !this.readOnly;
  if (t === 'input') {
    const ty = (this.getAttribute('type') || 'text').toLowerCase();
    const textLike = ['text', 'search', 'email', 'tel', 'url', 'number', 'date', 'datetime-local', 'time', 'month', 'week', ''];
    return textLike.includes(ty) && !this.disabled && !this.readOnly;
  }
  if (this.isContentEditable) return true;
  const r = (this.getAttribute && this.getAttribute('role')) || '';
  return ['textbox', 'searchbox', 'combobox'].includes(r.toLowerCase()); }`;
// True for a field that takes line breaks (WAVE3 §1.4): a textarea, contenteditable, or aria-multiline.
const MULTILINE_FN = `function () { /* hands:multiline */
  if ((this.tagName || '').toLowerCase() === 'textarea') return true;
  if (this.isContentEditable) return true;
  return ((this.getAttribute && this.getAttribute('aria-multiline')) || '').toLowerCase() === 'true'; }`;
/** Shift+Enter: a line break that chat-style fields do not take as "send". */
const SHIFT_ENTER = Object.freeze({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8 });

// ---- pixel route (WAVE1-FULL-PRODUCT.md §3.2, Lane C) ----
export const MAX_INSERT_CHARS = 500;
export const MAX_DRAG_POINTS = 50;
export const MAX_DRAG_MOVES = 600;
export const DRAG_STEP_MS = 8;
export const DRAG_STEP_PX = 12;
export const MAX_WHEEL_PX = 3000;
const CLICK_BUTTONS = Object.freeze(['left', 'right', 'middle']);
const BUTTON_BITS = Object.freeze({ left: 1, right: 2, middle: 4 });
// eslint-disable-next-line no-control-regex
const INSERT_BAD = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
// Runs in Hands' isolated world with `this` = the hit node: what a press there would reach.
// A <label> for a file input opens the chooser too, so it counts as one.
const HIT_INFO_FN = `function () { /* hands:hit */
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return null;
  const isFile = (n) => !!n && (n.tagName || '').toLowerCase() === 'input' && (n.getAttribute('type') || '').toLowerCase() === 'file';
  const lab = el.closest('label');
  const fileInput = isFile(el) || (!!lab && isFile(lab.control));
  const a = el.closest('a[href],area[href]');
  const act = el.closest('a[href],button,input,select,textarea,summary,[role],[contenteditable=""],[contenteditable="true"],label') || el;
  const tag = (act.tagName || '').toLowerCase();
  const explicit = act.getAttribute && act.getAttribute('role');
  const implicit = tag === 'a' ? 'link' : tag === 'button' || tag === 'summary' ? 'button'
    : tag === 'input' ? ({ checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', range: 'slider', file: 'button', image: 'button' }[(act.getAttribute('type') || 'text').toLowerCase()] || 'textbox')
    : tag === 'textarea' ? 'textbox' : tag === 'select' ? 'combobox' : act.isContentEditable ? 'textbox' : tag === 'canvas' ? 'canvas' : 'generic';
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
  let name = clean(act.getAttribute && (act.getAttribute('aria-label') || act.getAttribute('title')));
  if (!name && tag === 'input') name = clean(act.type === 'password' ? '' : act.getAttribute('placeholder') || (['button', 'submit', 'reset'].includes(act.type) ? act.value : ''));
  if (!name && tag !== 'input' && tag !== 'textarea') name = clean(act.innerText || act.textContent);
  return { role: explicit || implicit, name, href: a ? a.getAttribute('href') : null, target: a ? a.getAttribute('target') : null, fileInput, tag }; }`;
// The deep focused element: through open shadow roots and same-origin iframes.
// 'password' for a password field, 'editable' for a text field, 'opaque' for a
// cross-origin frame (cannot be checked), 'none' otherwise.
const FOCUS_KIND_EXPR = `(() => { /* hands:focus */
  let d = document; let el = d.activeElement;
  for (let i = 0; i < 16 && el; i++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
    const t = (el.tagName || '').toLowerCase();
    if (t === 'iframe' || t === 'frame') {
      let inner = null;
      try { inner = el.contentDocument; } catch (e) { inner = null; }
      if (!inner) return 'opaque';
      el = inner.activeElement; continue;
    }
    break;
  }
  if (!el) return 'none';
  const t = (el.tagName || '').toLowerCase();
  if (t === 'input') {
    const ty = (el.getAttribute('type') || 'text').toLowerCase();
    if (ty === 'password') return 'password';
    const textLike = ['text', 'search', 'email', 'tel', 'url', 'number', 'date', 'datetime-local', 'time', 'month', 'week', ''];
    return textLike.includes(ty) && !el.disabled && !el.readOnly ? 'editable' : 'none';
  }
  if (t === 'textarea') return !el.disabled && !el.readOnly ? 'editable' : 'none';
  if (el.isContentEditable) return 'editable';
  const r = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
  return ['textbox', 'searchbox', 'combobox'].includes(r) ? 'editable' : 'none'; })()`;

/**
 * Prepare the pinned session for acting and return the actor.
 *
 * At setup: file choosers are intercepted (any chooser ends the run with
 * BLOCKED_FILE_CHOOSER; with interception on Chrome never shows it), downloads
 * are denied browser-wide, JS dialogs are dismissed and never accepted. A new
 * target opened by the pinned one during an act window goes to
 * `opts.onNewTarget` (WAVE3 §1.3, follow.mjs): 'follow' leaves it to the
 * follower, 'close' closes it and the run goes on. Without `onNewTarget`, or
 * when it fails (a failed rebind), the target is closed and the run ends with
 * NEW_TARGET. While a decision is pending no act is dispatched (each waits),
 * and once the run followed a new tab this actor refuses every act with
 * NO_TARGET; `followSettled()` lets the engine wait too (R1-F7).
 *
 * @param {{send:Function, on:Function, targetId:string, client?:{send:Function, on:Function}}} session
 * @param {{clock?:{now():number}, pointer?:'mouse'|'touch',
 *          onEnd?:(code:string)=>void, onDialog?:(info:{type:string})=>void,
 *          inActWindow?:()=>boolean, sleep?:(ms:number)=>Promise<void>,
 *          onNewTarget?:(info:object)=>Promise<'follow'|'close'>|'follow'|'close'}} [opts]
 *   `onEnd` ends the run with the code; `inActWindow` defaults to the actor's own
 *   window (first input of an act until `endAct()`). `sleep` paces drag moves (tests).
 */
export async function setup(session, opts = {}) {
  const clock = opts.clock ?? Date;
  const onEnd = opts.onEnd ?? (() => {});
  const onDialog = opts.onDialog ?? (() => {});
  const client = session.client;
  const offs = [];
  let acting = false;
  const inWindow = opts.inActWindow ?? (() => acting);
  // R1-F7: follow decisions still pending, and whether the run left this tab.
  // No act runs while a decision is pending; after a follow this actor's tab
  // is not the run's tab any more, so every later act fails NO_TARGET.
  const follows = new Set();
  let followedAway = false;
  /** @type {[number, number][]} */
  const windows = [];

  // §8.5: downloads are denied browser-wide for the whole Do run. That needs the
  // browser-level client; without it there is no actor (a Do run cannot start).
  if (!client) throw new ActError('NOT_ALLOWED', 'no browser connection: downloads cannot be denied');
  await session.send('Page.enable');
  await session.send('Page.setInterceptFileChooserDialog', { enabled: true });
  await client.send('Browser.setDownloadBehavior', { behavior: 'deny' });
  await client.send('Target.setDiscoverTargets', { discover: true });

  offs.push(session.on('Page.fileChooserOpened', () => onEnd('BLOCKED_FILE_CHOOSER')));
  offs.push(session.on('Page.javascriptDialogOpening', (ev) => {
    session.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    onDialog({ type: String(ev?.type ?? 'alert') });
  }));
  if (client) {
    offs.push(client.on('Target.targetCreated', (ev) => {
      const info = ev?.targetInfo ?? {};
      if (!inWindow()) return;
      // A popup opened with noopener may carry no openerId: during an act window it is ours too.
      const ours = info.openerId === session.targetId || (!info.openerId && info.type === 'page' && info.targetId !== session.targetId);
      if (!ours) return;
      const close = () => client.send('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
      if (typeof opts.onNewTarget !== 'function') {
        close();
        onEnd('NEW_TARGET');
        return;
      }
      const decided = Promise.resolve()
        .then(() => opts.onNewTarget(info))
        .then((verdict) => {
          if (verdict === 'follow') followedAway = true;
          else close();
        }, () => {
          close();
          onEnd('NEW_TARGET');
        })
        .finally(() => follows.delete(decided));
      follows.add(decided);
    }));
  }

  /** Run `fn` as one dispatch window, once no new-tab decision is pending. */
  async function dispatch(fn) {
    while (follows.size) await Promise.allSettled([...follows]);
    if (followedAway) throw new ActError('NO_TARGET', 'the task moved to a new tab');
    acting = true;
    // The window is open (end = Infinity) while input is in flight: Chrome reports
    // the pointerdown before the Input.* command resolves, and it must count as ours.
    const w = [clock.now(), Infinity];
    windows.push(w);
    if (windows.length > MAX_WINDOWS) windows.splice(0, windows.length - MAX_WINDOWS);
    try {
      return await fn();
    } finally {
      w[1] = clock.now();
    }
  }

  function entryOf(snapshot, i) {
    const e = Number.isSafeInteger(i) ? snapshot?._index?.get?.(i) : undefined;
    if (!e || !Number.isSafeInteger(e.backendNodeId)) throw new ActError('NO_TARGET', 'no such element');
    return e;
  }

  /** Hands' act world in the element's document: the page, or its same-site frame (WAVE3 §1.2). */
  async function worldFor(entry) {
    if (!entry?.frameId) return isolatedWorld(session, ACT_WORLD);
    try {
      return await isolatedWorld(session, ACT_WORLD, entry.frameId);
    } catch {
      throw new ActError('NO_TARGET', 'the frame is gone');
    }
  }

  /**
   * Scroll element `i` into view and return its centre in CSS px, after
   * checking nothing covers it there.
   * @returns {Promise<{x:number, y:number}>}
   */
  async function point(i, snapshot) {
    const entry = entryOf(snapshot, i);
    const { backendNodeId } = entry;
    await session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    const { quads } = await session.send('DOM.getContentQuads', { backendNodeId });
    const vw = snapshot?.viewport?.w || Infinity;
    const vh = snapshot?.viewport?.h || Infinity;
    let p = null;
    for (const q of quads ?? []) {
      if (!Array.isArray(q) || q.length < 8) continue;
      const x = (q[0] + q[2] + q[4] + q[6]) / 4;
      const y = (q[1] + q[3] + q[5] + q[7]) / 4;
      if (x >= 0 && y >= 0 && x < vw && y < vh) {
        p = { x: Math.round(x), y: Math.round(y) };
        break;
      }
    }
    if (!p) throw new ActError('NO_TARGET', 'not on screen');
    const hit = await session.send('DOM.getNodeForLocation', { x: p.x, y: p.y, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false });
    if (hit?.backendNodeId !== backendNodeId && !(await contains(backendNodeId, hit?.backendNodeId, entry))) {
      throw new ActError('COVERED', 'something covers the target');
    }
    return p;
  }

  /** Element `i`'s first on-screen content quad as a CSS rect, or null. */
  async function cssRect(backendNodeId, snapshot) {
    const { quads } = await session.send('DOM.getContentQuads', { backendNodeId });
    const vw = snapshot?.viewport?.w || Infinity;
    const vh = snapshot?.viewport?.h || Infinity;
    for (const q of quads ?? []) {
      if (!Array.isArray(q) || q.length < 8) continue;
      const xs = [q[0], q[2], q[4], q[6]];
      const ys = [q[1], q[3], q[5], q[7]];
      const r = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
      const cx = r.x + r.w / 2;
      const cy = r.y + r.h / 2;
      if (cx >= 0 && cy >= 0 && cx < vw && cy < vh) return r;
    }
    return null;
  }

  /**
   * Scroll element `i` into view, then clear of `avoid` (panel px: the overlay's bar,
   * card and orb), putting its centre in `band` (panel y) at the free spot nearest to
   * where it is. Returns its panel rect, or null when it is not on screen. If no spot
   * in the band is free, it stays where it is (ux.md §3). No input is dispatched.
   * @param {number} i
   * @param {object} snapshot
   * @param {{toScreen:(r:{x:number,y:number,w:number,h:number})=>{x:number,y:number,w:number,h:number},
   *          avoid?:{x:number,y:number,w:number,h:number}[], band?:[number,number]}} o
   */
  async function reveal(i, snapshot, { toScreen, avoid = [], band = [260, 560] }) {
    const entry = entryOf(snapshot, i);
    const { backendNodeId } = entry;
    await session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    const css = await cssRect(backendNodeId, snapshot);
    if (!css) return null;
    const r = toScreen(css);
    const plan = revealShift(r, avoid, band);
    if (!plan) return r;
    // panel px per CSS px, from the same mapping
    const unit = toScreen({ x: 0, y: 0, w: 100, h: 100 }).h / 100 || 1;
    const executionContextId = await worldFor(entry);
    const objectGroup = 'hands-act';
    try {
      const n = await session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
      await session.send('Runtime.callFunctionOn', {
        objectId: n.object.objectId, functionDeclaration: SCROLL_BY_FN, arguments: [{ value: plan.dy / unit }], returnByValue: true,
      });
    } finally {
      await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {});
    }
    const after = await cssRect(backendNodeId, snapshot);
    return after ? toScreen(after) : r;
  }

  async function contains(outer, inner, entry) {
    if (!Number.isSafeInteger(inner)) return false;
    const executionContextId = await worldFor(entry);
    const objectGroup = 'hands-act';
    try {
      const a = await session.send('DOM.resolveNode', { backendNodeId: outer, executionContextId, objectGroup });
      const b = await session.send('DOM.resolveNode', { backendNodeId: inner, executionContextId, objectGroup });
      const r = await session.send('Runtime.callFunctionOn', {
        objectId: a.object.objectId, functionDeclaration: CONTAINS_FN, arguments: [{ objectId: b.object.objectId }], returnByValue: true,
      });
      return r?.result?.value === true;
    } catch (e) {
      // A hit in another document than a frame element's cannot be resolved there: it covers it.
      if (entry?.frameId) return false;
      throw e;
    } finally {
      await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {});
    }
  }

  async function mouseAt({ x, y }) {
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }

  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  /** A CSS point in the viewport (when known), rounded. */
  function cssPoint(x, y, viewport) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ActError('INVALID_REQUEST', 'bad point');
    const p = { x: Math.round(x), y: Math.round(y) };
    const vw = viewport?.w;
    const vh = viewport?.h;
    if (p.x < 0 || p.y < 0 || (Number.isFinite(vw) && p.x >= vw) || (Number.isFinite(vh) && p.y >= vh)) {
      throw new ActError('NO_TARGET', 'point is outside the page');
    }
    return p;
  }

  /**
   * What a press at (x, y) CSS px would reach: the node and its nearest
   * interactive ancestor's role and name, the link it is in, and whether it
   * opens a file chooser. null when nothing is there. No input is sent.
   * @returns {Promise<{backendNodeId:number, role:string, name:string, href:string|null,
   *          target:string|null, fileInput:boolean, tag:string}|null>}
   */
  async function hitTest(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ActError('INVALID_REQUEST', 'bad point');
    let hit;
    try {
      hit = await session.send('DOM.getNodeForLocation', { x: Math.round(x), y: Math.round(y), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false });
    } catch {
      return null;
    }
    const backendNodeId = hit?.backendNodeId;
    if (!Number.isSafeInteger(backendNodeId)) return null;
    const executionContextId = await isolatedWorld(session, ACT_WORLD);
    const objectGroup = 'hands-act';
    try {
      const n = await session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
      const r = await session.send('Runtime.callFunctionOn', { objectId: n.object.objectId, functionDeclaration: HIT_INFO_FN, returnByValue: true });
      const v = r?.result?.value;
      if (!v || typeof v !== 'object') return { backendNodeId, role: 'generic', name: '', href: null, target: null, fileInput: false, tag: '' };
      return {
        backendNodeId,
        role: String(v.role ?? 'generic'),
        name: String(v.name ?? ''),
        href: typeof v.href === 'string' ? v.href : null,
        target: typeof v.target === 'string' ? v.target : null,
        fileInput: v.fileInput === true,
        tag: String(v.tag ?? ''),
      };
    } finally {
      await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {});
    }
  }

  /**
   * hitTest, then refuse a file input (or its label) and a link that the
   * link rules would not follow on their own (§3.2). Without rules every
   * link is refused.
   */
  async function pressCheck(p, { rules, url } = {}, { links = true } = {}) {
    const hit = await hitTest(p.x, p.y);
    if (hit?.fileInput) throw new ActError('NOT_ALLOWED', 'file input');
    if (links && hit?.href && !isInertHref(hit.href)) allowedUrl(hit.href, url, hit.target ?? undefined, rules);
    return hit;
  }

  async function touchAt({ x, y }) {
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, radiusX: 8, radiusY: 8, force: 1, id: 1 }] });
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  const actor = {
    point,
    reveal,
    /** Mouse click on element `i`. @returns {Promise<{x:number,y:number}>} CSS px */
    click: (i, snapshot) => dispatch(async () => {
      const p = await point(i, snapshot);
      await mouseAt(p);
      return p;
    }),
    /** Touch tap on element `i` (apps.json `pointer:"touch"`). */
    tap: (i, snapshot) => dispatch(async () => {
      const p = await point(i, snapshot);
      await touchAt(p);
      return p;
    }),
    /** Click or tap, as the app's `pointer` option says. */
    press: (i, snapshot) => (opts.pointer === 'touch' ? actor.tap(i, snapshot) : actor.click(i, snapshot)),
    /**
     * Focus editable element `i` (DOM.focus, no pointer press: a press on a
     * non-field could click it), select its text, insert `text` (one Input.insertText).
     * Anything that is not a text field fails NOT_ALLOWED with no input sent.
     * WAVE3 §1.4: text with line breaks (up to MAX_TYPE_CHARS_MULTI) only into a
     * multi-line field (else NOT_ALLOWED "That field takes one line."), typed as
     * one Input.insertText per line with Shift+Enter between, so a chat field
     * that sends on Enter never sends.
     */
    type: (i, text, snapshot) => dispatch(async () => {
      if (typeof text !== 'string' || !text) throw new ActError('INVALID_REQUEST', 'bad text');
      const lines = text.replace(/\r\n?/g, '\n').split('\n');
      const multi = lines.length > 1;
      if (text.length > (multi ? MAX_TYPE_CHARS_MULTI : MAX_TYPE_CHARS)) throw new ActError('INVALID_REQUEST', 'bad text');
      const entry = entryOf(snapshot, i);
      const { backendNodeId } = entry;
      const p = await point(i, snapshot);
      const executionContextId = await worldFor(entry);
      const objectGroup = 'hands-act';
      try {
        const n = await session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
        const ed = await session.send('Runtime.callFunctionOn', { objectId: n.object.objectId, functionDeclaration: EDITABLE_FN, returnByValue: true });
        if (ed?.result?.value !== true) throw new ActError('NOT_ALLOWED', 'not a text field');
        if (multi) {
          const ml = await session.send('Runtime.callFunctionOn', { objectId: n.object.objectId, functionDeclaration: MULTILINE_FN, returnByValue: true });
          if (ml?.result?.value !== true) throw new ActError('NOT_ALLOWED', 'That field takes one line.');
        }
        await session.send('DOM.focus', { backendNodeId });
        await session.send('Runtime.callFunctionOn', { objectId: n.object.objectId, functionDeclaration: SELECT_FN, returnByValue: true });
      } finally {
        await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {});
      }
      for (let k = 0; k < lines.length; k++) {
        if (k > 0) {
          await session.send('Input.dispatchKeyEvent', { type: 'keyDown', ...SHIFT_ENTER, text: '\r', unmodifiedText: '\r' });
          await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...SHIFT_ENTER });
        }
        if (lines[k]) await session.send('Input.insertText', { text: lines[k] });
      }
      return p;
    }),
    /** Press one key; only KEY_NAMES. */
    key: (name) => {
      if (!KEY_NAMES.includes(name) || !Object.hasOwn(KEY_DEFS, name)) {
        return Promise.reject(new ActError('INVALID_REQUEST', 'key not allowed'));
      }
      return dispatch(async () => {
        const d = KEY_DEFS[name];
        const base = { key: name, code: d.code, windowsVirtualKeyCode: d.windowsVirtualKeyCode, nativeVirtualKeyCode: d.windowsVirtualKeyCode };
        await session.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(d.text ? { text: d.text, unmodifiedText: d.text } : {}) });
        await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      });
    },
    /**
     * One mouse-wheel step of ±600 px at a point clear of `avoid` rects (CSS px:
     * the glass keyboard, the overlay's cards). Odoo scrolls `.o_content`, not
     * `window`, so a wheel at a point is used rather than window.scrollBy.
     * @param {'up'|'down'} dir
     * @param {{snapshot?:object, avoid?:{x:number,y:number,w:number,h:number}[]}} [o]
     */
    scroll: (dir, { snapshot, avoid = [] } = {}) => {
      if (dir !== 'up' && dir !== 'down') return Promise.reject(new ActError('INVALID_REQUEST', 'bad direction'));
      return dispatch(async () => {
        const p = scrollPoint(snapshot?.viewport, avoid);
        if (!p) throw new ActError('COVERED', 'no clear point to scroll');
        await session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY: dir === 'down' ? SCROLL_DELTA : -SCROLL_DELTA });
        return p;
      });
    },
    // ---- pixel route (WAVE1 §3.2). Points are CSS px in the viewport; the
    // engine maps screenshot px to CSS (Lane B toSpace) and runs the risk
    // check (with hitTest's label) before calling these.

    hitTest,

    /**
     * Mouse click at a CSS point. hitTest first: a file input or a link the
     * link rules would not follow is refused before any input.
     * @param {number} x @param {number} y
     * @param {{button?:'left'|'right'|'middle', count?:1|2, rules?:object, url?:string, viewport?:{w:number,h:number}}} [o]
     * @returns {Promise<{x:number, y:number, hit:object|null}>}
     */
    clickAt: async (x, y, o = {}) => {
      const button = o.button ?? 'left';
      const count = o.count ?? 1;
      if (!CLICK_BUTTONS.includes(button)) throw new ActError('INVALID_REQUEST', 'bad button');
      if (count !== 1 && count !== 2) throw new ActError('INVALID_REQUEST', 'bad click count');
      const p = cssPoint(x, y, o.viewport);
      const hit = await pressCheck(p, o);
      return dispatch(async () => {
        await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none', buttons: 0 });
        for (let i = 1; i <= count; i++) {
          await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button, buttons: BUTTON_BITS[button], clickCount: i });
          await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button, buttons: 0, clickCount: i });
        }
        return { ...p, hit };
      });
    },

    /**
     * Press the left button at the first point, move through the rest
     * (interpolated every DRAG_STEP_PX, DRAG_STEP_MS apart), release at the
     * last. The button is always released, whatever fails.
     * @param {({x:number,y:number}|[number,number])[]} points 2 to 50
     * @param {{rules?:object, url?:string, viewport?:{w:number,h:number}}} [o]
     */
    dragPath: async (points, o = {}) => {
      if (!Array.isArray(points) || points.length < 2 || points.length > MAX_DRAG_POINTS) {
        throw new ActError('INVALID_REQUEST', 'a drag needs 2 to 50 points');
      }
      const ps = points.map((q) => cssPoint(Array.isArray(q) ? q[0] : q?.x, Array.isArray(q) ? q[1] : q?.y, o.viewport));
      const path = [];
      for (let i = 1; i < ps.length; i++) {
        const a = ps[i - 1];
        const b = ps[i];
        const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / DRAG_STEP_PX));
        for (let k = 1; k <= n; k++) path.push({ x: Math.round(a.x + ((b.x - a.x) * k) / n), y: Math.round(a.y + ((b.y - a.y) * k) / n) });
      }
      if (path.length > MAX_DRAG_MOVES) throw new ActError('INVALID_REQUEST', 'drag path too long');
      // Dragging a link does not follow it; a file input still refuses.
      const hit = await pressCheck(ps[0], o, { links: false });
      return dispatch(async () => {
        const p0 = ps[0];
        await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p0.x, y: p0.y, button: 'none', buttons: 0 });
        await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p0.x, y: p0.y, button: 'left', buttons: 1, clickCount: 1 });
        let last = p0;
        try {
          for (const q of path) {
            await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: q.x, y: q.y, button: 'left', buttons: 1 });
            last = q;
            await sleep(DRAG_STEP_MS);
          }
        } finally {
          await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: last.x, y: last.y, button: 'left', buttons: 0, clickCount: 1 });
        }
        return { ...last, hit };
      });
    },

    /**
     * A key combo (`ctrl+z`, `shift+Tab`, `F2`): modifiers ctrl/shift/alt,
     * one allowlisted key (desktop/keys.mjs). super is refused.
     * @param {string} combo
     */
    keyCombo: (combo) => {
      const c = parseCombo(combo);
      if (c.error) return Promise.reject(new ActError('INVALID_REQUEST', c.error));
      const events = cdpKeyEvents(c);
      return dispatch(async () => {
        for (const ev of events) await session.send('Input.dispatchKeyEvent', ev);
        return { combo: [...c.mods, c.key].join('+') };
      });
    },

    /**
     * Insert text into the focused text field (one Input.insertText). Refused
     * on a password field, a cross-origin frame, or when no text field has
     * focus. At most 500 characters, no line breaks or control characters.
     * @param {string} text
     */
    insertText: async (text) => {
      if (typeof text !== 'string' || !text.length || [...text].length > MAX_INSERT_CHARS || INSERT_BAD.test(text)) {
        throw new ActError('INVALID_REQUEST', 'bad text');
      }
      const contextId = await isolatedWorld(session, ACT_WORLD);
      const r = await session.send('Runtime.evaluate', { expression: FOCUS_KIND_EXPR, contextId, returnByValue: true });
      const kind = r?.result?.value;
      if (kind === 'password') throw new ActError('NOT_ALLOWED', 'password field');
      if (kind === 'opaque') throw new ActError('NOT_ALLOWED', 'focus is in another site\'s frame');
      if (kind !== 'editable') throw new ActError('NOT_ALLOWED', 'no text field has focus');
      return dispatch(async () => {
        await session.send('Input.insertText', { text });
        return { chars: [...text].length };
      });
    },

    /**
     * A mouse wheel at a CSS point: dx/dy in CSS px (positive = right/down).
     * @param {number} x @param {number} y @param {number} dx @param {number} dy
     * @param {{viewport?:{w:number,h:number}}} [o]
     */
    scrollAt: async (x, y, dx, dy, o = {}) => {
      if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) throw new ActError('INVALID_REQUEST', 'bad scroll');
      const p = cssPoint(x, y, o.viewport);
      const clamp = (v) => Math.max(-MAX_WHEEL_PX, Math.min(MAX_WHEEL_PX, Math.round(v)));
      return dispatch(async () => {
        await session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: clamp(dx), deltaY: clamp(dy) });
        return p;
      });
    },

    /**
     * Follow a link (§8.5): `'start'` (the app's startUrl), `'back'` (history),
     * or element `i`'s own `href`. The model never supplies a URL. The link is
     * re-checked here with the risk layer's checkLink and must come out `auto`.
     * @param {number|'start'|'back'} link
     * @param {object} snapshot
     * @param {{ctx:object, cdpPort?:number|null}} rules RiskContext (settings, appRules, taint)
     */
    follow: async (link, snapshot, rules) => {
      if (link === 'back') return actor.back(rules);
      let raw;
      let target;
      if (link === 'start') {
        raw = rules?.ctx?.appRules?.startUrl;
      } else {
        const e = entryOf(snapshot, link);
        raw = e.attrs?.href;
        target = e.attrs?.target;
        if (typeof raw !== 'string' || isInertHref(raw)) throw new ActError('NOT_ALLOWED', 'not a link');
      }
      if (typeof raw !== 'string') throw new ActError('NOT_ALLOWED', 'no start url');
      const url = allowedUrl(raw, snapshot?.url, target, rules);
      return dispatch(async () => {
        const r = await session.send('Page.navigate', { url, transitionType: 'link' });
        if (r?.errorText) throw new ActError('NOT_ALLOWED', 'navigation failed');
        return { url };
      });
    },
    /**
     * Open an allowed site (WAVE3 §1.3): `url` comes from reach-tools
     * parseOpenSite (already on the list); it is checked again here with the
     * link rules (off-list, taint, deny paths) and loaded in an act window, so
     * the netgate decides the navigation as for any link.
     * @param {string} url
     * @param {{ctx:object, cdpPort?:number|null}} rules
     */
    openSite: async (url, rules) => {
      if (typeof url !== 'string' || !url) throw new ActError('INVALID_REQUEST', 'bad site');
      const ok = allowedUrl(url, undefined, undefined, rules);
      return dispatch(async () => {
        const r = await session.send('Page.navigate', { url: ok, transitionType: 'typed' });
        if (r?.errorText) throw new ActError('NOT_ALLOWED', 'navigation failed');
        return { url: ok };
      });
    },
    /** History back, if the previous entry passes the same link rules. */
    back: async (rules) => {
      const { currentIndex, entries } = await session.send('Page.getNavigationHistory');
      const prev = Array.isArray(entries) ? entries[currentIndex - 1] : undefined;
      if (!prev) throw new ActError('NO_TARGET', 'no history');
      allowedUrl(prev.url, entries[currentIndex]?.url, undefined, rules);
      return dispatch(async () => {
        await session.send('Page.navigateToHistoryEntry', { entryId: prev.id });
        return { url: prev.url };
      });
    },
    /**
     * Resolves once no new-tab decision is pending (R1-F7): the engine waits on
     * it before the next snapshot, so it never reads or acts on the old tab
     * while the follower decides. `true` when the run followed a new tab.
     * @returns {Promise<boolean>}
     */
    async followSettled() {
      while (follows.size) await Promise.allSettled([...follows]);
      return followedAway;
    },
    /** End the act window (runs.mjs calls this when settle ends). */
    endAct() {
      acting = false;
    },
    /** Hands' recent dispatch windows `[t0, t1]` (epoch ms), oldest first. */
    dispatchWindows: () => windows.map((w) => [...w]),
    /** True when `t` (epoch ms) falls in a dispatch window widened by `slackMs`. */
    isOwnInput: (t, slackMs = 250) => windows.some(([a, b]) => t >= a - slackMs && t <= b + slackMs),
    /** Remove listeners and restore downloads; the page is left as it is. */
    async close() {
      for (const off of offs.splice(0)) off();
      acting = false;
      await session.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
      if (client) await client.send('Browser.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
    },
  };
  return actor;
}

/** The URL to load for a link, or throw NOT_ALLOWED. Needs a RiskContext. */
function allowedUrl(raw, base, target, rules) {
  if (!rules?.ctx) throw new ActError('NOT_ALLOWED', 'no rules');
  const f = checkLink(raw, { base, target, ctx: rules.ctx, cdpPort: rules.cdpPort ?? rules.ctx.cdpPort ?? null });
  if (f.level !== 'auto' || typeof f.url !== 'string') throw new ActError('NOT_ALLOWED', `link ${f.reason}`);
  return f.url;
}

/**
 * How far (panel px, positive = scroll the content up) to move a target whose centre
 * is inside an `avoid` rect, so its centre lands in `band` outside every avoid rect,
 * at the free y nearest to where it is now. null when nothing needs to move, or when
 * no y in the band is free (then it stays where it is).
 * @param {{x:number,y:number,w:number,h:number}} r  target, panel px
 * @param {{x:number,y:number,w:number,h:number}[]} avoid
 * @param {[number, number]} band
 * @returns {{dy:number, y:number}|null}
 */
export function revealShift(r, avoid = [], band = [260, 560]) {
  if (!r) return null;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const hit = (y) => avoid.some((a) => a && cx >= a.x && cx < a.x + a.w && y >= a.y && y < a.y + a.h);
  if (!hit(cy)) return null;
  let best = null;
  for (let y = band[0]; y <= band[1]; y += 4) {
    if (hit(y)) continue;
    if (best === null || Math.abs(y - cy) < Math.abs(best - cy)) best = y;
  }
  if (best === null) return null;
  return { dy: Math.round(cy - best), y: best };
}

/**
 * A wheel point inside the viewport and outside every `avoid` rect: the
 * centre first, then other points down the middle and the sides.
 * @param {{w:number, h:number}|undefined} vp
 * @param {{x:number,y:number,w:number,h:number}[]} avoid
 * @returns {{x:number, y:number}|null}
 */
export function scrollPoint(vp, avoid = []) {
  const w = Number.isFinite(vp?.w) && vp.w > 0 ? vp.w : 540;
  const h = Number.isFinite(vp?.h) && vp.h > 0 ? vp.h : 960;
  const inside = (p, r) => p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h;
  for (const fy of [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9]) {
    for (const fx of [0.5, 0.25, 0.75]) {
      const p = { x: Math.round(w * fx), y: Math.round(h * fy) };
      if (!avoid.some((r) => r && inside(p, r))) return p;
    }
  }
  return null;
}
