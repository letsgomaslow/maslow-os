// The current preset (design/WAVE2.md §1.2).
//
// `$XDG_RUNTIME_DIR/maslow-hands/preset.json` = {id, setBy, at, staff} (0600, tmpfs), so every
// boot starts at `settings.presets.boot`; a missing, unreadable or invalid file also means the
// boot preset. Next to it, `voice.json` = {voice, preset, at, profile, orbFullscreen} tells the
// Voice patch how much Voice may do, whether this is a desktop (routing on) and whether the orb may
// go full-screen (wave 3 §0, §4.3; the orb patch fails closed on a missing file).
//
// The preset sits on top of the wave-1 access state (runtime.mjs, injected as `accessState`): every
// change here also sets the access mode, so the engine's enforcement stays the access mode, and
// whenever the two disagree (the access state expired or was reset under us) the preset returns
// to the boot preset. Only Hub switches (the engine checks isHubPeer before calling set()). A staff
// preset ends with the staff session: endStaff(), the STAFF_MAX_S backstop or an engine restart.

import * as nodeFs from 'node:fs';
import { join, dirname } from 'node:path';
import * as paths from '../paths.mjs';
import { STAFF_MAX_S } from '../protocol.mjs';
import { effectiveAccess, profileOf, isWider } from './modes.mjs';
import { presetById, defaultsPresets, validatePresets, canSwitch, presetVoice, presetOpen, KIOSK_BOOT_PRESETS, OPEN_PRESET } from './presets.mjs';
import { orbFullscreenAllowed } from './orb-policy.mjs';

export const PRESET_FILE = 'preset.json';
export const VOICE_FILE = 'voice.json';
/** Who may switch through set(). Boot, staff end and expiry are written by this module only. */
export const SET_BY = Object.freeze(['hub']);
/** `by` values of a preset activity line (`migrate`: the one-time Whole desktop to Open move). */
export const LINE_BY = Object.freeze(['hub', 'boot', 'staff_end', 'expiry', 'migrate']);
/**
 * Marker in the state dir (not tmpfs): the one-time move from Whole desktop to Open has been
 * looked at on this desktop (2026-12-25, owner: desktop is full control). Written the first time
 * an engine starts on a desktop whose boot preset is Open, whatever the preset was then.
 */
export const OPEN_MIGRATION_MARK = 'preset-open-migrated';

/**
 * One activity line per switch (§1.2).
 * @param {{from:string|null, to:string, by:string, staff?:boolean, at?:string}} o
 */
export function presetLine({ from = null, to, by, staff = false, at } = {}) {
  return {
    kind: 'preset',
    from: typeof from === 'string' ? from : null,
    to: typeof to === 'string' ? to : null,
    by: LINE_BY.includes(by) ? by : 'boot',
    staff: staff === true,
    at: typeof at === 'string' ? at : new Date().toISOString(),
  };
}

/**
 * @param {{env?: NodeJS.ProcessEnv, fs?: typeof nodeFs, clock?: () => number,
 *          settings: object|(() => object),
 *          accessState?: {get: () => {mode:string}, set: (mode:string, o:{by:string, staff?:boolean}) => {ok:boolean, error?:string}},
 *          onChange?: (line: object) => void}} deps
 *   settings or a getter (re-read on every call); `onChange` (optional) gets a presetLine for every
 *   change this module makes on its own (boot, staff end, expiry); set() returns its own result.
 */
