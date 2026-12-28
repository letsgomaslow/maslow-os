// The page reader (DESIGN.md §2 Lane 1, §8.6; design/chrome.md §4).
//
// snapshot() reads the AX tree for roles and names and a DOMSnapshot for
// geometry and attributes, keeps the elements inside the viewport and builds
// the element list the model sees. Redaction of secret and sensitive values
// happens HERE, in the CDP layer, before anything can reach a provider.
//
// Read-only on the page: no Input.*, no navigation, no scrolling, no page JS
// in the main world. Metrics and the fallback walker run in an isolated world.

import { safeText } from '../log.mjs';
import { pageText, renderPageText, normText, PAGE_TEXT_DEFAULTS } from './pagetext.mjs';
import { frameDocuments, crossSiteLines, frameOriginMap, FRAME_STYLES, MAX_FRAMES } from './frames.mjs';

export const REDACTED = '[redacted]';
export const MAX_ELEMENTS = 250;
const NAME_MAX = 80;
const VALUE_MAX = 80;
const WORLD = 'hands-read';

/** AX roles that become elements (design/chrome.md §4.1). */
export const ELEMENT_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox', 'radio',
  'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'treeitem',
  'row', 'cell', 'gridcell', 'columnheader', 'heading', 'dialog', 'alertdialog', 'alert', 'status',
]);
/** Of those, the ones dropped when they have no name (structure, not controls). */
const NEEDS_NAME = new Set(['row', 'cell', 'gridcell', 'columnheader', 'heading', 'dialog', 'alertdialog', 'alert', 'status']);
/** Roles whose AX value is worth showing. */
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'listbox']);
const FORM_TAGS = new Set(['input', 'textarea', 'select']);

const SECRET_AUTOCOMPLETE = new Set(['one-time-code', 'current-password', 'new-password']);
const SECRET_IDS = new Set(['totp_token', 'password']);

// ---------------------------------------------------------------- DOMSnapshot

/**
 * Index over one document of a DOMSnapshot.captureSnapshot result: the page
 * (documents[0]) or a same-site frame (frames.mjs), whose frame-relative
 * geometry is moved by the frame's offset into page viewport coordinates.
 * Never reads `nodes.inputValue`: it carries raw password text.
 */
class DomIndex {
  /**
   * @param {object} snap DOMSnapshot.captureSnapshot result
   * @param {number} [scale] layout units per CSS px. Chrome reports DOMSnapshot
   *   bounds, scroll offsets and content size in device px (found live in H21:
   *   2x on the DPR-2 panel), so they are divided by this to get CSS px.
   * @param {number} [docIndex] which document (0 = the page)
   * @param {{x:number, y:number}} [offset] CSS px added to every rect (a frame's content box)
   */
  constructor(snap, scale = 1, docIndex = 0, offset = { x: 0, y: 0 }) {
    this.k = Number.isFinite(scale) && scale > 0 ? scale : 1;
    this.offset = offset;
    const strings = snap?.strings ?? [];
    const doc = snap?.documents?.[docIndex] ?? {};
    const n = doc.nodes ?? {};
    this.s = (i) => (Number.isInteger(i) && i >= 0 ? String(strings[i] ?? '') : '');
    this.doc = doc;
    this.parent = n.parentIndex ?? [];
    this.type = n.nodeType ?? [];
    this.nameIdx = n.nodeName ?? [];
    this.valueIdx = n.nodeValue ?? [];
    this.attrsRaw = n.attributes ?? [];
    this.byBackend = new Map();
    (n.backendNodeId ?? []).forEach((id, i) => this.byBackend.set(id, i));
    this.backend = n.backendNodeId ?? [];
    this.bounds = new Map();
    const L = doc.layout ?? {};
    (L.nodeIndex ?? []).forEach((ni, k) => {
      if (!this.bounds.has(ni)) this.bounds.set(ni, L.bounds?.[k]);
    });
    this.scrollX = (Number(doc.scrollOffsetX ?? 0) || 0) / this.k;
    this.scrollY = (Number(doc.scrollOffsetY ?? 0) || 0) / this.k;
    this.contentHeight = (Number(doc.contentHeight ?? 0) || 0) / this.k;
    this.attrCache = new Map();
    this.children = null;
  }

  get url() { return this.s(this.doc.documentURL); }
  get title() { return this.s(this.doc.title); }
  get size() { return this.parent.length || this.backend.length; }

  tag(i) { return this.s(this.nameIdx[i]).toLowerCase(); }

  /** @returns {Map<string,string>} */
  attrs(i) {
    let m = this.attrCache.get(i);
    if (!m) {
      m = new Map();
      const a = this.attrsRaw[i] ?? [];
      for (let k = 0; k + 1 < a.length; k += 2) m.set(this.s(a[k]).toLowerCase(), this.s(a[k + 1]));
      this.attrCache.set(i, m);
    }
    return m;
  }

  classes(i) {
    return new Set((this.attrs(i).get('class') ?? '').split(/\s+/).filter(Boolean));
  }

  /** Viewport-relative CSS rect (layout bounds are document coordinates). */
  rect(i) {
    const b = this.bounds.get(i);
    if (!b) return null;
    const k = this.k;
    return { x: b[0] / k - this.scrollX + this.offset.x, y: b[1] / k - this.scrollY + this.offset.y, w: b[2] / k, h: b[3] / k };
  }

  *ancestors(i) {
    for (let p = i; p >= 0 && p !== undefined; p = this.parent[p]) {
      yield p;
      if (this.parent[p] === p) break;
    }
  }

  kids(i) {
    if (!this.children) {
      this.children = new Map();
      this.parent.forEach((p, c) => {
        if (p < 0) return;
        if (!this.children.has(p)) this.children.set(p, []);
        this.children.get(p).push(c);
      });
    }
    return this.children.get(i) ?? [];
  }

