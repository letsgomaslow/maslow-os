// Kiosk operating-mode presets (design/WAVE2.md §1).
//
// A preset is a named bundle Hub switches as one. It sits on top of the wave-1 access modes
// (modes.mjs), which stay the engine's enforcement primitive: a preset picks one access mode and
// can only narrow what that mode allows. Owner presets (`settings.presets.custom`) can only be
// equal to or narrower than the built-in they are based on.
//
// Pure functions; everything fails closed: an unknown preset, profile or value gives the
// narrowest answer. Lane `modes` imports only protocol.mjs, log.mjs, risk/categories.mjs and the
// wave-1 access/modes.mjs (read only).

import { MODES } from '../protocol.mjs';
import { LEVEL_RANK } from '../risk/categories.mjs';
import { safeText } from '../log.mjs';
import { ACCESS_MODES, PROFILES, isWider } from './modes.mjs';

const freeze = (a) => Object.freeze(a);

export const PRESET_IDS = freeze(['lockdown', 'browser', 'presenter', 'staff_desktop', 'desktop', 'open']);
/** On a kiosk the boot preset is one of these (or an owner preset based on one of them). */
export const KIOSK_BOOT_PRESETS = freeze(['lockdown', 'browser']);
/**
 * Open exploration mode (decisions.md 2026-12-23 12:35). On a kiosk it exists only when the
 * settings name it as the boot preset (`presets.boot: "open"` or an owner preset based on it):
 * then it boots, and the strict presets stay one tap away. Without that choice a kiosk never
 * offers it (kioskOpenChosen).
 */
export const OPEN_PRESET = 'open';
/** Owner presets: at most this many, ids `c-<a-z0-9->`. */
export const MAX_CUSTOM_PRESETS = 6;
export const CUSTOM_ID_RE = /^c-[a-z0-9][a-z0-9-]{0,29}$/;
/** Keys an owner preset may set (everything else comes from its base). */
export const CUSTOM_KEYS = freeze(['id', 'label', 'base', 'handsModes', 'workspaces', 'apps', 'voice', 'approvals', 'mcp', 'memory', 'open']);

/** Each scale is narrowest first; a preset may only move left of its base. */
export const VOICE_LEVELS = freeze(['off', 'narrow', 'full']);
/** `none`: nothing can be approved (Guide); `staff`: only in a staff session; `anyone`: anyone's tap. */
export const APPROVALS = freeze(['none', 'staff', 'anyone']);
export const MCP_LEVELS = freeze(['off', 'staff', 'on']);
export const MEMORY_LEVELS = freeze(['off', 'replay', 'record']);
export const BRAIN_LEVELS = freeze(['public', 'staff', 'any']);
/**
 * Where Hands is started from (`presetAllowsStart`); protocol SOURCES plus `touch` (Hub, overlay).
 * `typed` (wave 3 §6): a person typed the goal at the screen, so it is never refused as a voice start.
 */
export const START_SOURCES = freeze(['touch', 'voice', 'cli', 'mcp', 'typed']);

const SCALES = { voice: VOICE_LEVELS, approvals: APPROVALS, mcp: MCP_LEVELS, memory: MEMORY_LEVELS, brains: BRAIN_LEVELS };
const rank = (scale, v) => SCALES[scale].indexOf(v);
const MODE_RANK = Object.freeze(Object.fromEntries(ACCESS_MODES.map((m, i) => [m, i])));

const SLOTS = freeze([4, 5, 7, 8]);
const MAX_WORKSPACES = 20;
const MAX_APPS = 50;
const MAX_APP_ENTRY = 100;
/** The overlay chip shows at most 32 characters (WAVE2 §6, protocol PRESET_LABEL_MAX); longer is refused. */
const MAX_LABEL = 32;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const row = (o) => Object.freeze({ open: false, ...o, profiles: freeze(o.profiles), handsModes: freeze(o.handsModes),
  workspaces: o.workspaces ? freeze(o.workspaces) : null, apps: o.apps ? freeze(o.apps) : null,
  voice: typeof o.voice === 'object' ? Object.freeze({ ...o.voice }) : o.voice });

/**
 * The §1.1 table. `voice` may differ per profile (`{kiosk, desktop}`); presetsFor() resolves it.
 * `workspaces`/`apps` null: whatever the access mode allows (presenter's slots are its own).
 */
