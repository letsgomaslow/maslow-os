// Hyprland dispatches for desktop input (WAVE1-FULL-PRODUCT.md §3.3; Lane C).
//
// The ONLY module that dispatches. Reads stay in cdp/windows.mjs `hypr()`.
// Allowlist: focus a window by address, send a key state or shortcut to a
// window address, move the cursor. Anything else is refused before a socket
// is opened.
//
// Wire format (Hyprland 0.57, Lua config): the request socket takes
// `/dispatch <lua expression>` (what `hyprctl dispatch '<expr>'` sends) and
// answers `ok` or an error string. The expression forms match the strings in
// the 0.57.2 binary ("send_key_state: expected a table { mods, key, state,
// window? }", "{ mods, key, window }", "hl.cursor.move: expected a table
// { x, y }") and Omarchy's own `hyprctl dispatch 'hl.dsp.focus({ window =
// "address:0x…" })'`. The error strings drop the `dsp.` part: the binary's
// own Lua stubs (/usr/share/hypr/stubs/hl.meta.lua, HL.DspNamespace) list
// `cursor` (HL.DspCursorNamespace: `move`, `move_to_corner`) next to
// `send_key_state` and `focus`, so the dispatcher is `hl.dsp.cursor.move`
// (checked 2026-12-21 against 0.57.2; review #19 was wrong). (verify on a
// laptop: no dispatch ever runs on NYC.)
//
// Every value put into the Lua text is validated (addresses are hex, keys are
// keysym names from the allowlist, numbers are finite integers), so nothing
// from a model can reach the Lua interpreter as code.

import { createConnection } from 'node:net';
import * as paths from '../paths.mjs';
import { parseCombo, xkbName, hyprMods, KEY_ALLOWLIST } from './keys.mjs';

export const DISPATCH_KINDS = Object.freeze(['focus_window', 'send_key_state', 'send_shortcut', 'cursor_move']);
export const KEY_STATES = Object.freeze(['down', 'up', 'repeat']);
const TIMEOUT_MS = 2000;
const MAX_REPLY = 64 * 1024;
const ADDRESS_RE = /^0x[0-9a-f]{1,16}$/;
const COORD_MAX = 1 << 20;

const fail = (code, msg) => Object.assign(new Error(msg), { code });

function address(a) {
  const s = String(a ?? '').toLowerCase();
  if (!ADDRESS_RE.test(s)) throw fail('INVALID_REQUEST', 'hyprctl: bad window address');
  return s;
}

function coord(v) {
  if (!Number.isFinite(v) || Math.abs(v) > COORD_MAX) throw fail('INVALID_REQUEST', 'hyprctl: bad coordinate');
  return Math.round(v);
}

function keyArgs(args) {
  let mods = args.mods ?? [];
  let key = args.key;
  if (typeof args.combo === 'string') {
    const c = parseCombo(args.combo);
    if (c.error) throw fail('INVALID_REQUEST', `hyprctl: ${c.error}`);
    ({ mods, key } = c);
  }
  if (!KEY_ALLOWLIST.includes(key)) throw fail('INVALID_REQUEST', 'hyprctl: key not allowed');
  let m;
  try {
    m = hyprMods(mods);
  } catch {
    throw fail('INVALID_REQUEST', 'hyprctl: bad modifier');
  }
  return { mods: m, key: xkbName(key) };
}

/**
 * The Lua expression for one allowlisted dispatch. Pure; throws INVALID_REQUEST.
 *   focus_window   {address}
 *   send_key_state {address, combo | mods+key, state:'down'|'up'|'repeat'}
 *   send_shortcut  {address, combo | mods+key}
 *   cursor_move    {x, y}   layout logical px
 * @param {string} kind
 * @param {object} args
 * @returns {string}
 */
export function dispatchExpr(kind, args = {}) {
  switch (kind) {
    case 'focus_window':
      return `hl.dsp.focus({ window = "address:${address(args.address)}" })`;
    case 'send_key_state': {
      if (!KEY_STATES.includes(args.state)) throw fail('INVALID_REQUEST', 'hyprctl: bad key state');
      const { mods, key } = keyArgs(args);
      return `hl.dsp.send_key_state({ mods = "${mods}", key = "${key}", state = "${args.state}", window = "address:${address(args.address)}" })`;
    }
    case 'send_shortcut': {
      const { mods, key } = keyArgs(args);
      return `hl.dsp.send_shortcut({ mods = "${mods}", key = "${key}", window = "address:${address(args.address)}" })`;
    }
    case 'cursor_move':
      return `hl.dsp.cursor.move({ x = ${coord(args.x)}, y = ${coord(args.y)} })`;
    default:
      throw fail('NOT_ALLOWED', `hyprctl: dispatch ${String(kind).slice(0, 24)} not allowed`);
  }
}

/** The request-socket line for a dispatch (no flags, as hyprctl sends it). */
export function dispatchRequest(kind, args) {
  return `/dispatch ${dispatchExpr(kind, args)}`;
}

/**
 * Run one allowlisted dispatch on Hyprland's request socket.
 * Resolves when Hyprland answers `ok`; rejects with code INTERNAL otherwise.
 * @param {string} kind
 * @param {object} args
 * @param {{connect?: typeof createConnection, socketPath?: string|null, env?: NodeJS.ProcessEnv, timeoutMs?: number}} [deps]
 * @returns {Promise<void>}
 */
export function hyprDispatch(kind, args, deps = {}) {
  let line;
  try {
    line = dispatchRequest(kind, args);
  } catch (e) {
    return Promise.reject(e);
  }
  const connect = deps.connect ?? createConnection;
  const path = deps.socketPath !== undefined ? deps.socketPath : paths.hyprSocket({ env: deps.env ?? process.env });
  if (!path) return Promise.reject(fail('INTERNAL', 'hyprctl: no Hyprland socket'));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const s = connect(path);
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s.destroy();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(fail('INTERNAL', 'hyprctl: timeout')), deps.timeoutMs ?? TIMEOUT_MS);
    s.on('connect', () => s.write(line));
    s.on('data', (c) => {
      size += c.length;
      if (size > MAX_REPLY) return finish(fail('INTERNAL', 'hyprctl: reply too large'));
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    });
    s.on('end', () => {
      const reply = Buffer.concat(chunks).toString('utf8').trim();
      if (reply === 'ok') finish(null);
      else finish(fail('INTERNAL', `hyprctl: dispatch refused: ${reply.replace(/[^\x20-\x7e]/g, ' ').slice(0, 120)}`));
    });
    s.on('error', () => finish(fail('INTERNAL', 'hyprctl: socket error')));
  });
}
