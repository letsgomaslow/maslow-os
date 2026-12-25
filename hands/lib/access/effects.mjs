// Risk of pixel and desktop steps (design/WAVE1-FULL-PRODUCT.md §4.2–§4.5, §4.8).
//
// On the desktop route the CDP network gate cannot see native apps, so the level comes from:
// the effect the brain must declare, the app grant, an independent label read at the point
// (DOM hit-test, AT-SPI or the crop check; it can only raise the level), the key combo, and ERP
// taint. Card text is built here from fixed templates; the model's `say` and `target` text are
// classified but never shown. The floor (risk/floor.mjs) always applies last.

import { CATEGORY_LABELS } from '../protocol.mjs';
import { applyFloor, BLOCK_ALWAYS, FLOOR_LEVEL, TOUCH_ONLY, VOICE_MAX, openAsks } from '../risk/floor.mjs';
import { classifyWideLabel, LEVEL_RANK, CATEGORY_RANK } from '../risk/categories.mjs';
import { safeText } from '../log.mjs';
import { grantCard, appName } from './grants.mjs';
import { isErpTarget } from './modes.mjs';

const freeze = (a) => Object.freeze(a);

export const EFFECTS = freeze(['none', 'edit', 'send', 'delete', 'pay', 'publish', 'settings']);
/** The new category for the app grant (protocol.mjs gains it through the integrator). Always confirm, touch only. */
export const APP_ACCESS = 'appAccess';

const EFFECT_CATEGORY = Object.freeze({
  none: 'standardInput',
  edit: 'standardInput', // a change undo can reverse, inside the open document (§4.2)
  send: 'outboundSend',
  publish: 'outboundSend',
  delete: 'permanentDeletion',
  pay: 'financialTransaction',
  settings: 'settingOrPermissionChange',
});

/** Kinds that inject input (pixel and desktop routes). */
export const INPUT_KINDS = freeze(['click_at', 'drag', 'press', 'type_text', 'scroll_at', 'click', 'type', 'key', 'scroll', 'tool']);
/** Kinds handled here that inject nothing. */
const QUIET_KINDS = freeze(['look', 'focus_window']);
/** Kinds whose press point gets an independent label read; a missing read leaves them unverified. */
const LABELLED_KINDS = freeze(['click_at', 'click']);
/** Kinds whose end point is read when it can be (AT-SPI or DOM, review #3), never left unverified. */
const DROP_LABELLED_KINDS = freeze(['drag']);
const TEXT_MAX = 500;
const VIA_MAX = 48;
const LABEL_MAX = 40;
const TITLE_MAX = 60;
const DETAIL_MAX = 100;

/**
 * Category a declared effect maps to, or null for an unknown effect.
 * @param {string} effect
 */
export function effectCategory(effect) {
  return EFFECT_CATEGORY[effect] ?? null;
}

const rank = (l) => LEVEL_RANK[l] ?? 2;

/** Settings may raise a category (never lower it); the floor applies last. appAccess is at least confirm. */
function finalLevel(category, level, raises = []) {
  for (const r of raises) {
    const want = r?.[category];
    if (want in LEVEL_RANK && LEVEL_RANK[want] > LEVEL_RANK[level]) level = want;
  }
  if (category === APP_ACCESS) {
    // Not in the floor table until the integrator adds it; never below confirm either way.
    const floor = rank(FLOOR_LEVEL[APP_ACCESS] ?? 'confirm') >= 1 ? FLOOR_LEVEL[APP_ACCESS] ?? 'confirm' : 'confirm';
    return rank(level) >= rank(floor) ? level : floor;
  }
  if (BLOCK_ALWAYS.includes(category)) return 'block';
  return applyFloor(category, level);
}

// --- keys ----------------------------------------------------------------------------------

const MOD_ALIASES = Object.freeze({ ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt', option: 'alt',
  super: 'super', meta: 'super', win: 'super', cmd: 'super', command: 'super', logo: 'super', mod4: 'super', hyper: 'super' });