  /** Concatenated text-node content under i, capped. */
  text(i, max = 200) {
    let out = '';
    const stack = [i];
    while (stack.length && out.length < max) {
      const k = stack.pop();
      if (this.type[k] === 3) out += ' ' + this.s(this.valueIdx[k]);
      const ch = this.kids(k);
      for (let j = ch.length - 1; j >= 0; j--) stack.push(ch[j]);
    }
    return out.replace(/\s+/g, ' ').trim().slice(0, max);
  }

  /** Like text(), but skips the subtrees rooted at the nodes in `skip`. */
  textExcept(i, skip, max = 200) {
    let out = '';
    const stack = [i];
    while (stack.length && out.length < max) {
      const k = stack.pop();
      if (skip.has(k)) continue;
      if (this.type[k] === 3) out += ' ' + this.s(this.valueIdx[k]);
      const ch = this.kids(k);
      for (let j = ch.length - 1; j >= 0; j--) stack.push(ch[j]);
    }
    return out.replace(/\s+/g, ' ').trim().slice(0, max);
  }

  find(pred) {
    const out = [];
    for (let i = 0; i < this.size; i++) if (this.type[i] === 1 && pred(i)) out.push(i);
    return out;
  }
}

// ---------------------------------------------------------------- redaction

/** @param {Iterable<string>|((name: string) => boolean)|undefined} sensitive */
function sensitiveTest(sensitive) {
  if (typeof sensitive === 'function') return sensitive;
  const set = new Set(sensitive ?? []);
  return (name) => set.has(name);
}

/**
 * Why the DOM node `i` is secret, or null (§8.6):
 * - `secret`: password inputs, autocomplete one-time-code / current-password /
 *   new-password / cc-*, `#totp_token`, `#password` (value hidden, label kept);
 * - `field`: inside `div.o_field_widget[name]` or `td.o_data_cell[name]` whose
 *   field is sensitive (value and visible text hidden).
 * @param {DomIndex} dom
 * @param {number} i
 * @param {(name: string) => boolean} isSensitiveField
 * @returns {null|'secret'|'field'}
 */
function secretKind(dom, i, isSensitiveField) {
  if (secretSelf(dom, i)) return 'secret';
  for (const p of dom.ancestors(i)) {
    const field = fieldContainerName(dom, p);
    if (field && isSensitiveField(field)) return 'field';
  }
  return null;
}

/** True when element `i` itself is a `secret` (password input, secret autocomplete, #totp_token, #password). */
function secretSelf(dom, i) {
  if (dom.type[i] !== 1) return false;
  const a = dom.attrs(i);
  if (dom.tag(i) === 'input' && (a.get('type') ?? '').toLowerCase() === 'password') return true;
  const ac = (a.get('autocomplete') ?? '').toLowerCase().split(/\s+/);
  if (ac.some((t) => SECRET_AUTOCOMPLETE.has(t) || t.startsWith('cc-'))) return true;
  return SECRET_IDS.has(a.get('id') ?? '');
}

/** Odoo field container `div.o_field_widget[name]` / `td.o_data_cell[name]`: its field name, else null. */
function fieldContainerName(dom, p) {
  if (dom.type[p] !== 1) return null;
  const t = dom.tag(p);
  if (t !== 'div' && t !== 'td') return null;
  const field = dom.attrs(p).get('name');
  if (!field) return null;
  const cls = dom.classes(p);
  return (t === 'div' && cls.has('o_field_widget')) || (t === 'td' && cls.has('o_data_cell')) ? field : null;
}

/**
 * Sensitive field containers on the page and every node that has one below it.
 * A row, heading or link takes its AX name from all the text under it, so a
 * sensitive cell would leak through its parent's name without this (§8.6).
 * `secrets`: elements that are secret themselves (secretSelf); page text
 * never reads under them either.
 * @returns {{containers:Set<number>, holders:Set<number>, texts:string[], secrets:Set<number>}}
 */
function sensitiveLayout(dom, isSensitiveField) {
  const containers = new Set();
  const holders = new Set();
  const texts = [];
  const secrets = new Set();
  for (let i = 0; i < dom.size; i++) {
    if (secretSelf(dom, i)) secrets.add(i);
    const f = fieldContainerName(dom, i);
    if (!f || !isSensitiveField(f)) continue;
    containers.add(i);
    const t = dom.text(i, 200).replace(/\s+/g, '');
    if (t) texts.push(t);
  }
  for (const c of containers) {
    for (let p = dom.parent[c]; p !== undefined && p >= 0 && !holders.has(p); p = dom.parent[p]) {
      holders.add(p);
      if (dom.parent[p] === p) break;
    }
  }
  return { containers, holders, texts, secrets };
}

/** Roles whose AX name is built from their content (so it can carry a child's text). */
const NAME_FROM_CONTENT = new Set(['row', 'cell', 'gridcell', 'columnheader', 'heading', 'link', 'button', 'tab',
  'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'status', 'alert', 'switch', 'checkbox', 'radio']);

// ---------------------------------------------------------------- AX helpers

const axVal = (v) => (v && typeof v === 'object' ? v.value : undefined);

function axState(node) {
  const st = {};
  for (const p of node.properties ?? []) {
    const v = axVal(p.value);
    switch (p.name) {
      case 'disabled': if (v === true || v === 'true') st.disabled = true; break;
      case 'checked': st.checked = v === 'mixed' ? 'mixed' : v === true || v === 'true'; break;
      case 'expanded': st.expanded = v === true || v === 'true'; break;
      case 'required': if (v === true || v === 'true') st.required = true; break;
      case 'invalid': if (v && v !== 'false') st.invalid = true; break;
      case 'selected': if (v === true || v === 'true') st.selected = true; break;
      case 'multiline': if (v === true || v === 'true') st.multiline = true; break;
      default:
    }
  }
  return st;
}

/** AX nodes in tree order (DFS from the roots), falling back to array order. */
function axOrder(nodes) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const seen = new Set();
  const out = [];
  const roots = nodes.filter((n) => !n.parentId || !byId.has(n.parentId));
  const stack = [...roots].reverse();
  while (stack.length) {
    const n = stack.pop();
    if (!n || seen.has(n.nodeId)) continue;
    seen.add(n.nodeId);
    out.push(n);
    const kids = (n.childIds ?? []).map((id) => byId.get(id)).filter(Boolean);
    for (let j = kids.length - 1; j >= 0; j--) stack.push(kids[j]);
  }
  for (const n of nodes) if (!seen.has(n.nodeId)) out.push(n);
  return out;
}

const intersects = (r, w, h) => r && r.w > 0 && r.h > 0 && r.x < w && r.y < h && r.x + r.w > 0 && r.y + r.h > 0;

function absUrl(href, base) {
  if (!href) return undefined;
  try {
    return new URL(href, base).href;
  } catch {
    return undefined;
  }
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return 'null';
  }
}