export const BUILTIN_PRESETS = Object.freeze({
  lockdown: row({
    id: 'lockdown', label: 'Visitors, show only', profiles: ['kiosk', 'desktop'], access: 'browser',
    handsModes: ['guide'], workspaces: null, apps: null, brains: 'public', voice: 'narrow',
    approvals: 'none', mcp: 'off', memory: 'off', staff: false, needsPresenter: false,
  }),
  browser: row({
    id: 'browser', label: 'Browser only', profiles: ['kiosk', 'desktop'], access: 'browser',
    handsModes: ['guide', 'do', 'dry_run'], workspaces: null, apps: null, brains: 'staff',
    voice: { kiosk: 'narrow', desktop: 'full' }, approvals: 'anyone', mcp: 'staff', memory: 'record',
    staff: false, needsPresenter: false,
  }),
  presenter: row({
    id: 'presenter', label: 'Presenter', profiles: ['kiosk'], access: 'presenter',
    handsModes: ['guide', 'do'], workspaces: [...SLOTS], apps: null, brains: 'staff', voice: 'narrow',
    approvals: 'anyone', mcp: 'staff', memory: 'record', staff: false, needsPresenter: true,
  }),
  staff_desktop: row({
    id: 'staff_desktop', label: 'Staff, whole desktop', profiles: ['kiosk'], access: 'full_desktop',
    handsModes: [...MODES], workspaces: null, apps: null, brains: 'staff', voice: 'full',
    approvals: 'staff', mcp: 'staff', memory: 'record', staff: true, needsPresenter: false,
  }),
  desktop: row({
    id: 'desktop', label: 'Whole desktop', profiles: ['desktop'], access: 'full_desktop',
    handsModes: [...MODES], workspaces: null, apps: null, brains: 'any', voice: 'full',
    approvals: 'anyone', mcp: 'on', memory: 'record', staff: false, needsPresenter: false,
  }),
  // decisions.md 2026-12-23 12:35 (owner): Open exploration. Any http(s) site in the Hands browser
  // (search first when no site is named, links and new tabs followed), any app this access mode
  // reaches without a first-use card (a kiosk: never workspace 1 or the kiosk app), Do by default
  // for Voice, no staff session or unlock. `open: true` is what the engine reads for all of that;
  // the trust layer and the lead floor stay (risk/floor.mjs OPEN_ASK_CATEGORIES).
  open: row({
    id: 'open', label: 'Open exploration', profiles: ['kiosk', 'desktop'], access: 'full_desktop',
    handsModes: [...MODES], workspaces: null, apps: null, brains: 'any', voice: 'full',
    approvals: 'anyone', mcp: 'on', memory: 'record', staff: false, needsPresenter: false, open: true,
  }),
});

const profileOk = (p) => (PROFILES.includes(p) ? p : 'kiosk');

/**
 * Default `presets` settings: a kiosk boots `browser` (today's behaviour), a desktop boots
 * `open` (owner, 2026-12-25: "Desktop mode is full on, full control"; site and app limits are for
 * kiosks). It was `desktop` before; preset-state.mjs moves a desktop left on it to Open once.
 * @param {'kiosk'|'desktop'} profile
 */
export function defaultsPresets(profile) {
  return { boot: profile === 'desktop' ? OPEN_PRESET : 'browser', custom: [] };
}

/**
 * The voice level of a preset on a profile; an unknown value is `off` (narrowest).
 * @param {object} preset
 * @param {'kiosk'|'desktop'} profile
 * @returns {'full'|'narrow'|'off'}
 */
export function presetVoice(preset, profile) {
  let v = preset?.voice;
  if (v && typeof v === 'object') v = v[profileOk(profile)];
  return VOICE_LEVELS.includes(v) ? v : 'off';
}

/** A built-in row as a Preset for `profile` (null when the profile cannot use it). */
function builtinFor(id, profile) {
  const b = Object.hasOwn(BUILTIN_PRESETS, id) ? BUILTIN_PRESETS[id] : null;
  if (!b || !b.profiles.includes(profile)) return null;
  return {
    id: b.id, label: b.label, base: b.id, access: b.access, handsModes: [...b.handsModes],
    workspaces: b.workspaces ? [...b.workspaces] : null, apps: b.apps ? [...b.apps] : null,
    brains: b.brains, voice: presetVoice(b, profile), approvals: b.approvals, mcp: b.mcp, memory: b.memory,
    staff: b.staff, needsPresenter: b.needsPresenter, open: b.open === true, builtin: true,
  };
}

