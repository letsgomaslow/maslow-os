// The current access mode (design/WAVE1-FULL-PRODUCT.md §1.2).
//
// `$XDG_RUNTIME_DIR/maslow-hands/access.json` = {mode, setBy, at, staff?} (0600). It is on tmpfs,
// so every boot starts at `bootMode`; a missing, unreadable or invalid file also means bootMode.
// Only Hub switches the mode (the engine checks the peer with peers.isHubPeer before calling
// set()). On a kiosk `full_desktop` needs a staff session and ends with it: endStaff(), the
// STAFF_MAX_S backstop, or an engine restart (createAccessState drops it).
// One exception (decisions.md 2026-12-23 12:35): the Open preset holds a kiosk's whole desktop
// with no staff session (`{open: true}` in access.json), and only while the kiosk's settings name
// Open as the boot preset (presets.kioskOpenChosen). Workspace 1 and the kiosk app stay outside it
// (modes.mjs outsideReason).

import * as nodeFs from 'node:fs';
import { join, dirname } from 'node:path';
import * as paths from '../paths.mjs';
import { STAFF_MAX_S } from '../protocol.mjs';
import { allowedModes, effectiveAccess, isWider, profileOf, ACCESS_MODES } from './modes.mjs';
import { kioskOpenChosen } from './presets.mjs';

export const ACCESS_FILE = 'access.json';
/** Who may set the mode through set(). Boot, staff end and expiry are written by this module only. */
export const SET_BY = Object.freeze(['hub']);

/** Kiosk full desktop is tied to a staff session (§1.2). */
export function needsStaff(profile, mode) {
  return profile === 'kiosk' && mode === 'full_desktop';
}

/**
 * @param {{env?: NodeJS.ProcessEnv, fs?: typeof nodeFs, clock?: () => number,
 *          settings: object|(() => object)}} deps settings or a getter (re-read on every call)
 * @returns {{get: () => {mode:string, setBy:string, at:string|null, staff?:boolean},
 *            set: (mode:string, o:{by:string, staff?:boolean}) => {ok:true, mode:string, prev:string, narrowed:boolean}|{ok:false, error:string},
 *            endStaff: () => {changed:boolean, mode:string},
 *            path: string}}
 */
export function createAccessState({ env = process.env, fs = nodeFs, clock = Date.now, settings } = {}) {
  const path = join(paths.runtimeDir(env), ACCESS_FILE);
  const cfg = () => {
    const s = typeof settings === 'function' ? settings() : settings;
    const profile = profileOf(s, env);
    return { profile, access: effectiveAccess(s?.access, profile), raw: s?.access, openOk: kioskOpenChosen(s) };
  };
  /** A kiosk whole desktop held by Open mode (no staff session needed) while settings choose Open. */
  const heldByOpen = (st, c = cfg()) => st?.open === true && c.profile === 'kiosk' && c.openOk === true;
  const boot = (setBy = 'boot') => ({ mode: cfg().access.bootMode, setBy, at: null });

  function read() {
    let o;
    try {
      o = JSON.parse(fs.readFileSync(path, 'utf8'));
    } catch {
      return null;
    }
    if (!o || typeof o !== 'object' || !ACCESS_MODES.includes(o.mode) || typeof o.setBy !== 'string') return null;
    return { mode: o.mode, setBy: o.setBy, at: typeof o.at === 'string' ? o.at : null, staff: o.staff === true, open: o.open === true };
  }

  function write(state) {
    fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, path);
  }

  function reset(setBy) {
    const s = boot(setBy);
    s.at = new Date(clock()).toISOString();
    try {
      write(s);
    } catch {
      // tmpfs write failed: get() still falls back to bootMode
    }
    return s;
  }

  /** The current mode, already narrowed to what settings allow now (maxMode may have dropped). */
  function get() {
    const c = cfg();
    const { profile, raw } = c;
    const st = read();
    if (!st) return boot();
    if (!allowedModes(profile, raw).includes(st.mode)) return reset('settings');
    if (needsStaff(profile, st.mode) && heldByOpen(st, c)) return { mode: st.mode, setBy: st.setBy, at: st.at, open: true };
    if (needsStaff(profile, st.mode)) {
      const at = Date.parse(st.at ?? '');
      if (!st.staff || !Number.isFinite(at) || clock() - at >= STAFF_MAX_S * 1000 || at > clock() + 60_000) return reset('staff_end');
    }
    const out = { mode: st.mode, setBy: st.setBy, at: st.at };
    if (st.staff) out.staff = true;
    if (st.open) out.open = true;
    return out;
  }

  /**
   * @param {string} mode
   * @param {{by:string, staff?:boolean, open?:boolean}} o `open`: the Open preset holds this mode
   *   (preset-state.mjs); on a kiosk it stands in for the staff session only while the settings
   *   choose Open (kioskOpenChosen), and it ends nothing when a staff session ends.
   */
  function set(mode, { by, staff = false, open = false } = {}) {
    if (!SET_BY.includes(by)) return { ok: false, error: 'not_hub' };
    if (!ACCESS_MODES.includes(mode)) return { ok: false, error: 'unknown_mode' };
    const c = cfg();
    const { profile, raw } = c;
    if (!allowedModes(profile, raw).includes(mode)) return { ok: false, error: 'not_allowed_here' };
    const byOpen = open === true && needsStaff(profile, mode) && heldByOpen({ open: true }, c);
    if (needsStaff(profile, mode) && staff !== true && !byOpen) return { ok: false, error: 'needs_staff' };
    const prev = get().mode;
    const state = { mode, setBy: by, at: new Date(clock()).toISOString() };
    if (byOpen) state.open = true;
    else if (needsStaff(profile, mode)) state.staff = true;
    else if (open === true) state.open = true;
    try {
      write(state);
    } catch {
      return { ok: false, error: 'write_failed' };
    }
    return { ok: true, mode, prev, narrowed: isWider(prev, mode) };
  }

  /** The staff session ended (Done, idle, 4 h, restart): a staff-only mode returns to bootMode. */
  function endStaff() {
    const c = cfg();
    const st = read();
    if (st && needsStaff(c.profile, st.mode) && !heldByOpen(st, c)) return { changed: true, mode: reset('staff_end').mode };
    return { changed: false, mode: get().mode };
  }

  // An engine restart ends any staff session, so a staff-only mode does not survive it.
  {
    const st = read();
    if (st && needsStaff(cfg().profile, st.mode) && !heldByOpen(st)) reset('restart');
  }

  return { get, set, endStaff, path };
}