/** Attributes kept in `_index` (never sent to the model). */
function indexAttrs(dom, i, base, kind, sens) {
  const a = dom.attrs(i);
  const tag = dom.tag(i);
  const out = { tag };
  const put = (k, v, max = 200) => {
    if (v !== undefined && v !== '') out[k] = String(v).slice(0, max);
  };
  put('type', a.get('type')?.toLowerCase(), 32);
  put('name', a.get('name'), 100);
  put('class', a.get('class'));
  put('href', absUrl(a.get('href'), base), 2048);
  put('target', a.get('target'), 32);
  put('ariaLabel', a.get('aria-label') && safeText(a.get('aria-label'), NAME_MAX));
  // WAVE3 §1.4: a contenteditable field takes line breaks.
  const ce = a.get('contenteditable');
  if (ce !== undefined && ce.toLowerCase() !== 'false') out.editable = true;
  // The nearest form decides what a click submits; a button's formmethod/formaction wins.
  let formMethod = a.get('formmethod');
  let formAction = a.get('formaction');
  let inModal = false;
  for (const p of dom.ancestors(i)) {
    if (dom.type[p] !== 1) continue;
    const pt = dom.tag(p);
    const pa = dom.attrs(p);
    if (pt === 'form') {
      formMethod ??= pa.get('method') ?? 'get';
      formAction ??= pa.get('action');
    }
    if (dom.classes(p).has('modal') || pa.get('role') === 'dialog' || pt === 'dialog') inModal = true;
  }
  if (formMethod !== undefined) out.formMethod = formMethod.toLowerCase() === 'post' ? 'post' : 'get';
  put('formAction', absUrl(formAction, base), 2048);
  if (inModal) out.inModal = true;
  if (!kind) put('text', safeText(sens?.holders.has(i) ? dom.textExcept(i, sens.containers, 120) : dom.text(i, 120), 40));
  return out;
}

/** Odoo breadcrumb (`.o_breadcrumb`), items joined with " › ". */
function breadcrumbOf(dom) {
  const [root] = dom.find((i) => dom.classes(i).has('o_breadcrumb'));
  if (root === undefined) return undefined;
  const items = [];
  const stack = [root];
  while (stack.length) {
    const k = stack.pop();
    const cls = dom.type[k] === 1 ? dom.classes(k) : null;
    if (cls && (cls.has('breadcrumb-item') || cls.has('o_last_breadcrumb_item'))) {
      const t = dom.text(k, 60);
      if (t) items.push(t);
      continue;
    }
    const ch = dom.kids(k);
    for (let j = ch.length - 1; j >= 0; j--) stack.push(ch[j]);
  }
  const text = items.length ? items.join(' › ') : dom.text(root, 120);
  return text ? safeText(text, 120) : undefined;
}

// ---------------------------------------------------------------- CDP reads

const enabled = new WeakSet();
/** session → Map<"frameId|loaderId|world", contextId>. */
const worlds = new WeakMap();

/**
 * Hands' isolated world in the main frame (or, with `frameId`, in that
 * same-site child frame: WAVE3 §1.2), so the page's own JS cannot
 * override what Hands reads. One world per document and world name is created
 * and reused: Chrome keeps every isolated world until the frame navigates, and
 * Odoo is a single-page app whose document lives for hours. The loaderId in the
 * key means a new document (even in a new renderer process, where context ids
 * can repeat) always gets a new world.
 * @param {{send: Function}} session
 * @param {string} [worldName]
 * @param {string} [frameId] a child frame; throws when it is gone
 * @returns {Promise<number>} execution context id
 */
export async function isolatedWorld(session, worldName = WORLD, frameId = undefined) {
  let cache = worlds.get(session);
  if (!cache) worlds.set(session, (cache = new Map()));
  const { frameTree } = await session.send('Page.getFrameTree');
  const frame = frameId ? findFrame(frameTree, frameId) : frameTree.frame;
  if (!frame) throw new Error('frame is gone');
  const key = `${frame.id}|${frame.loaderId ?? ''}|${worldName}`;
  if (cache.has(key)) return cache.get(key);
  const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId: frame.id, worldName });
  cache.set(key, executionContextId);
  return executionContextId;
}

function findFrame(tree, id) {
  const stack = tree ? [tree] : [];
  while (stack.length) {
    const n = stack.pop();
    if (n?.frame?.id === id) return n.frame;
    stack.push(...(n?.childFrames ?? []));
  }
  return null;
}

/**
 * Drop the cached isolated worlds of a session (after a failed evaluate, or at
 * run end).
 * @param {object} session
 */
export function forgetWorlds(session) {
  worlds.delete(session);
}

/**
 * Run end: stop Chrome maintaining the accessibility tree for this session and
 * forget its worlds. Errors are ignored (the target may be gone).
 * @param {{send: Function}} session
 */
export async function releaseSession(session) {
  forgetWorlds(session);
  if (enabled.has(session)) {
    enabled.delete(session);
    await session.send('Accessibility.disable').catch(() => {});
  }
}