export function createPresetState({ env = process.env, fs = nodeFs, clock = Date.now, settings, accessState = null, onChange = null } = {}) {
  const dir = paths.runtimeDir(env);
  const path = join(dir, PRESET_FILE);
  const markPath = join(paths.stateDir(env), OPEN_MIGRATION_MARK);
  const voicePath = join(dir, VOICE_FILE);
  const now = () => new Date(clock()).toISOString();

  const cfg = () => {
    const s = (typeof settings === 'function' ? settings() : settings) ?? {};
    const profile = profileOf(s, env);
    const maxMode = effectiveAccess(s.access, profile).maxMode;
    return { s, profile, maxMode };
  };

  /** The boot preset: settings when valid, else the default; never above maxMode. */
  function bootPreset(c = cfg()) {
    const { s, profile, maxMode } = c;
    const raw = s.presets;
    let id = defaultsPresets(profile).boot;
    if (raw && typeof raw === 'object' && typeof raw.boot === 'string' && validatePresets(raw, { profile }).length === 0) id = raw.boot;
    let p = presetById(id, profile, s);
    if (!p || isWider(p.access, maxMode)) p = presetById('browser', profile, s);
    // decisions.md 2026-12-23 12:35: `open` boots a kiosk only when its settings name it (presetById
    // offers it on a kiosk only then: presets.kioskOpenChosen)
    if (profile === 'kiosk' && !KIOSK_BOOT_PRESETS.includes(p.base) && p.base !== OPEN_PRESET) p = presetById('browser', profile, s);
    return p;
  }

  function read() {
    let o;
    try {
      o = JSON.parse(fs.readFileSync(path, 'utf8'));
    } catch {
      return null;
    }
    if (!o || typeof o !== 'object' || typeof o.id !== 'string' || typeof o.setBy !== 'string') return null;
    return { id: o.id, setBy: o.setBy, at: typeof o.at === 'string' ? o.at : null, staff: o.staff === true };
  }

  function writeJson(file, obj) {
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function voiceDoc(preset, c) {
    return {
      voice: presetVoice(preset, c.profile),
      preset: preset.id,
      profile: c.profile,
      orbFullscreen: orbFullscreenAllowed({ profile: c.profile, presetId: preset.id, presetBase: preset.base ?? null, settings: c.s }),
      // Open mode (decisions.md 2026-12-23 12:35): Voice asks Hands to do, not to show, unless the
      // person asks to be shown (voice-patch hands.py level 4 reads it; absent means as before)
      ...(presetOpen(preset) ? { defaultMode: 'do' } : {}),
    };
  }

  let lastVoice = '';
  function writeVoice(preset, profile, at, c = cfg()) {
    const doc = voiceDoc(preset, { ...c, profile });
    writeJson(voicePath, { ...doc, at });
    lastVoice = JSON.stringify(doc);
  }

  /**
   * Rewrite voice.json when what it says changed (settings reloaded: `orb.kioskFullscreen`, the
   * profile). Returns true when it wrote. A write failure leaves the old file (fails as before).
   */
  function refreshVoice() {
    const c = cfg();
    const cur = presetById(get().id, c.profile, c.s) ?? bootPreset(c);
    if (JSON.stringify(voiceDoc(cur, c)) === lastVoice) return false;
    try {
      writeVoice(cur, c.profile, now(), c);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Make the access mode match the preset (narrowing needs no staff; a staff preset passes it).
   * Open mode holds a kiosk's whole desktop without a staff session, so its access state carries
   * `open` (runtime.mjs); it is set again when the state lacks it (left over from a staff session).
   */
  function syncAccess(preset, staff) {
    if (!accessState) return { ok: true };
    const open = presetOpen(preset);
    let cur;
    try {
      cur = accessState.get();
    } catch {
      cur = null;
    }
    if (cur?.mode === preset.access && (!open || cur.open === true)) return { ok: true };
    return accessState.set(preset.access, { by: 'hub', staff: preset.staff ? staff === true : false, ...(open ? { open: true } : {}) });
  }

  /** Back to the boot preset; `by` is the activity line's `by`. */
  function reset(by, fromId, c = cfg()) {
    const p = bootPreset(c);
    const at = now();
    const st = { id: p.id, setBy: by, at, staff: false };
    try {
      writeJson(path, st);
      writeVoice(p, c.profile, at, c);
    } catch {
      // tmpfs write failed: get() still falls back to the boot preset
    }
    try {
      syncAccess(p, false);
    } catch {
      // the access state fails closed on its own
    }
    if (typeof onChange === 'function' && fromId !== p.id) {
      try {
        onChange(presetLine({ from: fromId ?? null, to: p.id, by, staff: false, at }));
      } catch {
        // auditing must not break switching
      }
    }
    return st;
  }

  function staffExpired(st) {
    const at = Date.parse(st.at ?? '');
    return !Number.isFinite(at) || clock() - at >= STAFF_MAX_S * 1000 || at > clock() + 60_000;
  }

  /** The current preset state, already narrowed to what settings and the access state allow now. */
  function get() {
    const c = cfg();
    const st = read();
    if (!st) {
      const p = bootPreset(c);
      // A kiosk's access state boots to `browser`; Open holds the whole desktop (runtime.mjs `open`).
      if (accessState && presetOpen(p)) {
        try {
          syncAccess(p, false);
        } catch {
          // the access state fails closed on its own
        }
      }
      return { id: p.id, setBy: 'boot', at: null, staff: false };
    }
    const p = presetById(st.id, c.profile, c.s);
    if (!p || isWider(p.access, c.maxMode)) return reset('boot', st.id, c);
    if (p.staff) {
      if (!st.staff) return reset('staff_end', st.id, c);
      if (staffExpired(st)) return reset('expiry', st.id, c);
    }
    if (accessState) {
      let acc;
      try {
        acc = accessState.get();
      } catch {
        acc = null;
      }
      const mode = acc?.mode ?? null;
      // The access state narrowed under us (its own staff end, maxMode, restart): follow it.
      if (mode !== p.access && !isWider(mode, p.access)) return reset(p.staff ? 'staff_end' : 'expiry', st.id, c);
      // The access mode is wider than the preset (set around us): narrow it to the preset's.
      // Open mode: a whole desktop still held by a staff session is re-held by Open (runtime.mjs).
      if (mode !== p.access || (presetOpen(p) && acc?.open !== true)) {
        let r;
        try {
          r = syncAccess(p, st.staff);
        } catch {
          r = null;
        }
        if (!r?.ok) return reset('boot', st.id, c);
      }
    }
    return { id: st.id, setBy: st.setBy, at: st.at, staff: st.staff };
  }

  /**
   * Switch preset (Hub only). Checks canSwitch, sets the access mode, then writes preset.json and
   * voice.json. `narrowed` is true when the switch reached less than before (stops a run).
   * @param {string} id
   * @param {{by:string, staff?:boolean, unlocked?:boolean, presenterOn?:boolean}} o
   * @returns {{ok:true, prev:string, narrowed:boolean}|{ok:false, error:string}}
   */
  function set(id, { by, staff = false, unlocked = false, presenterOn = false } = {}) {
    if (!SET_BY.includes(by)) return { ok: false, error: 'not_hub' };
    const c = cfg();
    const to = presetById(id, c.profile, c.s);
    if (!to) return { ok: false, error: 'unknown' };
    const prevId = get().id;
    const from = presetById(prevId, c.profile, c.s);
    const chk = canSwitch(to, { from, profile: c.profile, staff, unlocked, presenterOn, maxMode: c.maxMode });
    if (!chk.ok) return { ok: false, error: chk.why };
    let r;
    try {
      r = syncAccess(to, staff);
    } catch {
      r = { ok: false, error: 'write_failed' };
    }
    if (!r?.ok) return { ok: false, error: r?.error ?? 'access_failed' };
    const at = now();
    try {
      writeJson(path, { id: to.id, setBy: by, at, staff: staff === true });
      writeVoice(to, c.profile, at, c);
    } catch {
      return { ok: false, error: 'write_failed' };
    }
    return { ok: true, prev: prevId, narrowed: chk.narrowing && prevId !== to.id };
  }

  /** The staff session ended (Done, idle, 4 h, restart): a staff preset returns to the boot preset. */
  function endStaff() {
    const c = cfg();
    const st = read();
    const p = st ? presetById(st.id, c.profile, c.s) : null;
    if (st && (!p || p.staff)) return { changed: true, id: reset('staff_end', st.id, c).id };
    return { changed: false, id: get().id };
  }

  /**
   * 2026-12-25 (owner: "Desktop mode is full on, full control"): Open became the desktop's boot
   * preset. A desktop still on Whole desktop (`desktop`, left in preset.json from before) moves to
   * it once, logged as by "migrate". Only on the desktop profile (the kiosk flag makes profileOf
   * a kiosk), only when the boot preset now is Open, and only once: the state-dir marker is
   * written first, so a person who picks Whole desktop again keeps it. True when it moved.
   */
  function migrateToOpen(c, st) {
    if (c.profile !== 'desktop' || bootPreset(c).id !== OPEN_PRESET) return false;
    try {
      fs.readFileSync(markPath);
      return false;
    } catch { /* not looked at yet */ }
    try {
      writeJson(markPath, { at: now(), from: st?.id ?? null });
    } catch {
      return false; // without the marker it could happen again: leave the preset alone
    }
    if (st?.id !== 'desktop') return false;
    reset('migrate', st.id, c);
    return true;
  }

  // Engine start: a staff preset does not survive a restart, and voice.json and the access mode
  // are brought in line with the current preset.
  {
    const c = cfg();
    const st = read();
    const p = st ? presetById(st.id, c.profile, c.s) : null;
    if (st && p?.staff) reset('staff_end', st.id, c);
    else if (migrateToOpen(c, st)) { /* reset() wrote preset.json, voice.json and the access mode */ }
    else {
      const cur = presetById(get().id, c.profile, c.s) ?? bootPreset(c);
      try {
        writeVoice(cur, c.profile, now(), c);
      } catch {
        // tmpfs write failed: the Voice patch reads a missing voice.json as '' (no preset), which
        // never narrows Voice; the engine still enforces the preset itself (PRESET_LIMIT)
      }
      try {
        syncAccess(cur, false);
      } catch {
        // the access state fails closed on its own
      }
    }
  }

  return { get, set, endStaff, refreshVoice, path, voicePath };
}
