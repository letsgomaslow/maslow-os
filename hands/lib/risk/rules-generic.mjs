// Origin-independent risk rules (DESIGN.md §2 Lane 4, §8.4, §8.5).
//
// Each rule returns a Finding or nothing; policy.mjs keeps the strictest one.
// Rules only *predict* the category and build the card; netgate decides (§8.2).

import { DENY_SCHEMES, hardDenyReason } from './floor.mjs';
import { classifyLabel, isSafeButtonLabel, normalizeLabel } from './categories.mjs';
import { originAllowed } from '../settings.mjs';

/**
 * @typedef {{category:string, level:'auto'|'confirm'|'block', reason:string,
 *            verb?:string, methods?:string[]}} Finding
 */

const BUTTON_ROLES = new Set(['button', 'menuitem', 'switch']);
const BUTTON_INPUT_TYPES = new Set(['button', 'submit', 'image', 'reset']);
/** Roles `type` may target ('generic' covers contenteditable; act.mjs re-checks in the page). */
const TYPE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'generic']);
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'checkbox', 'radio', 'option',
  'slider', 'listbox', 'tab', 'treeitem', 'row', 'cell', 'gridcell', 'columnheader', 'heading', 'img', 'text',
  'StaticText', 'generic', 'listitem', 'menuitemcheckbox', 'menuitemradio']);

/** True for elements that act like a button. */
export function isButtonLike(role, attrs = {}) {
  if (BUTTON_ROLES.has(role)) return true;
  if (attrs.tag === 'button') return true;
  return attrs.tag === 'input' && BUTTON_INPUT_TYPES.has(String(attrs.type ?? '').toLowerCase());
}

/**
 * All the names a page gives one element. A relabelled submit (`aria-label="Next"`
 * over visible "Submit") is read by every label, and the strictest wins.
 * @param {string} name AX name
 * @param {object} attrs
 * @returns {string[]}
 */
export function labelsOf(name, attrs = {}) {
  return [name, attrs.ariaLabel, attrs.text].filter((s) => typeof s === 'string' && s.trim());
}

/**
 * The path of `url` in one canonical form, so `/web/session/%6Cogout`,
 * `//web/session/logout/`, `/WEB/session/logout` and `/web/session/logout;a`
 * all read `/web/session/logout`. Each segment is percent-decoded and its
 * `;params` dropped; repeated and trailing `/` collapse; the result is lower
 * case. Returns null (treat as denied) when a segment hides a `/` or a backslash, holds
 * a control character, or does not decode. netgate must use the same function.
 * @param {string} url absolute URL
 * @returns {string|null}
 */
export function canonicalPath(url) {
  let raw;
  try {
    raw = new URL(url).pathname;
  } catch {
    return null;
  }
  const segs = [];
  for (const seg of raw.split('/')) {
    let d;
    try {
      d = decodeURIComponent(seg.split(';')[0]);
    } catch {
      return null;
    }
    if (/[/\\\u0000-\u001f\u007f]/.test(d)) return null;
    if (d === '' || d === '.') continue;
    if (d === '..') {
      segs.pop();
      continue;
    }
    segs.push(d.toLowerCase());
  }
  return '/' + segs.join('/');
}

/**
 * Glob match of a canonical URL path (see canonicalPath) against `apps.json`
 * `denyPaths`: `*` is any run of characters, a pattern ending in `/` is a prefix
 * (and also matches the bare directory), anything else is the exact path.
 * Patterns are compared case-insensitively.
 * @param {string} pathname
 * @param {string[]} patterns
 */
export function matchDenyPath(pathname, patterns = []) {
  for (const p of patterns ?? []) {
    if (typeof p !== 'string' || !p.startsWith('/')) continue;
    if (p === '/') return p;
    const prefix = p.length > 1 && p.endsWith('/');
    const core = (prefix ? p.slice(0, -1) : p).toLowerCase();
    const body = core.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    const re = new RegExp('^' + body + (prefix ? '(?:/.*)?' : '/?') + '$');
    if (re.test(String(pathname).toLowerCase())) return p;
  }
  return null;
}

/** An href that does not load a document when clicked (`#…`, `javascript:void(0)`). */
export function isInertHref(href) {
  if (typeof href !== 'string') return true;
  const h = href.trim();
  return h === '' || h.startsWith('#') || /^javascript:\s*(void\s*\(\s*0\s*\)|;)?\s*;?$/i.test(h);
}