/**
 * Evaluate in Hands' isolated world (the cached one unless `contextId` is
 * given). A cached world that has gone away is recreated once.
 * @param {{send: Function}} session
 * @param {string} expression
 * @param {{contextId?: number, returnByValue?: boolean, objectGroup?: string}} [opts]
 */
export async function isolatedEval(session, expression, { contextId, returnByValue = true, objectGroup } = {}) {
  let res;
  if (contextId !== undefined) {
    res = await session.send('Runtime.evaluate', { expression, contextId, returnByValue, objectGroup });
  } else {
    try {
      res = await session.send('Runtime.evaluate', { expression, contextId: await isolatedWorld(session), returnByValue, objectGroup });
    } catch {
      forgetWorlds(session);
      res = await session.send('Runtime.evaluate', { expression, contextId: await isolatedWorld(session), returnByValue, objectGroup });
    }
  }
  if (res.exceptionDetails) throw new Error('isolated evaluate failed');
  return res.result;
}

const METRICS_EXPR = `({iw: innerWidth, ih: innerHeight, ow: outerWidth, oh: outerHeight,
  dpr: devicePixelRatio, vx: visualViewport ? visualViewport.offsetLeft : 0,
  vy: visualViewport ? visualViewport.offsetTop : 0, vs: visualViewport ? visualViewport.scale : 1,
  sx: scrollX, sy: scrollY})`;

/**
 * Window metrics for coords.mjs: `{iw, ih, ow, oh, dpr, vx, vy, vs, sx, sy}`.
 * @param {{send: Function}} session
 * @param {{contextId?: number}} [opts]
 */
export async function readMetrics(session, { contextId } = {}) {
  const r = await isolatedEval(session, METRICS_EXPR, { contextId });
  const m = r?.value ?? {};
  const n = (v, d) => (Number.isFinite(v) ? v : d);
  return { iw: n(m.iw, 0), ih: n(m.ih, 0), ow: n(m.ow, 0), oh: n(m.oh, 0), dpr: n(m.dpr, 1), vx: n(m.vx, 0), vy: n(m.vy, 0), vs: n(m.vs, 1), sx: n(m.sx, 0), sy: n(m.sy, 0) };
}

/**
 * @typedef {[number, string, string, object]} Element
 * @typedef {{url:string, origin:string, title:string,
 *            viewport:{w:number, h:number, scrollY:number, moreBelow:boolean},
 *            canvas:boolean, login:boolean, elements:Element[], breadcrumb?:string,
 *            text:string, textMore:number, frames:{frameId:string, origin:string}[], frameNotes:string[],
 *            _index:Map<number, {backendNodeId:number, rect:{x:number,y:number,w:number,h:number}, attrs:object, frameId?:string}>,
 *            frame:{targetId:string, sessionId:string, metrics:object}}} Snapshot
 */

/**
 * The name of an element with a sensitive field below it: rebuilt from its
 * other text when the name comes from content, else kept unless it carries a
 * sensitive value.
 */
function holderName(dom, di, role, name, sens) {
  if (NAME_FROM_CONTENT.has(role)) {
    // Always rebuilt: Chrome also folds embedded control values into such names,
    // and those never appear as DOM text to compare against.
    const rest = safeText(dom.textExcept(di, sens.containers, 120), NAME_MAX - REDACTED.length - 1);
    return rest ? `${rest} ${REDACTED}` : REDACTED;
  }
  const squashed = name.replace(/\s+/g, '');
  return sens.texts.some((t) => squashed.includes(t)) ? REDACTED : name;
}

/**
 * Elements of one document (the page or a same-site frame) into `out`.
 * `sens` is that document's sensitiveLayout; `clip` (frames only) is the
 * frame's visible box in page viewport px.
 */
function collectElements(dom, axNodes, { w, h, viewportOnly, maxElements, isSensitiveField, sens, url, frameId, clip }, out) {
  for (const node of axOrder(axNodes ?? [])) {
    if (node.ignored) continue;
    const role = String(axVal(node.role) ?? '').toLowerCase();
    if (!ELEMENT_ROLES.has(role)) continue;
    const backendNodeId = node.backendDOMNodeId;
    if (backendNodeId === undefined || out.used.has(backendNodeId)) continue;
    const di = dom.byBackend.get(backendNodeId);
    if (di === undefined) continue;
    const rect = dom.rect(di);
    if (!rect || rect.w <= 0 || rect.h <= 0) continue;
    if (viewportOnly && (!intersects(rect, w, h) || (clip && !overlaps(rect, clip)))) {
      if (!clip && rect.y >= h) out.moreBelow = true;
      continue;
    }
    const kind = secretKind(dom, di, isSensitiveField);
    const formControl = FORM_TAGS.has(dom.tag(di)) || VALUE_ROLES.has(role);
    // A sensitive Odoo cell's AX name is its content, so it goes too; a form
    // control's name comes from its label and stays.
    let name = safeText(axVal(node.name) ?? '', NAME_MAX);
    if (kind && !formControl && name) name = REDACTED;
    else if (name && sens.holders.has(di)) name = holderName(dom, di, role, name, sens);
    if (!name && NEEDS_NAME.has(role)) continue;
    if (out.elements.length >= maxElements) {
      out.moreBelow = true;
      out.full = true;
      break;
    }
    const state = axState(node);
    const raw = axVal(node.value);
    if (kind && (formControl || (raw !== undefined && raw !== ''))) state.value = REDACTED;
    else if (VALUE_ROLES.has(role) && raw !== undefined && raw !== '') state.value = safeText(raw, VALUE_MAX);
    out.used.add(backendNodeId);
    const i = out.elements.length + 1;
    out.elements.push([i, role, name, state]);
    const entry = { backendNodeId, rect, attrs: indexAttrs(dom, di, url, kind, sens) };
    if (frameId) entry.frameId = frameId;
    out.index.set(i, entry);
  }
}