const KEY_ALIASES = Object.freeze({ return: 'enter', esc: 'escape', del: 'delete', ins: 'insert', pgup: 'pageup',
  pgdn: 'pagedown', space: 'space', spacebar: 'space', ' ': 'space', up: 'arrowup', down: 'arrowdown', left: 'arrowleft', right: 'arrowright' });
const NAMED_KEYS = new Set(['enter', 'tab', 'escape', 'backspace', 'delete', 'insert', 'home', 'end', 'pageup', 'pagedown',
  'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'space', 'printscreen', 'menu', 'contextmenu',
  'minus', 'equal', 'plus', 'comma', 'period', 'slash', 'backslash', 'semicolon', 'quote', 'bracketleft', 'bracketright', 'backquote',
  '-', '=', ',', '.', '/', '\\', ';', "'", '[', ']', '`']);

/**
 * A key combo in one canonical form: `{mods:['ctrl','shift','alt','super' (sorted)], key}`,
 * key lower case ('enter', 'f4', 'a'). Lane C's keys.parseCombo decides what can be sent; this is
 * only for judging risk, so it accepts `super` (to block it).
 * @param {string|{mods?:string[], key?:string}} combo
 * @returns {{mods:string[], key:string}|null}
 */
export function normalizeCombo(combo) {
  let mods = [];
  let key;
  if (combo && typeof combo === 'object') {
    mods = Array.isArray(combo.mods) ? combo.mods.map(String) : [];
    key = combo.key;
  } else if (typeof combo === 'string' && combo.length <= 40) {
    const parts = combo.trim().split(/\s*\+\s*/);
    if (combo.trim().endsWith('++')) {
      parts.splice(-2, 2, '+');
    }
    key = parts.pop();
    mods = parts;
  } else return null;
  const m = new Set();
  for (const raw of mods) {
    const n = MOD_ALIASES[String(raw).toLowerCase()];
    if (!n) return null;
    m.add(n);
  }
  let k = String(key ?? '').toLowerCase();
  if (k === '+') k = 'plus';
  if (!k) {
    if (m.size === 1 && m.has('super')) return { mods: [], key: 'super' };
    return null;
  }
  if (MOD_ALIASES[k] && m.size === 0) return { mods: [], key: MOD_ALIASES[k] }; // a bare modifier
  k = KEY_ALIASES[k] ?? k;
  const ok = /^[a-z0-9]$/.test(k) || /^f([1-9]|1[0-2])$/.test(k) || NAMED_KEYS.has(k) || k === 'super' || k === 'ctrl' || k === 'alt' || k === 'shift';
  if (!ok) return null;
  return { mods: [...m].sort(), key: k };
}

const comboText = (c) => [...c.mods, c.key].join('+');

