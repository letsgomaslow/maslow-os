// Key combos for the `press` tool (WAVE1-FULL-PRODUCT.md §3.1, §3.2, §3.3; Lane C).
//
// One parser for both backends: Chrome gets Input.dispatchKeyEvent params
// (cdpKeyEvents), the desktop gets xkb keysym names for Hyprland's
// send_key_state (xkbName). Only allowlisted keys pass; `super` is refused
// here, and the risk layer (effects.comboRisk, Lane A) decides the rest.

const freeze = (o) => Object.freeze(o);

/** Modifiers Hands may hold, in canonical order. */
export const MODIFIERS = freeze(['ctrl', 'shift', 'alt']);
/** CDP Input modifier bits (Alt 1, Ctrl 2, Meta 4, Shift 8). */
export const MOD_BITS = freeze({ alt: 1, ctrl: 2, meta: 4, shift: 8 });

const MOD_ALIASES = freeze({ ctrl: 'ctrl', control: 'ctrl', ctl: 'ctrl', shift: 'shift', alt: 'alt', option: 'alt' });
const REFUSED_MODS = new Set(['super', 'meta', 'win', 'windows', 'cmd', 'command', 'logo', 'mod4', 'hyper']);

// Named keys: canonical name -> {code, vk, xkb, text?, shifted?}. US layout for text.
const NAMED = {
  Enter: { code: 'Enter', vk: 13, xkb: 'Return', text: '\r' },
  Tab: { code: 'Tab', vk: 9, xkb: 'Tab' },
  Escape: { code: 'Escape', vk: 27, xkb: 'Escape' },
  Backspace: { code: 'Backspace', vk: 8, xkb: 'BackSpace' },
  Delete: { code: 'Delete', vk: 46, xkb: 'Delete' },
  Insert: { code: 'Insert', vk: 45, xkb: 'Insert' },
  Space: { code: 'Space', vk: 32, xkb: 'space', text: ' ', shifted: ' ' },
  Home: { code: 'Home', vk: 36, xkb: 'Home' },
  End: { code: 'End', vk: 35, xkb: 'End' },
  PageUp: { code: 'PageUp', vk: 33, xkb: 'Page_Up' },
  PageDown: { code: 'PageDown', vk: 34, xkb: 'Page_Down' },
  ArrowUp: { code: 'ArrowUp', vk: 38, xkb: 'Up' },
  ArrowDown: { code: 'ArrowDown', vk: 40, xkb: 'Down' },
  ArrowLeft: { code: 'ArrowLeft', vk: 37, xkb: 'Left' },
  ArrowRight: { code: 'ArrowRight', vk: 39, xkb: 'Right' },
  Minus: { code: 'Minus', vk: 189, xkb: 'minus', text: '-', shifted: '_' },
  Equal: { code: 'Equal', vk: 187, xkb: 'equal', text: '=', shifted: '+' },
  Comma: { code: 'Comma', vk: 188, xkb: 'comma', text: ',', shifted: '<' },
  Period: { code: 'Period', vk: 190, xkb: 'period', text: '.', shifted: '>' },
  Slash: { code: 'Slash', vk: 191, xkb: 'slash', text: '/', shifted: '?' },
  Semicolon: { code: 'Semicolon', vk: 186, xkb: 'semicolon', text: ';', shifted: ':' },
  Quote: { code: 'Quote', vk: 222, xkb: 'apostrophe', text: "'", shifted: '"' },
  Backquote: { code: 'Backquote', vk: 192, xkb: 'grave', text: '`', shifted: '~' },
  BracketLeft: { code: 'BracketLeft', vk: 219, xkb: 'bracketleft', text: '[', shifted: '{' },
  BracketRight: { code: 'BracketRight', vk: 221, xkb: 'bracketright', text: ']', shifted: '}' },
  Backslash: { code: 'Backslash', vk: 220, xkb: 'backslash', text: '\\', shifted: '|' },
};
for (let i = 1; i <= 12; i++) NAMED[`F${i}`] = { code: `F${i}`, vk: 111 + i, xkb: `F${i}` };