const overlaps = (r, c) => r.x < c.x + c.w && r.y < c.y + c.h && r.x + r.w > c.x && r.y + r.h > c.y;

/**
 * backendNodeIds whose text must never be read: sensitive containers, secret
 * elements (secretSelf: a span#totp_token, a link#password), and all below them.
 */
function hiddenBackends(dom, sens, into) {
  for (const c of [...sens.containers, ...sens.secrets]) {
    const stack = [c];
    while (stack.length) {
      const k = stack.pop();
      const id = dom.backend[k];
      if (id !== undefined) into.add(id);
      stack.push(...dom.kids(k));
    }
  }
}

/**
 * Build a Snapshot from raw CDP results. Pure, so tests feed fixtures.
 * `rect` in `_index` is viewport-relative CSS px of the main frame; elements
 * of a same-site frame (WAVE3 §1.2) continue the numbering, carry `frameId`
 * in `_index`, and their rects are already moved into page viewport px.
 *
 * Wave 3 (§1.1): `snap.text` is the page's words within `pageTextTokens`
 * (`snap.textMore` the words left out), never on a login page; `snap.frames`
 * lists the frames read, `snap.frameNotes` one line per cross-site frame.
 * @param {{ax: {nodes: object[]}, dom: object, metrics: object, session?: {id?: string, targetId?: string},
 *          frames?: {index:number, origin:string, frameId:string, offset:{x:number,y:number},
 *                    clip:{x:number,y:number,w:number,h:number}, ax:{nodes:object[]}|null}[],
 *          frameNotes?: string[]}} raw
 * @param {{viewportOnly?: boolean, sensitive?: Iterable<string>|((name: string) => boolean), maxElements?: number,
 *          pageTextTokens?: number}} [opts]
 * @returns {Snapshot}
 */
export function buildSnapshot({ ax, dom: domSnap, metrics, session = {}, frames = [], frameNotes = [] },
  { viewportOnly = true, sensitive, maxElements = MAX_ELEMENTS, pageTextTokens = PAGE_TEXT_DEFAULTS.kiosk } = {}) {
  const dom = new DomIndex(domSnap, metrics.layoutScale);
  const isSensitiveField = sensitiveTest(sensitive);
  const w = metrics.iw || 0;
  const h = metrics.ih || 0;
  const url = dom.url;
  const out = { elements: [], index: new Map(), used: new Set(), moreBelow: dom.contentHeight > dom.scrollY + h + 1, full: false };
  const common = { w, h, viewportOnly, maxElements, isSensitiveField };
  const sens = sensitiveLayout(dom, isSensitiveField);
  collectElements(dom, ax?.nodes, { ...common, sens, url }, out);

  // Text is read only from documents Hands decided to read (the page and the
  // same-site frames below, login frames left out): any AX node whose DOM node
  // is in none of them (a cross-site or uncounted frame that Chrome put in the
  // page's tree) is not read, nor anything under it (R1-F3).
  const hidden = new Set();
  hiddenBackends(dom, sens, hidden);
  const doms = [dom];
  const textDoms = [dom];
  const textTrees = [ax?.nodes ?? []];
  const read = [];
  for (const f of Array.isArray(frames) ? frames : []) {
    if (!f?.ax?.nodes) continue;
    const fdom = new DomIndex(domSnap, metrics.layoutScale, f.index, f.offset);
    // The hidden set is worked out for every frame read, even once the element
    // list is full (R1-F1).
    const fsens = sensitiveLayout(fdom, isSensitiveField);
    hiddenBackends(fdom, fsens, hidden);
    const flogin = isLogin(fdom);
    read.push(flogin ? { frameId: f.frameId, origin: f.origin, login: true } : { frameId: f.frameId, origin: f.origin });
    if (!out.full) collectElements(fdom, f.ax.nodes, { ...common, sens: fsens, url: fdom.url, frameId: f.frameId, clip: f.clip }, out);
    doms.push(fdom);
    // A login page in a frame gets no page text, as on the page (R1-F4).
    if (flogin) continue;
    textDoms.push(fdom);
    textTrees.push(f.ax.nodes);
  }

  const login = isLogin(dom);
  const area = w * h;
  const canvas = area > 0 && dom.find((i) => dom.tag(i) === 'canvas').some((i) => {
    const r = dom.rect(i);
    if (!r) return false;
    const ix = Math.max(0, Math.min(r.x + r.w, w) - Math.max(r.x, 0));
    const iy = Math.max(0, Math.min(r.y + r.h, h) - Math.max(r.y, 0));
    return ix * iy >= area / 2;
  });

  const snap = {
    url,
    origin: originOf(url),
    title: safeText(dom.title, 120),
    viewport: { w, h, scrollY: Math.round(dom.scrollY), moreBelow: out.moreBelow },
    canvas,
    login,
    elements: out.elements,
    text: '',
    textMore: 0,
    frames: read,
    frameNotes: (Array.isArray(frameNotes) ? frameNotes : []).filter((l) => typeof l === 'string').slice(0, 4),
    _index: out.index,
    frame: { targetId: session.targetId ?? '', sessionId: session.id ?? '', metrics },
  };
  const crumb = breadcrumbOf(dom);
  if (crumb) snap.breadcrumb = crumb;
  if (!login && pageTextTokens > 0) {
    const pt = pageText(mergeTrees(textTrees), {
      budgetTokens: pageTextTokens,
      exclude: new Set(out.elements.map((e) => normText(e[2])).filter(Boolean)),
      viewport: { h, rectOf: (id) => rectOfBackend(doms, id) },
      hidden: (id) => hidden.has(id) || !textDoms.some((d) => d.byBackend.has(id)),
    });
    snap.text = pt.text;
    snap.textMore = pt.more;
  }
  return snap;
}