/** Rules for combos, checked in order; the first match wins (§4.4). */
const COMBO_RULES = freeze([
  // always blocked: the compositor's and the session's shortcuts
  { test: (c) => c.mods.includes('super') || c.key === 'super', level: 'block', category: 'settingOrPermissionChange', reason: 'super_key' },
  { test: (c) => c.mods.includes('ctrl') && c.mods.includes('alt'), level: 'block', category: 'settingOrPermissionChange', reason: 'ctrl_alt' },
  { test: (c) => c.mods.includes('alt') && (c.key === 'tab' || c.key === 'escape'), level: 'block', category: 'settingOrPermissionChange', reason: 'window_switch' },
  { test: (c) => c.mods.includes('ctrl') && c.mods.includes('shift') && c.key === 'delete', level: 'block', category: 'settingOrPermissionChange', reason: 'clear_data' },
  // review #3: shift+Delete skips the trash in file managers and mail clients
  { test: (c) => c.key === 'delete' && c.mods.includes('shift'), level: 'block', category: 'permanentDeletion', reason: 'permanent_delete' },
  // confirm
  { test: (c) => c.key === 'enter' && c.mods.includes('ctrl'), level: 'confirm', category: 'outboundSend', reason: 'ctrl_enter' },
  { test: (c) => c.key === 'enter' && c.mods.join() === 'alt', level: 'confirm', category: 'outboundSend', reason: 'alt_enter' },
  { test: (c) => c.key === 's' && c.mods.join() === 'alt', level: 'confirm', category: 'outboundSend', reason: 'alt_s' },
  { test: (c) => c.key === 'delete' && c.mods.length === 0, level: 'confirm', category: 'recordWrite', reason: 'delete_key', verb: 'Delete' },
  { test: (c) => c.key === 'p' && c.mods.join() === 'ctrl', level: 'confirm', category: 'systemOrExportEffect', reason: 'print' },
  { test: (c) => c.key === 's' && c.mods.join() === 'ctrl,shift', level: 'confirm', category: 'systemOrExportEffect', reason: 'save_as' },
  { test: (c) => c.key === 'h' && c.mods.join() === 'ctrl', level: 'confirm', category: 'historyDisclosure', reason: 'history' },
  { test: (c) => c.key === 'f4' && c.mods.join() === 'alt', level: 'confirm', category: 'recordWrite', reason: 'close_window', verb: 'Close' },
  { test: (c) => (c.key === 'q' || c.key === 'w') && c.mods.includes('ctrl'), level: 'confirm', category: 'recordWrite', reason: 'close_window', verb: 'Close' },
  { test: (c) => c.key === 'f4' && c.mods.join() === 'ctrl', level: 'confirm', category: 'recordWrite', reason: 'close_window', verb: 'Close' },
]);

/**
 * Risk of a key combo on its own (§4.4), floor applied. Under an app grant everything not listed
 * (Enter, ctrl+s, ctrl+z, editing keys …) is auto; desktopAssess raises a bare Enter by the
 * focused element's label.
 * @param {string|{mods:string[], key:string}} combo
 * @returns {{level:'auto'|'confirm'|'block', category:string, reason:string, combo?:string, verb?:string}}
 */
export function comboRisk(combo) {
  const c = normalizeCombo(combo);
  if (!c) return { level: 'block', category: 'standardInput', reason: 'bad_combo' };
  for (const r of COMBO_RULES) {
    if (r.test(c)) {
      const out = { level: finalLevel(r.category, r.level), category: r.category, reason: r.reason, combo: comboText(c) };
      if (r.verb) out.verb = r.verb;
      return out;
    }
  }
  return { level: 'auto', category: 'standardInput', reason: 'key', combo: comboText(c) };
}

// --- assessment ----------------------------------------------------------------------------

/** Text of a label the engine read, or the brain's `target` description, classified. */
function labelFinding(text, source) {
  const t = typeof text === 'string' ? text : '';
  const cat = classifyWideLabel(t);
  if (!cat) return null;
  return { level: FLOOR_LEVEL[cat] ?? 'block', category: cat, reason: `label_${source}`, label: t };
}

function strictest(findings) {
  let best = null;
  for (const f of findings) {
    if (!f) continue;
    if (!best) {
      best = f;
      continue;
    }
    const d = rank(f.level) - rank(best.level);
    const r = (CATEGORY_RANK[f.category] ?? 0) - (CATEGORY_RANK[best.category] ?? 0);
    if (d > 0 || (d === 0 && r > 0)) best = f;
  }
  return best;
}