// Lower-case spellings the model may use -> canonical name.
const KEY_ALIASES = {
  enter: 'Enter', return: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape',
  backspace: 'Backspace', delete: 'Delete', del: 'Delete', insert: 'Insert', ins: 'Insert',
  space: 'Space', spacebar: 'Space', home: 'Home', end: 'End',
  pageup: 'PageUp', pgup: 'PageUp', pagedown: 'PageDown', pgdn: 'PageDown', pgdown: 'PageDown',
  arrowup: 'ArrowUp', up: 'ArrowUp', arrowdown: 'ArrowDown', down: 'ArrowDown',
  arrowleft: 'ArrowLeft', left: 'ArrowLeft', arrowright: 'ArrowRight', right: 'ArrowRight',
  minus: 'Minus', '-': 'Minus', equal: 'Equal', equals: 'Equal', '=': 'Equal',
  comma: 'Comma', ',': 'Comma', period: 'Period', dot: 'Period', '.': 'Period',
  slash: 'Slash', '/': 'Slash', semicolon: 'Semicolon', ';': 'Semicolon',
  quote: 'Quote', apostrophe: 'Quote', "'": 'Quote', backquote: 'Backquote', grave: 'Backquote', '`': 'Backquote',
  bracketleft: 'BracketLeft', '[': 'BracketLeft', bracketright: 'BracketRight', ']': 'BracketRight',
  backslash: 'Backslash', '\\': 'Backslash',
};
for (let i = 1; i <= 12; i++) KEY_ALIASES[`f${i}`] = `F${i}`;

const DIGIT_SHIFTED = ')!@#$%^&*(';

/** Every key `press` may name (canonical spelling): a–z, 0–9, F1–F12 and the named keys. */
export const KEY_ALLOWLIST = freeze([
  ...'abcdefghijklmnopqrstuvwxyz',
  ...'0123456789',
  ...Object.keys(NAMED),
]);
const ALLOWED = new Set(KEY_ALLOWLIST);

/** Longest combo string accepted. */
export const MAX_COMBO_CHARS = 40;

/**
 * Parse `ctrl+z`, `shift+Tab`, `F2`, `ctrl+shift+Enter`. Modifiers: ctrl, shift,
 * alt (any order, any case, each once); exactly one key from KEY_ALLOWLIST.
 * `super`/`meta` are refused. `ctrl+-` and `ctrl+=` work.
 * @param {unknown} s
 * @returns {{mods:('ctrl'|'shift'|'alt')[], key:string} | {error:string}}
 */
export function parseCombo(s) {
  if (typeof s !== 'string') return { error: 'combo must be a string' };
  const raw = s.trim();
  if (!raw) return { error: 'empty combo' };
  if (raw.length > MAX_COMBO_CHARS) return { error: 'combo too long' };
  // Split on '+', but a trailing '+' after a separator is not a key we allow.
  const parts = raw.split('+').map((p) => p.trim());
  if (parts.some((p) => p === '')) return { error: 'empty part in combo' };
  const keyPart = parts.pop();
  const mods = new Set();
  for (const p of parts) {
    const l = p.toLowerCase();
    if (REFUSED_MODS.has(l)) return { error: 'super is refused' };
    const m = MOD_ALIASES[l];
    if (!m) return { error: `not a modifier: ${p.slice(0, 12)}` };
    if (mods.has(m)) return { error: `modifier twice: ${m}` };
    mods.add(m);
  }
  const lk = keyPart.toLowerCase();
  if (REFUSED_MODS.has(lk)) return { error: 'super is refused' };
  if (MOD_ALIASES[lk]) return { error: 'a combo needs a key, not only modifiers' };
  let key = null;
  if (/^[a-z0-9]$/i.test(keyPart)) key = keyPart.toLowerCase();
  else if (Object.hasOwn(KEY_ALIASES, lk)) key = KEY_ALIASES[lk];
  if (!key || !ALLOWED.has(key)) return { error: `key not allowed: ${keyPart.slice(0, 12)}` };
  return { mods: MODIFIERS.filter((m) => mods.has(m)), key };
}