/** An Odoo login page: body.o_web_login. */
function isLogin(dom) {
  const body = dom.find((i) => dom.tag(i) === 'body')[0];
  return body !== undefined && dom.classes(body).has('o_web_login');
}

function rectOfBackend(doms, id) {
  for (const d of doms) {
    const i = d.byBackend.get(id);
    if (i !== undefined) return d.rect(i);
  }
  return null;
}

/** AX trees of the page and its frames as one node list, ids made unique per tree. */
function mergeTrees(trees) {
  if (trees.length === 1) return trees[0];
  const out = [];
  trees.forEach((nodes, t) => {
    const id = (x) => (x === undefined ? undefined : `${t}:${x}`);
    for (const n of nodes) out.push({ ...n, nodeId: id(n.nodeId), parentId: id(n.parentId), childIds: (n.childIds ?? []).map(id) });
  });
  return out;
}

/**
 * DOMSnapshot layout units per CSS px, from Page.getLayoutMetrics (device px
 * layoutViewport over CSS cssLayoutViewport). 1 when unknown.
 * @param {object|null} lm
 */
export function layoutScale(lm) {
  const dev = Number(lm?.layoutViewport?.clientWidth);
  const css = Number(lm?.cssLayoutViewport?.clientWidth);
  if (!(dev > 0) || !(css > 0)) return 1;
  const k = dev / css;
  return k >= 0.25 && k <= 8 ? Math.round(k * 1000) / 1000 : 1;
}

/**
 * Read the page into a Snapshot (§1 step 2). Redacts per §8.6 before returning.
 * Wave 3: `opts.pageTextTokens` (default 1500, the kiosk budget; the engine
 * passes the profile's) and `opts.frames` (default true: same-site frames are
 * read, cross-site frames get one line each).
 * @param {{id?: string, targetId?: string, send: Function}} session
 * @param {{viewportOnly?: boolean, sensitive?: Iterable<string>|((name: string) => boolean), maxElements?: number,
 *          pageTextTokens?: number, frames?: boolean, maxFrames?: number}} [opts]
 * @returns {Promise<Snapshot>}
 */
export async function snapshot(session, opts = {}) {
  if (!enabled.has(session)) {
    await session.send('Accessibility.enable');
    enabled.add(session);
  }
  const wantFrames = opts.frames !== false;
  const [ax, dom, metrics, layout, tree] = await Promise.all([
    session.send('Accessibility.getFullAXTree', {}),
    session.send('DOMSnapshot.captureSnapshot', { computedStyles: wantFrames ? [...FRAME_STYLES] : [] }),
    readMetrics(session),
    Promise.resolve().then(() => session.send('Page.getLayoutMetrics')).catch(() => null),
    wantFrames ? Promise.resolve().then(() => session.send('Page.getFrameTree')).catch(() => null) : null,
  ]);
  const scale = layoutScale(layout);
  let frames = [];
  let frameNotes = [];
  if (wantFrames) {
    const pageOrigin = originOf(String(dom?.strings?.[dom?.documents?.[0]?.documentURL] ?? ''));
    const frameTree = tree?.frameTree ?? null;
    const docs = frameDocuments(dom, { pageOrigin, scale, maxFrames: opts.maxFrames ?? MAX_FRAMES, frameOrigins: frameOriginMap(frameTree) });
    for (const f of docs) {
      // A frame whose AX tree cannot be read is left out (its elements are not listed).
      const fax = f.frameId ? await session.send('Accessibility.getFullAXTree', { frameId: f.frameId }).catch(() => null) : null;
      frames.push({ ...f, ax: fax });
    }
    frameNotes = crossSiteLines(frameTree, pageOrigin);
  }
  return buildSnapshot({ ax, dom, metrics: scale === 1 ? metrics : { ...metrics, layoutScale: scale }, session, frames, frameNotes }, opts);
}

// ---------------------------------------------------------------- render

function stateText(st) {
  const parts = [];
  if (st.value !== undefined) parts.push(`value=${JSON.stringify(st.value)}`);
  if (st.checked !== undefined) parts.push(st.checked === 'mixed' ? 'mixed' : st.checked ? 'checked' : 'unchecked');
  if (st.expanded !== undefined) parts.push(st.expanded ? 'expanded' : 'collapsed');
  for (const k of ['multiline', 'selected', 'disabled', 'required', 'invalid']) if (st[k]) parts.push(k);
  return parts.join(' ');
}

/**
 * The element list as compact text for the model (`_index` and `frame` are
 * never included). The caller wraps it as page data (prompt.mjs).
 * @param {Snapshot} snap
 * @returns {string}
 */
export function render(snap) {
  let where = snap.origin;
  try {
    const u = new URL(snap.url);
    where = u.origin + u.pathname;
  } catch { /* keep origin */ }
  const lines = [`page: ${JSON.stringify(snap.title)} ${where}`];
  const v = snap.viewport;
  const flags = [snap.login && 'login page', snap.canvas && 'canvas'].filter(Boolean);
  lines.push(`viewport: ${v.w}x${v.h} scrollY=${v.scrollY}${v.moreBelow ? ' more below' : ''}${flags.length ? ' ' + flags.join(' ') : ''}`);
  if (snap.breadcrumb) lines.push(`breadcrumb: ${snap.breadcrumb}`);
  for (const [i, role, name, st] of snap.elements) {
    const s = stateText(st);
    lines.push(`[${i}] ${role} ${JSON.stringify(name)}${s ? ' ' + s : ''}`);
  }
  for (const note of snap.frameNotes ?? []) lines.push(note);
  const pt = renderPageText({ text: snap.text ?? '', more: snap.textMore ?? 0 });
  if (pt) lines.push(pt);
  return lines.join('\n');
}

/**
 * Rough token count (≈4 chars per token), for the probe and budgets.
 * @param {string} text
 */
export function estimateTokens(text) {
  return Math.ceil(String(text).length / 4);
}