/**
 * Has this kiosk's owner chosen Open mode (decisions.md 2026-12-23 12:35)? Only by naming it as
 * the boot preset: `presets.boot` is `open`, or an owner preset whose base is `open`. A desktop
 * needs no choice (Open is one of its presets).
 * @param {object} [settings]
 */
export function kioskOpenChosen(settings) {
  const pr = settings?.presets;
  if (!pr || typeof pr !== 'object' || typeof pr.boot !== 'string') return false;
  if (pr.boot === OPEN_PRESET) return true;
  const c = Array.isArray(pr.custom) ? pr.custom.find((x) => x && typeof x === 'object' && x.id === pr.boot) : null;
  return !!c && c.base === OPEN_PRESET;
}

/** Does this device offer the Open preset (and presets based on it)? */
export function openOffered(profile, settings) {
  return profileOk(profile) === 'desktop' || kioskOpenChosen(settings);
}

/** Is this preset Open mode (any site, auto app grants, the asking floor)? */
export function presetOpen(preset) {
  return !!preset && typeof preset === 'object' && preset.open === true;
}

const lc = (s) => String(s).toLowerCase();

/** Everything wrong with one owner preset (prefix `presets.custom[i]`). */
function customProblems(c, i, profile, seen) {
  const at = `presets.custom[${i}]`;
  if (!c || typeof c !== 'object' || Array.isArray(c)) return [`${at}: not an object`];
  const v = [];
  for (const k of Object.keys(c)) if (!CUSTOM_KEYS.includes(k)) v.push(`${at}.${k}: unknown key`);
  if (typeof c.id !== 'string' || !CUSTOM_ID_RE.test(c.id)) v.push(`${at}.id: must be c-<a-z0-9->`);
  else if (seen.has(c.id)) v.push(`${at}.id: duplicate`);
  if (typeof c.label !== 'string' || !c.label.trim() || Array.from(c.label).length > MAX_LABEL || CONTROL_RE.test(c.label)) {
    v.push(`${at}.label: not a short label`);
  }
  const base = typeof c.base === 'string' ? builtinFor(c.base, profile) : null;
  if (!base) return [...v, `${at}.base: not a built-in ${profile} preset`];
  if (c.handsModes !== undefined) {
    if (!Array.isArray(c.handsModes) || !c.handsModes.length || c.handsModes.some((m) => !MODES.includes(m))
      || new Set(c.handsModes).size !== c.handsModes.length) v.push(`${at}.handsModes: not a list of Hands modes`);
    else if (c.handsModes.some((m) => !base.handsModes.includes(m))) v.push(`${at}.handsModes: wider than ${base.id}`);
  }
  if (c.workspaces !== undefined) {
    if (c.workspaces === null) {
      if (base.workspaces !== null) v.push(`${at}.workspaces: wider than ${base.id}`);
    } else if (!Array.isArray(c.workspaces) || c.workspaces.length > MAX_WORKSPACES
      || c.workspaces.some((w) => !Number.isSafeInteger(w) || w < 1 || w > 99)) {
      v.push(`${at}.workspaces: not a list of workspace numbers`);
    } else if (base.workspaces && c.workspaces.some((w) => !base.workspaces.includes(w))) {
      v.push(`${at}.workspaces: wider than ${base.id}`);
    }
  }
  if (c.apps !== undefined) {
    if (c.apps === null) {
      if (base.apps !== null) v.push(`${at}.apps: wider than ${base.id}`);
    } else if (!Array.isArray(c.apps) || c.apps.length > MAX_APPS
      || c.apps.some((a) => typeof a !== 'string' || !a.trim() || a.length > MAX_APP_ENTRY || CONTROL_RE.test(a))) {
      v.push(`${at}.apps: not a list of app ids`);
    } else if (base.apps && c.apps.some((a) => !base.apps.map(lc).includes(lc(a)))) {
      v.push(`${at}.apps: wider than ${base.id}`);
    }
  }
  for (const k of ['voice', 'approvals', 'mcp', 'memory']) {
    if (c[k] === undefined) continue;
    if (rank(k, c[k]) < 0) v.push(`${at}.${k}: unknown value`);
    else if (rank(k, c[k]) > rank(k, base[k])) v.push(`${at}.${k}: wider than ${base.id}`);
  }
  if (c.open !== undefined) {
    if (typeof c.open !== 'boolean') v.push(`${at}.open: not true or false`);
    else if (c.open && !base.open) v.push(`${at}.open: wider than ${base.id}`);
  }
  return v;
}