const unquote = (t) => String(t).replace(/["“”‘’'«»„‚`]/g, '').replace(/\s+/g, ' ').trim();

function out(level, category, reason, extra = {}) {
  return { level, category, reason, card: null, confirmBy: 'touch_only', permit: null, ...extra };
}

/** Network permit for the CDP route (netgate still applies there); same shape as risk/policy permitFor. */
function permitOf(level) {
  if (level === 'block') return null;
  if (level === 'auto') return { writes: 0, methods: [], anyWrite: false };
  return { writes: 1, methods: [], anyWrite: true };
}

/** Card for a confirm step on the pixel or desktop route; fixed templates only. */
/** Open mode only (decisions.md 2026-12-23 12:35): titles for steps refused everywhere else. */
const OPEN_TITLES = Object.freeze({
  financialTransaction: 'Buy or pay?',
  permanentDeletion: 'Delete this?',
  settingOrPermissionChange: 'Change a setting?',
  systemOrExportEffect: 'Export, download or print?',
});

export function desktopCard(category, { app = '', label = '', key = '', verb = '', taint = false } = {}) {
  const a = unquote(safeText(app, LABEL_MAX));
  const l = unquote(safeText(label, LABEL_MAX));
  let title;
  if (taint) title = a ? `Type into ${a}?` : 'Type into this app?';
  else if (verb === 'Close') title = 'Close this window?';
  else if (verb === 'Delete') title = a ? `Delete the selection in ${a}?` : 'Delete the selection?';
  else if (verb === 'Enter') title = a ? `Press Enter in ${a}?` : 'Press Enter?';
  else if (verb === 'Unread') title = a ? `Click in ${a}?` : 'Click here?';
  else if (category === 'outboundSend') title = a ? `Send or publish from ${a}?` : 'Send or publish this?';
  else if (category === 'recordWrite' && l) title = `Press “${l}”?`;
  else if (category === 'historyDisclosure') title = 'Show your history on screen?';
  else if (OPEN_TITLES[category]) title = OPEN_TITLES[category];
  else title = `${CATEGORY_LABELS[category] ?? 'Go ahead'}?`;
  const parts = [];
  if (taint) parts.push(`This may copy ERP data into ${a || 'this app'}`);
  else if (verb === 'Enter') parts.push('It may send or submit');
  else if (verb === 'Unread') parts.push('Hands could not read this button');
  else if (key) parts.push(`Key ${safeText(key, 20)}`);
  else if (l) parts.push(`Button “${l}”`);
  if (!taint && a) parts.push(a);
  return { title: safeText(title, TITLE_MAX), detail: safeText(parts.join(' · '), DETAIL_MAX) };
}

function validPoint(p) {
  return Array.isArray(p) && p.length === 2 && p.every((v) => Number.isFinite(v));
}

/** Shape problems of an input action, or null. Coordinates are only checked for being numbers. */
function shapeError(a) {
  switch (a.kind) {
    case 'click_at':
      if (!Number.isFinite(a.x) || !Number.isFinite(a.y)) return 'bad_point';
      if (a.button !== undefined && a.button !== 'left' && a.button !== 'right') return 'bad_button';
      return null;
    case 'scroll_at':
      if (!Number.isFinite(a.x) || !Number.isFinite(a.y)) return 'bad_point';
      if (!['up', 'down', 'left', 'right'].includes(a.dir)) return 'bad_dir';
      if (a.amount !== undefined && !(Number.isInteger(a.amount) && a.amount >= 1 && a.amount <= 10)) return 'bad_amount';
      return null;
    case 'drag':
      if (!validPoint(a.from) || !validPoint(a.to)) return 'bad_point';
      if (a.via !== undefined && (!Array.isArray(a.via) || a.via.length > VIA_MAX || !a.via.every(validPoint))) return 'bad_path';
      return null;
    case 'type_text':
    case 'type':
      if (typeof a.text !== 'string' || !a.text || Array.from(a.text).length > TEXT_MAX) return 'bad_text';
      if (/[\r\n\u2028\u2029]/.test(a.text)) return 'bad_text';
      return null;
    default:
      return null;
  }
}

/**
 * Assess one pixel or desktop step (§4). Same shape as risk.assess:
 * `{level, category, reason, card, confirmBy, permit}`, plus `labelSource` ('dom'|'atspi'|'crop'|'none'),
 * `labelCategory`, `verified` (false when no label could be read for a press) and `needsGrant`
 * (true when the card is the app-grant card: after a touch Allow, record the grant and assess again).
 *
 * @param {object} action {kind, effect, x, y, from, to, via, combo, text, target (brain text), …}; `say` is never read
 * @param {{target:object, granted:boolean, label?:{source:'dom'|'atspi'|'crop', text:string}|null,
 *   focusedLabel?:string|null, focusedPassword?:boolean, tainted?:boolean, settings:object,
 *   policy?:object|null, mode?:'guide'|'do'|'dry_run', erp?:boolean, erpHosts?:string[], appLabel?:string,
 *   route?:'cdp'|'desktop', focusedKnown?:boolean, focusedMultiLine?:boolean}} ctx
 *   `policy`: extra per-app raises `{category: level}`; `erp`: the run already knows the target is the ERP.
 *   `route` 'desktop' (no network write gate behind it, review #3): a bare Enter asks unless the
 *   focus is a known multi-line editable text, and a press whose label could not be read asks.
 * @returns {object} Assessment
 */
export function desktopAssess(action, ctx = {}) {
  const { target, granted = false, label = null, focusedLabel = null, focusedPassword = false, tainted = false,
    settings, policy = null, mode, erp = false, erpHosts = [], appLabel,
    focusedKnown = false, focusedMultiLine = false, open = false } = ctx;
  const route = ctx.route === 'cdp' || ctx.route === 'desktop' ? ctx.route : target?.route === 'cdp' ? 'cdp' : 'desktop';
  const kind = action?.kind;
  const labelSource = label && typeof label.text === 'string' && ['dom', 'atspi', 'crop'].includes(label.source) ? label.source : 'none';
  const base = { labelSource, labelCategory: null, verified: true, needsGrant: false };
  if (!INPUT_KINDS.includes(kind) && !QUIET_KINDS.includes(kind)) return out('block', 'standardInput', 'bad_action', base);
  if (!settings || settings.killSwitch?.engaged) return out('block', 'standardInput', 'kill_switch', base);
  if (settings.enabled !== true) return out('block', 'standardInput', 'disabled', base);
  if (!target || typeof target !== 'object' || !target.rect) return out('block', 'standardInput', 'no_target', base);
  const app = appName(target, appLabel);
  const raises = [settings.policy, policy];

  if (kind === 'look') return out('auto', 'dataRead', 'look', { ...base, permit: permitOf('auto') });

  const grantNeeded = () => {
    const level = finalLevel(APP_ACCESS, 'confirm', raises);
    if (level === 'block') return out('block', APP_ACCESS, 'app_access', base);
    return out(level, APP_ACCESS, 'app_grant', { ...base, needsGrant: true, card: grantCard(target, appLabel), confirmBy: 'touch_only', permit: null });
  };

  if (kind === 'focus_window') {
    return granted ? out('auto', 'standardInput', 'focus_window', { ...base, permit: permitOf('auto') }) : grantNeeded();
  }

  // input kinds from here on
  if (mode === 'guide' || settings.mode === 'guide') return out('block', 'standardInput', 'guide_mode', base);
  const shape = shapeError(action);
  if (shape) return out('block', 'standardInput', shape, base);
  const effectCat = effectCategory(action.effect);
  if (!effectCat) return out('block', 'standardInput', 'bad_effect', base);
  const erpTarget = erp || isErpTarget(target, settings.access, { erpHosts });
  if (erpTarget) {
    // The ERP is driven on the CDP DOM route under the Odoo rules, never by pixels or AT-SPI.
    return out('block', 'dataRead', 'erp_pixels', base);
  }
  if ((kind === 'type_text' || kind === 'type') && focusedPassword) return out('block', 'credentialEntry', 'password_field', base);

  const findings = [{ level: effectCat === 'standardInput' ? 'auto' : FLOOR_LEVEL[effectCat] ?? 'block', category: effectCat, reason: `effect_${action.effect}` }];
  let keyInfo = null;
  if (kind === 'press' || kind === 'key') {
    keyInfo = comboRisk(action.combo ?? action.key);
    if (keyInfo.reason === 'bad_combo') return out('block', 'standardInput', 'bad_combo', base);
    findings.push(keyInfo);
    if (keyInfo.combo === 'enter' || keyInfo.combo === 'shift+enter') {
      const f = labelFinding(focusedLabel, 'focused');
      if (f) findings.push(f);
      // review #2/#3: in a chat box, a mail or a form, Enter sends. Without the network gate, it
      // is a new line without a card only where the focus is known to be multi-line text.
      else if (route === 'desktop' && !(focusedKnown && focusedMultiLine)) {
        findings.push({ level: 'confirm', category: 'outboundSend', reason: 'enter_unknown_focus', verb: 'Enter' });
      }
    }
  }
  // The brain's own description of what it presses can only raise the level.
  if (kind !== 'type_text' && kind !== 'type') findings.push(labelFinding(action.target, 'target'));
  let labelCategory = null;
  let verified = true;
  if (LABELLED_KINDS.includes(kind) || DROP_LABELLED_KINDS.includes(kind)) {
    if (labelSource === 'none') {
      if (LABELLED_KINDS.includes(kind)) verified = false;
    } else {
      const f = labelFinding(label.text, labelSource);
      if (f) {
        findings.push(f);
        labelCategory = f.category;
      }
    }
  }
  // review #3: an icon nothing could read stays unknown; on the desktop route it asks once.
  const unread = labelSource === 'none' || ctx.unverified === true || !String(label?.text ?? '').trim();
  if (route === 'desktop' && (kind === 'click_at' || kind === 'click') && unread) {
    findings.push({ level: 'confirm', category: 'recordWrite', reason: 'unverified_press', verb: 'Unread' });
  }
  if (tainted && !erpTarget && (kind === 'type_text' || kind === 'type' || kind === 'drag' || (kind === 'tool' && effectCat === 'outboundSend'))) {
    findings.push({ level: 'confirm', category: 'outboundSend', reason: 'erp_taint', taint: true });
  }
  const top = strictest(findings);
  let level = finalLevel(top.category, top.level, raises);
  // Open mode (decisions.md 2026-12-23 12:35; the ERP returned above): a pay, delete or settings step
  // that only its label or declared effect makes one asks instead, unless another finding (a key
  // combination) or the owner's policy refuses it. Never for a step after an ERP read.
  const opened = level === 'block' && open === true && !tainted
    && findings.filter((f) => f && finalLevel(f.category, f.level, raises) === 'block')
      .every((f) => openAsks(f.category, f.reason) && !raises.some((r) => r?.[f.category] === 'block'));
  if (opened) level = 'confirm';
  const info = { ...base, labelCategory, verified };
  if (level === 'block') return out('block', top.category, top.reason, info);
  if (!granted) return grantNeeded();
  const res = out(level, top.category, top.reason, { ...info, permit: permitOf(level) });
  if (opened) res.open = true;
  if (level === 'confirm') {
    const openVoice = open === true && !tainted && !top.taint;
    const voice = (Array.isArray(settings.confirmByVoice) && settings.confirmByVoice.includes(top.category)
      && VOICE_MAX.includes(top.category) && !TOUCH_ONLY.includes(top.category) && !top.taint) || openVoice;
    res.confirmBy = voice ? 'touch_or_voice' : 'touch_only';
    if (voice && openVoice) res.openVoice = true;
    res.card = desktopCard(top.category, {
      app,
      label: top.label ?? (LABELLED_KINDS.includes(kind) && labelSource !== 'none' ? label.text : ''),
      key: keyInfo ? keyInfo.combo : '',
      verb: top.verb ?? '',
      taint: !!top.taint,
    });
  }
  return res;
}