/** Canonical text form: `ctrl+shift+z`, `F2`, `alt+Tab`. */
export function formatCombo(combo) {
  return [...combo.mods, combo.key].join('+');
}

function keyInfo(key) {
  if (/^[a-z]$/.test(key)) {
    const up = key.toUpperCase();
    return { code: `Key${up}`, vk: up.charCodeAt(0), xkb: key, text: key, shifted: up };
  }
  if (/^[0-9]$/.test(key)) {
    return { code: `Digit${key}`, vk: key.charCodeAt(0), xkb: key, text: key, shifted: DIGIT_SHIFTED[Number(key)] };
  }
  const d = NAMED[key];
  if (!d) throw new Error(`key not allowed: ${key}`);
  return d;
}

const MOD_KEYS = freeze({
  ctrl: { key: 'Control', code: 'ControlLeft', vk: 17 },
  shift: { key: 'Shift', code: 'ShiftLeft', vk: 16 },
  alt: { key: 'Alt', code: 'AltLeft', vk: 18 },
});

/**
 * Input.dispatchKeyEvent params for a parsed combo: modifier downs (bits
 * accumulating), the key down/up with the full bitmask, modifier ups in
 * reverse. A key produces `text` only with no ctrl/alt held (US layout).
 * @param {{mods:string[], key:string}} combo from parseCombo
 * @returns {object[]}
 */
export function cdpKeyEvents(combo) {
  if (!combo || combo.error || !Array.isArray(combo.mods)) throw new Error('bad combo');
  const mods = MODIFIERS.filter((m) => combo.mods.includes(m));
  if (mods.length !== combo.mods.length) throw new Error('bad modifier');
  if (!ALLOWED.has(combo.key)) throw new Error('key not allowed');
  const info = keyInfo(combo.key);
  const events = [];
  let bits = 0;
  for (const m of mods) {
    bits |= MOD_BITS[m];
    const k = MOD_KEYS[m];
    events.push({ type: 'rawKeyDown', modifiers: bits, key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, location: 1 });
  }
  const shift = mods.includes('shift');
  const plainText = !mods.includes('ctrl') && !mods.includes('alt');
  // A printable key's KeyboardEvent.key is the character it types; others keep their name.
  const printable = info.shifted !== undefined;
  const typed = printable ? (shift ? info.shifted : info.text) : combo.key === 'Enter' ? '\r' : undefined;
  const text = plainText ? typed : undefined;
  const keyName = printable ? typed : combo.key;
  const base = { modifiers: bits, key: keyName, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk };
  events.push(text ? { type: 'keyDown', ...base, text, unmodifiedText: info.text } : { type: 'rawKeyDown', ...base });
  events.push({ type: 'keyUp', ...base });
  for (const m of [...mods].reverse()) {
    bits &= ~MOD_BITS[m];
    const k = MOD_KEYS[m];
    events.push({ type: 'keyUp', modifiers: bits, key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, location: 1 });
  }
  return events;
}

/** The xkb keysym name for an allowlisted key (`Enter` -> `Return`, `a` -> `a`). */
export function xkbName(key) {
  if (!ALLOWED.has(key)) throw new Error(`key not allowed: ${String(key).slice(0, 12)}`);
  return keyInfo(key).xkb;
}

/** Hyprland modifier string for send_key_state/send_shortcut: `CTRL SHIFT` (verify on a laptop). */
export function hyprMods(mods) {
  const out = MODIFIERS.filter((m) => (mods ?? []).includes(m)).map((m) => (m === 'ctrl' ? 'CTRL' : m.toUpperCase()));
  if (out.length !== (mods ?? []).length) throw new Error('bad modifier');
  return out.join(' ');
}