/** An owner preset resolved over its base (call only after customProblems found nothing). */
function resolveCustom(c, profile) {
  const base = builtinFor(c.base, profile);
  const out = { ...base, id: c.id, label: safeText(c.label, MAX_LABEL), base: base.id, builtin: false };
  if (c.handsModes !== undefined) out.handsModes = MODES.filter((m) => c.handsModes.includes(m));
  if (c.workspaces !== undefined) out.workspaces = c.workspaces === null ? null : [...new Set(c.workspaces)];
  if (c.apps !== undefined) out.apps = c.apps === null ? null : [...new Set(c.apps)];
  for (const k of ['voice', 'approvals', 'mcp', 'memory']) if (c[k] !== undefined) out[k] = c[k];
  if (c.open !== undefined) out.open = c.open === true;
  return out;
}

/** Is this preset allowed to be the boot preset on `profile`? */
function bootable(p, profile) {
  if (!p || p.staff || p.needsPresenter) return false;
  return profile !== 'kiosk' || KIOSK_BOOT_PRESETS.includes(p.base) || p.base === OPEN_PRESET;
}

/**
 * Everything wrong with `settings.presets`, floor rules included. Empty means valid.
 * Owner presets may only narrow their base; on a kiosk the boot preset is `lockdown` or
 * `browser` (or an owner preset based on one of them); no boot preset needs staff or presenter.
 * @param {object|undefined} presets
 * @param {{profile?: string}} [ctx]
 * @returns {string[]}
 */
export function validatePresets(presets, { profile = 'kiosk' } = {}) {
  const v = [];
  if (!PROFILES.includes(profile)) v.push('profile: unknown');
  const p = profileOk(profile);
  if (presets === undefined) return v;
  if (presets === null || typeof presets !== 'object' || Array.isArray(presets)) return [...v, 'presets: not an object'];
  for (const k of Object.keys(presets)) if (k !== 'boot' && k !== 'custom') v.push(`presets.${k}: unknown key`);
  const ok = [];
  if (presets.custom !== undefined) {
    if (!Array.isArray(presets.custom)) v.push('presets.custom: not a list');
    else {
      if (presets.custom.length > MAX_CUSTOM_PRESETS) v.push(`presets.custom: more than ${MAX_CUSTOM_PRESETS}`);
      const seen = new Set(PRESET_IDS);
      presets.custom.forEach((c, i) => {
        const pr = customProblems(c, i, p, seen);
        if (c && typeof c.id === 'string') seen.add(c.id);
        if (pr.length) v.push(...pr);
        else ok.push(resolveCustom(c, p));
      });
    }
  }
  if (presets.boot !== undefined) {
    const all = [...PRESET_IDS.map((id) => builtinFor(id, p)).filter(Boolean), ...ok];
    const b = typeof presets.boot === 'string' ? all.find((x) => x.id === presets.boot) : null;
    if (!b) v.push(`presets.boot: not a ${p} preset`);
    // decisions.md 2026-12-23 12:35: a kiosk boots wider than browser only to `open`, named here
    else if (p === 'kiosk' && !KIOSK_BOOT_PRESETS.includes(b.base) && b.base !== OPEN_PRESET) {
      v.push('presets.boot: a kiosk boots to lockdown or browser (or open, chosen by name)');
    }
    else if (!bootable(b, p)) v.push('presets.boot: needs staff or presenter, cannot boot');
  }
  return v;
}