/**
 * Rules for following a link or loading a document (§8.5). Used for `navigate`
 * (link index or `'start'`), link clicks and off-list `form[action]`.
 * @param {string} rawUrl href, absolute or relative to the page
 * @param {{base:string, target?:string, ctx:object, cdpPort?:number|null}} o
 * @returns {Finding & {url?:string}}
 */
export function checkLink(rawUrl, { base, target, ctx, cdpPort = null }) {
  let u;
  try {
    u = new URL(rawUrl, base);
  } catch {
    return { category: 'navigation', level: 'block', reason: 'bad_url' };
  }
  // Open mode (decisions.md 2026-12-23 12:35; ctx.open comes from the run's preset): any public
  // site, and a link that opens a new tab may be followed (the tab follower checks the new tab)
  const open = ctx?.open === true;
  if (DENY_SCHEMES.includes(u.protocol)) return { category: 'navigation', level: 'block', reason: 'deny_scheme' };
  if (hardDenyReason(u.href, { open })) return { category: 'navigation', level: 'block', reason: 'hard_deny' };
  if (!open && target && String(target).toLowerCase() !== '_self' && String(target).toLowerCase() !== '_top') {
    return { category: 'navigation', level: 'block', reason: 'new_tab' };
  }
  if (!originAllowed(u.href, ctx.settings, { cdpPort, anySite: open })) return { category: 'navigation', level: 'block', reason: 'off_list' };
  if (ctx.tainted && ctx.pinnedOrigin && u.origin !== ctx.pinnedOrigin) {
    return { category: 'navigation', level: 'block', reason: 'tainted' };
  }
  const path = canonicalPath(u.href);
  if (path === null) return { category: 'navigation', level: 'block', reason: 'bad_url' };
  const deny = matchDenyPath(path, ctx.appRules?.denyPaths);
  if (deny) return { category: 'navigation', level: 'block', reason: 'deny_path' };
  return { category: 'navigation', level: 'auto', reason: 'on_list', url: u.href };
}

/**
 * True when a click on this element submits its form: `type=submit|image`, or a
 * `<button>` with no type inside a form (HTML's default button type is submit).
 * @param {object} attrs ElementIndexEntry attrs
 */
export function isSubmit(attrs = {}) {
  const t = String(attrs.type ?? '').toLowerCase();
  if (t === 'submit' || t === 'image') return true;
  return attrs.tag === 'button' && !attrs.type && attrs.formMethod !== undefined;
}

/**
 * Enter in a field submits its form (implicit submission). The focused field is
 * not known here, so every form target on the page is checked: one that leaves
 * the allowlist or (when tainted) the pinned origin blocks.
 */
function implicitSubmitFindings(snapshot, ctx, cdpPort) {
  const seen = new Set();
  const out = [];
  for (const entry of snapshot?._index?.values?.() ?? []) {
    const a = entry.attrs ?? {};
    if (a.formMethod === undefined) continue;
    const target = a.formAction || snapshot.url;
    if (seen.has(target)) continue;
    seen.add(target);
    const f = checkLink(target, { base: snapshot.url, ctx, cdpPort });
    if (f.level === 'block') out.push({ ...f, reason: 'form_' + f.reason });
  }
  return out;
}

/**
 * Generic findings for one action on one element.
 * @param {object} action types.md Action
 * @param {object} snapshot types.md Snapshot
 * @param {object} ctx RiskContext (+ optional cdpPort)
 * @param {{role:string, name:string, state:object, attrs:object}|null} el
 * @returns {Finding[]}
 */