// ---------------------------------------------------------------- fallback

/**
 * Runs in the isolated world. Decides secrecy BEFORE touching `.value`, so a
 * redacted input's value is never read into the result.
 */
const WALKER = String.raw`(({sensitive, max}) => {
  const SEL = 'a[href],button,input,select,textarea,summary,[role],[tabindex],[contenteditable=""],[contenteditable=true]';
  const iw = innerWidth, ih = innerHeight;
  const sens = new Set(sensitive);
  const secretKind = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'password') return 'secret';
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    if (ac.some((t) => t === 'one-time-code' || t === 'current-password' || t === 'new-password' || t.startsWith('cc-'))) return 'secret';
    if (el.id === 'totp_token' || el.id === 'password') return 'secret';
    for (let p = el; p && p.nodeType === 1; p = p.parentElement) {
      const t = p.tagName.toLowerCase();
      const n = p.getAttribute('name');
      if (n && ((t === 'div' && p.classList.contains('o_field_widget')) || (t === 'td' && p.classList.contains('o_data_cell'))) && sens.has(n)) return 'field';
    }
    return null;
  };
  const FIELD_SEL = 'div.o_field_widget[name],td.o_data_cell[name]';
  const isSens = (n) => sens.has(n.getAttribute('name'));
  // Text of el without any sensitive field below it (a row's innerText would carry the cell).
  const cleanText = (el) => {
    const hidden = [...el.querySelectorAll(FIELD_SEL)].filter(isSens);
    if (!hidden.length) return el.innerText || '';
    const copy = el.cloneNode(true);
    for (const n of [...copy.querySelectorAll(FIELD_SEL)].filter(isSens)) n.remove();
    const rest = (copy.textContent || '').replace(/\s+/g, ' ').trim();
    return rest ? rest + ' [redacted]' : '[redacted]';
  };
  const implicit = (el) => {
    const t = el.tagName.toLowerCase();
    const ty = (el.getAttribute('type') || 'text').toLowerCase();
    if (t === 'a') return 'link';
    if (t === 'button' || t === 'summary') return 'button';
    if (t === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (t === 'textarea') return 'textbox';
    if (t === 'input') {
      if (ty === 'checkbox') return 'checkbox';
      if (ty === 'radio') return 'radio';
      if (['button', 'submit', 'reset', 'image'].includes(ty)) return 'button';
      if (ty === 'search') return 'searchbox';
      if (ty === 'number') return 'spinbutton';
      if (ty === 'range') return 'slider';
      return 'textbox';
    }
    return 'generic';
  };
  const labelOf = (el) => {
    if (el.labels && el.labels.length) return el.labels[0].innerText;
    const by = el.getAttribute('aria-labelledby');
    if (by) { const l = document.getElementById(by.split(/\s+/)[0]); if (l) return l.innerText; }
    return '';
  };
  const out = [], nodes = [];
  for (const el of document.querySelectorAll(SEL)) {
    if (out.length >= max) break;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.right <= 0 || r.top >= ih || r.left >= iw) continue;
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute('role') || implicit(el)).toLowerCase();
    const kind = secretKind(el);
    const control = tag === 'input' || tag === 'textarea' || tag === 'select';
    let name = el.getAttribute('aria-label') || labelOf(el) || '';
    if (!name && !control) name = kind ? '[redacted]' : cleanText(el);
    if (!name) name = el.getAttribute('placeholder') || el.getAttribute('title') || '';
    if (kind && !control && name) name = '[redacted]';
    const st = {};
    if (kind && control) st.value = '[redacted]';
    else if (control && tag !== 'select' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file'].includes(el.type)) { if (el.value) st.value = String(el.value).slice(0, 200); }
    else if (tag === 'select' && el.selectedOptions && el.selectedOptions[0]) st.value = el.selectedOptions[0].text.slice(0, 200);
    if (el.disabled) st.disabled = true;
    if (el.type === 'checkbox' || el.type === 'radio') st.checked = !!el.checked;
    if (el.required) st.required = true;
    const form = el.form || el.closest('form');
    const a = { tag, type: el.getAttribute('type') || undefined, name: el.getAttribute('name') || undefined,
      class: (el.getAttribute('class') || '').slice(0, 200) || undefined, href: tag === 'a' ? el.href : undefined,
      target: el.getAttribute('target') || undefined,
      formMethod: el.getAttribute('formmethod') || (form ? (form.getAttribute('method') || 'get') : undefined),
      formAction: el.getAttribute('formaction') ? el.formAction : form && form.getAttribute('action') ? form.action : undefined,
      inModal: el.closest('.modal,[role=dialog],dialog') ? true : undefined,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      text: kind ? undefined : cleanText(el).slice(0, 60) };
    nodes.push(el);
    out.push({ role, name: String(name).slice(0, 200), st, kind, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, a });
  }
  globalThis.__handsWalk = nodes;
  return { items: out, url: location.href, title: document.title, iw, ih, sy: scrollY,
    moreBelow: document.documentElement.scrollHeight > scrollY + ih + 1,
    login: !!(document.body && document.body.classList.contains('o_web_login')) };
})`;

const FIELD_NAMES_EXPR = `[...new Set([...document.querySelectorAll('div.o_field_widget[name],td.o_data_cell[name]')]
  .map((n) => n.getAttribute('name')))].slice(0, 2000)`;

/**
 * Fallback reader for pages where the AX tree is empty or useless: an
 * isolated-world walker returning the same Snapshot shape. backendNodeIds
 * come from DOM.describeNode on the walked nodes.
 * @param {{id?: string, targetId?: string, send: Function}} session
 * @param {{sensitive?: Iterable<string>|((name: string) => boolean), maxElements?: number}} [opts]
 * @returns {Promise<Snapshot>}
 */