/**
 * The presets this device offers: the built-ins for the profile, then the valid owner presets
 * (an invalid one is left out, never widened; at most MAX_CUSTOM_PRESETS).
 * @param {'kiosk'|'desktop'} profile
 * @param {object} [settings] full settings (reads `settings.presets.custom`)
 * @returns {Preset[]}
 *
 * @typedef {{id:string, label:string, base:string, access:'browser'|'presenter'|'full_desktop',
 *   handsModes:string[], workspaces:number[]|null, apps:string[]|null, brains:'public'|'staff'|'any',
 *   voice:'full'|'narrow'|'off', approvals:'none'|'anyone'|'staff', mcp:'off'|'staff'|'on',
 *   memory:'off'|'replay'|'record', staff:boolean, needsPresenter:boolean, open:boolean, builtin:boolean}} Preset
 */
export function presetsFor(profile, settings) {
  const p = profileOk(profile);
  // a kiosk offers Open (and presets based on it) only when its settings chose it (kioskOpenChosen)
  const offered = (x) => x.base !== OPEN_PRESET || openOffered(p, settings);
  const out = PRESET_IDS.map((id) => builtinFor(id, p)).filter(Boolean).filter(offered);
  const custom = settings?.presets?.custom;
  if (!Array.isArray(custom)) return out;
  const seen = new Set(PRESET_IDS);
  for (const [i, c] of custom.slice(0, MAX_CUSTOM_PRESETS).entries()) {
    const ok = customProblems(c, i, p, seen).length === 0;
    if (c && typeof c.id === 'string') seen.add(c.id);
    if (ok) {
      const r = resolveCustom(c, p);
      if (offered(r)) out.push(r);
    }
  }
  return out;
}

/** @returns {Preset|null} */
export function presetById(id, profile, settings) {
  if (typeof id !== 'string') return null;
  return presetsFor(profile, settings).find((x) => x.id === id) ?? null;
}

/**
 * The built-in preset with this access mode, for the wave-1 `access {mode}` op alias (§1.2):
 * browser → `browser`, presenter → `presenter`, full_desktop → `staff_desktop` (kiosk) or
 * `desktop` (desktop). Null when the profile has none.
 */
export function builtinForAccess(mode, profile) {
  const p = profileOk(profile);
  const id = { browser: 'browser', presenter: 'presenter', full_desktop: p === 'kiosk' ? 'staff_desktop' : 'desktop' }[mode];
  return id ? builtinFor(id, p) : null;
}

const resolve = (x, profile) => (typeof x === 'string' ? builtinFor(x, profileOk(profile)) : x && typeof x === 'object' ? x : null);

const subsetOf = (a, b, norm = (s) => s) => {
  if (b === null || b === undefined) return true; // b allows everything
  if (a === null || a === undefined) return false;
  const bs = new Set(b.map(norm));
  return a.every((x) => bs.has(norm(x)));
};

/** Show only: Guide alone, nothing can be approved, no outside tools, no saved steps (`lockdown` and its kind). */
const showOnly = (p) => Array.isArray(p.handsModes) && p.handsModes.every((m) => m === 'guide')
  && p.approvals === 'none' && p.mcp === 'off' && p.memory === 'off';

/**
 * Does `a`'s workspace or app list reach no further than `b`'s (review wave 2 #5)? A null list
 * means "whatever the access mode allows", which is no list at all on the `browser` access mode:
 * it reaches only the demo / Hands Chrome, the kiosk's own surface, never a desktop window. So
 * - a `browser`-mode preset's null `workspaces` is within any preset of a wider access mode
 *   (`browser` is the floor of the access-mode order, wave 1 §1.1);
 * - its null `apps` is within a wider preset's list when that list names no `web:` site (the list
 *   only limits desktop windows, which `browser` never reaches);
 * - a show-only `browser` preset (Guide alone, no approvals) is within anything on both: it can
 *   change nothing anywhere, so "Lock down now" is always a narrowing (§1.2).
 */
function whereWithin(a, b, key, norm) {
  if (subsetOf(a[key], b[key], norm)) return true;
  if ((a[key] !== null && a[key] !== undefined) || a.access !== 'browser') return false;
  if (showOnly(a)) return true;
  if (!isWider(b.access, 'browser')) return false;
  if (key === 'workspaces') return true;
  return Array.isArray(b.apps) && !b.apps.some((x) => typeof x === 'string' && lc(x).startsWith('web:'));
}

/**
 * Rank on a scale for comparing presets. In a staff preset every touch is the operator's
 * (decisions.md R2#9), so its `approvals:'staff'` reaches as far as `anyone`; elsewhere `staff`
 * approvals are a real narrowing.
 */