export function classify(action, snapshot, ctx, el) {
  const out = [];
  const cdpPort = ctx.cdpPort ?? null;
  const kind = action.kind;

  if (kind === 'key') {
    if (action.key === 'Enter') {
      out.push({ category: 'recordWrite', level: 'confirm', reason: 'enter_key', verb: 'Submit' });
      out.push(...implicitSubmitFindings(snapshot, ctx, cdpPort));
    } else out.push({ category: 'standardInput', level: 'auto', reason: 'key' });
    return out;
  }
  if (kind === 'scroll') return [{ category: 'standardInput', level: 'auto', reason: 'scroll' }];
  if (kind === 'navigate') {
    if (action.link === 'back') {
      if (typeof ctx.backUrl !== 'string') return [{ category: 'navigation', level: 'block', reason: 'no_history' }];
      return [checkLink(ctx.backUrl, { base: snapshot.url, ctx, cdpPort })];
    }
    if (action.link === 'start') {
      const start = ctx.appRules?.startUrl;
      if (typeof start !== 'string') return [{ category: 'navigation', level: 'block', reason: 'no_start_url' }];
      return [checkLink(start, { base: snapshot.url, ctx, cdpPort })];
    }
    if (!el) return out;
    const href = el.attrs.href;
    if (typeof href !== 'string' || isInertHref(href)) {
      return [{ category: 'navigation', level: 'block', reason: 'not_a_link' }];
    }
    return [checkLink(href, { base: snapshot.url, target: el.attrs.target, ctx, cdpPort })];
  }
  if (!el) return out;
  const { role, attrs, state } = el;
  const labels = labelsOf(el.name, attrs);

  if (kind === 'type') {
    const t = String(attrs.type ?? '').toLowerCase();
    // act.type focuses the node; on a button or link that would be a click with no rule or card.
    if (!TYPE_ROLES.has(role)) return [{ category: 'standardInput', level: 'block', reason: 'not_editable' }];
    if (t === 'password' || state?.value === '[redacted]') {
      out.push({ category: 'credentialEntry', level: 'block', reason: 'secret_field' });
    } else if (t === 'file') {
      out.push({ category: 'systemOrExportEffect', level: 'block', reason: 'file_input' });
    } else if (/[\r\n]/.test(String(action.text ?? ''))) {
      // A typed newline is an Enter press: it can submit the form.
      out.push({ category: 'recordWrite', level: 'confirm', reason: 'enter_key', verb: 'Submit' });
      out.push(...implicitSubmitFindings(snapshot, ctx, cdpPort));
    } else {
      out.push({ category: 'standardInput', level: 'auto', reason: 'type' });
    }
    if (ctx.tainted && ctx.pinnedOrigin && snapshot.origin !== ctx.pinnedOrigin) {
      out.push({ category: 'dataRead', level: 'block', reason: 'tainted' });
    }
    return out;
  }

  // click and highlight read the target the same way
  if (String(attrs.type ?? '').toLowerCase() === 'file') {
    out.push({ category: 'systemOrExportEffect', level: 'block', reason: 'file_input' });
  }
  const href = attrs.href;
  if (typeof href === 'string' && !isInertHref(href)) {
    out.push(checkLink(href, { base: snapshot.url, target: attrs.target, ctx, cdpPort }));
  }
  const submit = isSubmit(attrs);
  if (submit || attrs.formMethod === 'post') {
    out.push({ category: 'recordWrite', level: 'confirm', reason: submit ? 'submit' : 'post_form', verb: 'Submit' });
  }
  if (submit) {
    // GET forms too: the query string can carry typed (tainted) data to another origin.
    const f = checkLink(attrs.formAction || snapshot.url, { base: snapshot.url, ctx, cdpPort });
    if (f.level === 'block') out.push({ ...f, reason: 'form_' + f.reason });
  }

  // On an ERP origin labels only count on buttons: Odoo's menus are links named
  // "Purchase", "Invoicing", "Settings", which rules-odoo judges by href instead.
  const buttonish = isButtonLike(role, attrs);
  if (!ctx.erp || (buttonish && isInertHref(href))) {
    for (const l of labels) {
      const cat = classifyLabel(l);
      if (cat) out.push({ category: cat, level: cat === 'outboundSend' ? 'confirm' : 'block', reason: 'label' });
    }
  }

  if (!ctx.erp && buttonish && !submit && !out.some((f) => f.level !== 'auto')) {
    const safe = labels.length > 0 && labels.every(isSafeButtonLabel);
    out.push(safe
      ? { category: 'standardInput', level: 'auto', reason: 'safe_button' }
      : { category: 'recordWrite', level: 'confirm', reason: 'unknown_button', verb: 'Use' });
  }
  if (!out.length) {
    out.push({ category: 'standardInput', level: 'auto', reason: FIELD_ROLES.has(role) ? 'field' : 'element' });
  }
  return out;
}

export { normalizeLabel };