export async function fallbackWalk(session, { sensitive = [], maxElements = 200 } = {}) {
  const group = 'hands-walk';
  const contextId = await isolatedWorld(session);
  let names;
  if (typeof sensitive === 'function') {
    // A predicate cannot cross into the page: list the field names there, test them here.
    const found = (await isolatedEval(session, FIELD_NAMES_EXPR, { contextId }))?.value;
    names = (Array.isArray(found) ? found : []).filter((n) => typeof n === 'string' && sensitive(n));
  } else {
    names = [...(sensitive ?? [])].filter((n) => typeof n === 'string');
  }
  const args = JSON.stringify({ sensitive: names, max: maxElements });
  const data = (await isolatedEval(session, `${WALKER}(${args})`, { contextId }))?.value ?? {};
  const ref = await isolatedEval(session, 'globalThis.__handsWalk', { contextId, returnByValue: false, objectGroup: group });
  const ids = [];
  try {
    if (ref?.objectId) {
      const { result = [] } = await session.send('Runtime.getProperties', { objectId: ref.objectId, ownProperties: true });
      for (const p of result) {
        if (!/^\d+$/.test(p.name) || !p.value?.objectId) continue;
        const { node } = await session.send('DOM.describeNode', { objectId: p.value.objectId });
        ids[Number(p.name)] = node?.backendNodeId;
      }
    }
  } finally {
    await session.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => {});
    await isolatedEval(session, 'delete globalThis.__handsWalk', { contextId }).catch(() => {});
  }
  const metrics = await readMetrics(session, { contextId });
  const elements = [];
  const index = new Map();
  (data.items ?? []).forEach((it, k) => {
    const backendNodeId = ids[k];
    if (backendNodeId === undefined) return;
    const st = { ...it.st };
    if (it.kind) {
      // Belt and braces: the walker already refused to read these.
      if ('value' in st || FORM_TAGS.has(it.a?.tag)) st.value = REDACTED;
    } else if (st.value !== undefined) {
      st.value = safeText(st.value, VALUE_MAX);
    }
    let name = safeText(it.name, NAME_MAX);
    if (it.kind && !FORM_TAGS.has(it.a?.tag) && name) name = REDACTED;
    const i = elements.length + 1;
    elements.push([i, String(it.role).slice(0, 32), name, st]);
    const a = Object.fromEntries(Object.entries(it.a ?? {}).filter(([, v]) => v !== undefined && v !== ''));
    if (a.formMethod) a.formMethod = String(a.formMethod).toLowerCase() === 'post' ? 'post' : 'get';
    if (a.text) a.text = safeText(a.text, 40);
    if (a.ariaLabel) a.ariaLabel = safeText(a.ariaLabel, NAME_MAX);
    index.set(i, { backendNodeId, rect: it.rect, attrs: a });
  });
  const url = String(data.url ?? '');
  return {
    url,
    origin: originOf(url),
    title: safeText(data.title ?? '', 120),
    viewport: { w: data.iw ?? metrics.iw, h: data.ih ?? metrics.ih, scrollY: Math.round(data.sy ?? 0), moreBelow: !!data.moreBelow },
    canvas: false,
    login: !!data.login,
    elements,
    text: '',
    textMore: 0,
    frames: [],
    frameNotes: [],
    _index: index,
    frame: { targetId: session.targetId ?? '', sessionId: session.id ?? '', metrics },
  };
}

// ---------------------------------------------------------------- screenshot

/**
 * JPEG of the viewport at half scale, base64. Refused (throws `{code:'NOT_ALLOWED'}`)
 * when `origin` is an ERP origin or unknown, when `erpOrigins` is not given, or
 * when the tab's live origin is no longer `origin` (a navigation raced the
 * caller): ERP pages never leave as pixels (§8.6).
 *
 * Wave 1 options (WAVE1-FULL-PRODUCT.md §2.2; defaults keep the old call):
 * `format` 'jpeg'|'png' (default jpeg), `quality` 1–100 for jpeg (default 60),
 * `scale` the CDP clip scale (default 0.5), and `clip` {x,y,w,h} in CSS px,
 * which replaces the viewport clip.
 * @param {{send: Function}} session
 * @param {{origin: string, erpOrigins: Iterable<string>, viewport?: {w:number, h:number},
 *          format?: 'jpeg'|'png', quality?: number, scale?: number,
 *          clip?: {x:number, y:number, w:number, h:number}}} opts
 * @returns {Promise<string>}
 */
export async function screenshot(session, { origin, erpOrigins, viewport, format = 'jpeg', quality = 60, scale = 0.5, clip } = {}) {
  const refuse = () => {
    const e = new Error('screenshot refused on this origin');
    e.code = 'NOT_ALLOWED';
    return e;
  };
  if (erpOrigins == null || typeof erpOrigins[Symbol.iterator] !== 'function' || typeof erpOrigins === 'string') throw refuse();
  const erp = new Set(erpOrigins);
  if (typeof origin !== 'string' || !origin || origin === 'null' || erp.has(origin)) throw refuse();
  const live = (await isolatedEval(session, 'location.origin'))?.value;
  if (live !== origin) throw refuse();
  if (format !== 'jpeg' && format !== 'png') throw new Error('screenshot format must be jpeg or png');
  const k = Number.isFinite(scale) && scale > 0 && scale <= 4 ? scale : 0.5;
  const params = { format, captureBeyondViewport: false };
  if (format === 'jpeg') params.quality = Number.isInteger(quality) && quality >= 1 && quality <= 100 ? quality : 60;
  if (clip && [clip.x, clip.y, clip.w, clip.h].every(Number.isFinite) && clip.w > 0 && clip.h > 0) {
    params.clip = { x: clip.x, y: clip.y, width: clip.w, height: clip.h, scale: k };
  } else if (viewport?.w > 0 && viewport?.h > 0) params.clip = { x: 0, y: 0, width: viewport.w, height: viewport.h, scale: k };
  const { data } = await session.send('Page.captureScreenshot', params);
  return data;
}