function scaleRank(k, p) {
  if (k === 'approvals' && p.staff === true && p.approvals === 'staff') return rank(k, 'anyone');
  return rank(k, p[k]);
}

/**
 * True when `a` reaches no more than `b` on every dimension (access mode, Hands modes,
 * workspaces, apps, brains, voice, approvals, outside tools, saved steps).
 * @param {Preset} a
 * @param {Preset} b
 */
export function isNarrowerOrEqual(a, b) {
  if (!a || !b) return false;
  // Open mode reaches every site and every app without a card: only another Open preset covers it
  if (presetOpen(a) && !presetOpen(b)) return false;
  if (!(a.access in MODE_RANK) || !(b.access in MODE_RANK) || isWider(a.access, b.access)) return false;
  if (!Array.isArray(a.handsModes) || !subsetOf(a.handsModes, b.handsModes ?? [])) return false;
  if (!whereWithin(a, b, 'workspaces')) return false;
  if (!whereWithin(a, b, 'apps', lc)) return false;
  for (const k of Object.keys(SCALES)) {
    const ra = scaleRank(k, a);
    const rb = scaleRank(k, b);
    if (ra < 0 || rb < 0 || ra > rb) return false;
  }
  return true;
}

/**
 * May Hub switch to `to` now (§1.2)? Narrowing is always allowed, even with the Hands page locked;
 * widening needs an unlocked page. A staff preset needs a staff session, `presenter` needs the
 * presenter toggle, and nothing above `maxMode` is allowed, narrowing or not.
 * `to`/`from` are Presets (or built-in ids).
 * @returns {{ok:true, narrowing:boolean}|{ok:false, why:'locked'|'needs_staff'|'needs_presenter'|'above_max'|'unknown'}}
 */
export function canSwitch(to, { from, profile = 'kiosk', staff = false, unlocked = false, presenterOn = false, maxMode = 'full_desktop' } = {}) {
  const t = resolve(to, profile);
  if (!t || !PRESET_IDS.includes(t.base) || !(t.access in MODE_RANK)) return { ok: false, why: 'unknown' };
  const b = BUILTIN_PRESETS[t.base];
  if (!b.profiles.includes(profileOk(profile))) return { ok: false, why: 'unknown' };
  const max = maxMode in MODE_RANK ? maxMode : 'browser';
  if (isWider(t.access, max)) return { ok: false, why: 'above_max' };
  const f = resolve(from, profile);
  const narrowing = isNarrowerOrEqual(t, f);
  if (!narrowing && unlocked !== true) return { ok: false, why: 'locked' };
  if ((t.staff || b.staff) && staff !== true) return { ok: false, why: 'needs_staff' };
  if ((t.needsPresenter || b.needsPresenter) && presenterOn !== true) return { ok: false, why: 'needs_presenter' };
  return { ok: true, narrowing };
}

/** `web:<origin>` / `cls:<class>` / bare class, compared case-insensitively. */
function appMatches(entry, target) {
  const e = lc(entry).trim();
  const cls = lc(target?.cls ?? '');
  const appId = lc(target?.appId ?? '');
  return (appId && e === appId) || (cls && (e === `cls:${cls}` || e === cls));
}

/**
 * Does the preset let Hands use this target (on top of modes.checkTarget)?
 * - `workspaces`: the target's workspace must be listed (every route);
 * - `apps`: a desktop-route target must match a `cls:`/bare-class entry or its appId; a Hands
 *   browser (CDP) target is governed by the site list unless the list names `web:` origins,
 *   then its origin must be one of them.
 * Fails closed: no preset, or no target, is `preset_app`.
 * @param {{cls?:string, appId?:string, workspace?:number, route?:string}} target modes.mjs Target
 * @param {Preset} preset
 * @returns {{ok:true}|{ok:false, reason:'preset_app'|'preset_workspace'}}
 */
export function presetAllowsTarget(target, preset) {
  if (!preset || typeof preset !== 'object' || !target || typeof target !== 'object') return { ok: false, reason: 'preset_app' };
  if (Array.isArray(preset.workspaces) && !preset.workspaces.includes(Number(target.workspace))) {
    return { ok: false, reason: 'preset_workspace' };
  }
  if (preset.workspaces !== null && !Array.isArray(preset.workspaces)) return { ok: false, reason: 'preset_workspace' };
  if (preset.apps === null) return { ok: true };
  if (!Array.isArray(preset.apps)) return { ok: false, reason: 'preset_app' };
  if (target.route === 'cdp') {
    const web = preset.apps.filter((a) => lc(a).startsWith('web:'));
    return !web.length || web.some((a) => appMatches(a, target)) ? { ok: true } : { ok: false, reason: 'preset_app' };
  }
  return preset.apps.some((a) => !lc(a).startsWith('web:') && appMatches(a, target)) ? { ok: true } : { ok: false, reason: 'preset_app' };
}

/**
 * May a run start in this preset? The Hands mode must be one of the preset's, and a run started
 * by voice is refused when the preset's voice is `off`.
 * @param {{mode:string, source:'touch'|'voice'|'cli'|'mcp'|'typed'}} start
 * @param {Preset} preset (resolved for the profile: presetsFor / presetById)
 * @returns {{ok:true}|{ok:false, code:'PRESET_LIMIT', reason:string}}
 */
export function presetAllowsStart({ mode, source } = {}, preset) {
  const no = (reason) => ({ ok: false, code: 'PRESET_LIMIT', reason });
  if (!preset || typeof preset !== 'object' || !Array.isArray(preset.handsModes)) return no('preset_unknown');
  if (!START_SOURCES.includes(source)) return no('preset_source');
  if (!MODES.includes(mode) || !preset.handsModes.includes(mode)) return no('preset_mode');
  if (source === 'voice' && preset.voice !== 'narrow' && preset.voice !== 'full') return no('preset_voice');
  return { ok: true };
}

/**
 * Brain slot for a run: `public` always public; `staff` the staff brain only in a staff session
 * with the staff audience; `any` follows the audience (a desktop's own person). The owner
 * audience (a desktop, 2026-12-26) keeps the owner's brain for every preset but a `public` one.
 * @param {Preset} preset
 * @param {{audience?:'public'|'staff'|'owner', staff?:boolean}} o
 * @returns {'public'|'staff'|'owner'}
 */
export function presetBrainSlot(preset, { audience = 'public', staff = false } = {}) {
  if (audience === 'owner') return preset?.brains === 'public' ? 'public' : 'owner';
  if (audience !== 'staff') return 'public';
  if (preset?.brains === 'any') return 'staff';
  if (preset?.brains === 'staff' && staff === true) return 'staff';
  return 'public';
}

const BLOCK_REASON = Object.freeze({ none: 'preset_approvals', staff: 'preset_staff' });

/**
 * Raise an assessment for the preset; it never lowers one. A confirm-level step becomes `block`
 * when nothing may be approved (`approvals:'none'`, reason `preset_approvals`) or when approvals
 * are staff only and there is no staff session (reason `preset_staff`). No preset, or a level it
 * does not know, is `block` (`preset_unknown`).
 * @param {object} assessment types.md Assessment
 * @param {Preset} preset
 * @param {{staff?:boolean}} [o]
 * @returns {object} Assessment
 */
export function presetRaise(assessment, preset, { staff = false } = {}) {
  const a = assessment && typeof assessment === 'object' ? assessment : { level: 'block', category: 'standardInput', reason: 'bad_assessment' };
  const block = (reason) => ({ ...a, level: 'block', reason, card: null, permit: null, confirmBy: 'touch_only' });
  if (!(a.level in LEVEL_RANK)) return block('preset_unknown');
  if (a.level === 'block') return a;
  if (!preset || typeof preset !== 'object' || !APPROVALS.includes(preset.approvals)) return block('preset_unknown');
  if (a.level !== 'confirm') return a;
  if (preset.approvals === 'none') return block(BLOCK_REASON.none);
  if (preset.approvals === 'staff' && staff !== true) return block(BLOCK_REASON.staff);
  return a;
}

/** `{id, label}` for status.json `access.preset` and `ui.access.presetLabel`. */
export function presetUi(preset) {
  if (!preset || typeof preset !== 'object' || typeof preset.id !== 'string') return { id: null, label: '' };
  return { id: preset.id, label: safeText(preset.label, MAX_LABEL) };
}
