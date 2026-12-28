// Access modes: which windows Hands may use on this device (design/WAVE1-FULL-PRODUCT.md §1, §4.8).
//
// Pure functions over Hyprland's JSON (`clients`, `monitors`, `workspaces`, `layers`), so the
// engine re-reads Hyprland before every observe and act and this file decides. It never talks
// to Hyprland itself. Everything fails closed: an unknown mode, profile or shape gives no targets.
// The one file it looks at is Omarchy's kiosk toggle flag (profileOf).
//
// Lane A imports only protocol.mjs, log.mjs, paths.mjs, risk/categories.mjs, risk/floor.mjs and
// its own files (spec §6), so the kiosk workspace constants below are a copy of cdp/windows.mjs;
// test/access-modes.test.mjs checks that the two agree.

import { statSync } from 'node:fs';
import { MAX_STEPS, MAX_TOKENS_PER_RUN, RUN_HARD_CAP_S, MAX_VOICE_RECTS } from '../protocol.mjs';
import { kioskFlag } from '../paths.mjs';
import { hardDenyReason } from '../risk/floor.mjs';
import { safeText } from '../log.mjs';

const freeze = (a) => Object.freeze(a);

export const PROFILES = freeze(['kiosk', 'desktop']);
/** Narrowest first: a later mode can reach everything an earlier one can. */
export const ACCESS_MODES = freeze(['browser', 'presenter', 'full_desktop']);
/** Modes each profile can use at all (`presenter` is a kiosk mode, §1.1). */
export const PROFILE_MODES = Object.freeze({
  kiosk: freeze(['browser', 'presenter', 'full_desktop']),
  desktop: freeze(['browser', 'full_desktop']),
});
const MODE_RANK = Object.freeze({ browser: 0, presenter: 1, full_desktop: 2 });

/** Same values as cdp/windows.mjs (checked by a test). */
export const SLOT_WORKSPACE_IDS = freeze([4, 5, 7, 8]);
export const KIOSK_APP_WORKSPACE = 1;
export const VOICE_WORKSPACE = 6;
export const PAYLOAD_CLASS = 'kiosk-payload';

/**
 * Window classes Hands never uses, on any profile, in any mode (§1.1). Compared case-insensitively;
 * an entry ending in `*` is a prefix. Settings can add to this list, never remove from it.
 * - Terminals: typing into one is running commands, outside every gate. Omarchy runs its TUIs
 *   (btop, about, the screensaver, `org.omarchy.terminal`) in a terminal with an `org.omarchy.*` app-id.
 * - Password managers, pinentry, keyring prompts and polkit agents.
 * - Hub and the shell (their layer surfaces are refused by checkPoint as well).
 * The vendor sign-in windows of the subscription brains are refused by isSignInClass().
 */
export const FLOOR_DENY_CLASSES = freeze([
  // terminals
  'Alacritty', 'kitty', 'foot', 'footclient', 'com.mitchellh.ghostty', 'org.gnome.Console',
  'org.gnome.Terminal', 'gnome-terminal-server', 'xterm', 'XTerm', 'UXTerm', 'org.wezfurlong.wezterm',
  'org.kde.konsole', 'konsole', 'xfce4-terminal', 'com.gexperts.Tilix', 'dev.warp.Warp', 'Terminator',
  'org.omarchy.*', 'TUI.*',
  // password managers and prompts
  'pinentry*', 'gcr-prompter', 'org.gnome.keyring.SystemPrompter', 'org.keepassxc.KeePassXC',
  'KeePassXC', '1Password', 'Bitwarden', 'polkit-gnome-authentication-agent-1',
  'org.kde.polkit-kde-authentication-agent-1', 'hyprpolkitagent', 'lxpolkit', 'polkit-mate-authentication-agent-1',
  // Hub and the shell
  'maslow-hub', 'org.maslow.hub', 'quickshell', 'org.quickshell',
]);

/** ERP window titles that are always ERP, whatever settings say (ERP pixels never leave the machine). */
export const FLOOR_ERP_TITLES = freeze(['Odoo', 'Infinite ERP', 'erp.infinitegrp.com', 'Mock ERP']);

/**
 * Full web browsers (review 2026-12-21 #2). Reached by pixels they have none of the protections the
 * Hands browser has over CDP: no site list, no hard-denied hosts, no login-page block, no network
 * write gate, and Hands cannot even see the address. So a browser window is never a desktop-route
 * target; web apps (Canva, Miro, a whiteboard) run in the Hands browser. Chrome `--app` windows
 * (`chrome-<host>_…`, one fixed site) are apps, not browsers, and stay usable unless the host is
 * hard-denied (isSignInClass).
 */
export const FLOOR_BROWSER_CLASSES = freeze([
  'google-chrome', 'google-chrome-stable', 'google-chrome-beta', 'google-chrome-unstable', 'chromium', 'chromium-browser',
  'firefox', 'firefox-esr', 'firefox-developer-edition', 'org.mozilla.firefox', 'librewolf', 'io.gitlab.librewolf-community',
  'floorp', 'waterfox', 'zen', 'zen-alpha', 'zen-browser', 'app.zen_browser.zen', 'brave-browser', 'brave-browser-beta',
  'microsoft-edge', 'microsoft-edge-stable', 'microsoft-edge-beta', 'vivaldi', 'vivaldi-stable', 'opera', 'thorium-browser',
  'helium', 'mullvad-browser', 'tor-browser', 'org.torproject.torbrowser-launcher', 'org.qutebrowser.qutebrowser',
  'qutebrowser', 'org.gnome.Epiphany', 'epiphany', 'falkon', 'org.kde.falkon', 'org.kde.konqueror', 'midori',
]);

/** Window class of the demo / Hands Chrome (cdp/windows.mjs DEMO_BROWSER_CLASS; checked by a test). */
export const DEMO_BROWSER_CLASS = 'kiosk-demo';

/** Layer levels that sit above windows (0 background and 1 bottom are below them). */
export const COVERING_LAYER_LEVELS = freeze([2, 3]);
/**
 * The Hands pointer layers (wave 2 §6, `maslow-hands-pointer`, one per monitor): full-screen
 * Overlay layers with an EMPTY input mask, so they never take a press. checkPoint skips them;
 * the overlay's reserved rects belong to the main window only and are never placed on them.
 */
export const INPUTLESS_LAYER_NAMESPACES = freeze(['maslow-hands-pointer']);
/**
 * Full-screen layer surfaces whose real input area is smaller than their geometry: the Hands
 * overlay (`maslow-hands`, a full-screen Overlay layer with an input mask) and its pointer
 * layers. checkPoint uses the rects the engine passes for the overlay; without rects the whole
 * surface counts (fail closed). All of them hide for a screenshot, so coverRects skips them.
 */
export const MASKED_LAYER_NAMESPACES = freeze(['maslow-hands', ...INPUTLESS_LAYER_NAMESPACES]);
/**
 * 2026-12-28: Maslow Voice's orb layer. Patched (voice-patch/orb, level 2) it is a full-screen,
 * mostly see-through Overlay layer. The orb reports the rects it draws and takes input in
 * (`voiceAreas`, layer px); checkPoint and coverRects count only those for this one layer, and
 * only when the report fits it (voiceLayerRects). Without one the whole layer counts (fail closed).
 */
export const VOICE_LAYER_NAMESPACE = 'maslow-voice';

/** Desktop and pixel run budgets (§4.6) and their floor caps; DOM runs keep protocol's. */
export const DESKTOP_BUDGETS = Object.freeze({ maxSteps: 80, maxTokens: 400_000, hardCapS: 1200 });
export const BUDGET_CAPS = Object.freeze({ maxSteps: 200, maxTokens: 2_000_000, hardCapS: 3600 });
export const DOM_BUDGETS = Object.freeze({ maxSteps: MAX_STEPS, maxTokens: MAX_TOKENS_PER_RUN, hardCapS: RUN_HARD_CAP_S });

const APP_GRANTS = freeze(['per_session', 'every_run']);
const ACCESS_KEYS = freeze(['bootMode', 'maxMode', 'denyClasses', 'denyTitles', 'erpTitles', 'appGrant', 'kioskAppAllowed']);
const MAX_LIST = 50;
const MAX_ENTRY = 100;
const CLASS_ENTRY_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,98}\*?$|^\*$/;

/**
 * Default `access` settings for a profile (§1.1). A desktop boots into full_desktop (owner,
 * decisions.md 18:20); a kiosk always boots into `browser`.
 * @param {'kiosk'|'desktop'} profile
 */
export function defaultsAccess(profile) {
  return {
    bootMode: profile === 'desktop' ? 'full_desktop' : 'browser',
    maxMode: 'full_desktop',
    denyClasses: ['org.keepassxc.KeePassXC', '1Password', 'Bitwarden'],
    denyTitles: [],
    erpTitles: [...FLOOR_ERP_TITLES],
    appGrant: 'per_session',
    kioskAppAllowed: false,
  };
}

/**
 * True while Omarchy's kiosk toggle flag exists (paths.kioskFlag). Fails closed: only "not there"
 * counts as off, so a flag that cannot be checked keeps the kiosk profile.
 * @param {NodeJS.ProcessEnv} [env] XDG_STATE_HOME / HOME point it at a temp dir in tests
 */
export function kioskToggleOn(env = process.env) {
  try {
    statSync(kioskFlag(env));
    return true;
  } catch (e) {
    return e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR';
  }
}

/**
 * `profile` as the engine reads it: missing means kiosk; anything unknown also means kiosk (narrowest).
 * The kiosk toggle flag wins over settings (HUB-PLAN §2 "Security gap"): any same-user process can
 * write `profile: "desktop"` into settings.json, and that must not open desktop access on a kiosk.
 * @param {object|undefined} settings
 * @param {NodeJS.ProcessEnv} [env]
 */
export function profileOf(settings, env = process.env) {
  if (kioskToggleOn(env)) return 'kiosk';
  return PROFILES.includes(settings?.profile) ? settings.profile : 'kiosk';
}

/**
 * Settings `access` merged over the profile defaults, with only well-formed values taken. Lists are
 * the union with the floor (settings only add). Used by everything below, so a bad value can
 * never widen access: it falls back to the default.
 * @param {object|undefined} access
 * @param {'kiosk'|'desktop'} profile
 */
export function effectiveAccess(access, profile) {
  const d = defaultsAccess(profile);
  const a = access && typeof access === 'object' && !Array.isArray(access) ? access : {};
  const modes = PROFILE_MODES[profile] ?? PROFILE_MODES.kiosk;
  const list = (v, base) => [...new Set([...base, ...(Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s && s.length <= MAX_ENTRY) : [])])];
  const out = {
    bootMode: modes.includes(a.bootMode) ? a.bootMode : d.bootMode,
    maxMode: modes.includes(a.maxMode) ? a.maxMode : d.maxMode,
    denyClasses: list(a.denyClasses, d.denyClasses),
    denyTitles: list(a.denyTitles, d.denyTitles),
    erpTitles: list(a.erpTitles, d.erpTitles),
    appGrant: APP_GRANTS.includes(a.appGrant) ? a.appGrant : d.appGrant,
    kioskAppAllowed: a.kioskAppAllowed === true,
  };
  if (profile === 'kiosk') out.bootMode = 'browser'; // floor
  if (MODE_RANK[out.bootMode] > MODE_RANK[out.maxMode]) out.bootMode = out.maxMode;
  return out;
}

/**
 * Everything wrong with `access` (settings.json), floor rules included. Empty means valid.
 * Floor: on a kiosk bootMode is `browser`; `presenter` is kiosk only; bootMode ≤ maxMode.
 * @param {object} access
 * @param {{profile?: string}} [ctx]
 * @returns {string[]}
 */
export function validateAccess(access, { profile = 'kiosk' } = {}) {
  const v = [];
  if (!PROFILES.includes(profile)) v.push('profile: unknown');
  if (access === undefined) return v;
  if (access === null || typeof access !== 'object' || Array.isArray(access)) return [...v, 'access: not an object'];
  const modes = PROFILE_MODES[profile] ?? PROFILE_MODES.kiosk;
  for (const k of Object.keys(access)) if (!ACCESS_KEYS.includes(k)) v.push(`access.${k}: unknown key`);
  for (const k of ['bootMode', 'maxMode']) {
    if (access[k] === undefined) continue;
    if (!ACCESS_MODES.includes(access[k])) v.push(`access.${k}: unknown mode`);
    else if (!modes.includes(access[k])) v.push(`access.${k}: ${access[k]} is not a ${profile} mode`);
  }
  if (profile === 'kiosk' && access.bootMode !== undefined && access.bootMode !== 'browser') {
    v.push('access.bootMode: a kiosk always boots to browser');
  }
  const boot = access.bootMode ?? defaultsAccess(profile).bootMode;
  const max = access.maxMode ?? 'full_desktop';
  if (boot in MODE_RANK && max in MODE_RANK && MODE_RANK[boot] > MODE_RANK[max]) v.push('access.bootMode: wider than maxMode');
  const checkList = (key, re) => {
    const l = access[key];
    if (l === undefined) return;
    if (!Array.isArray(l)) return v.push(`access.${key}: not a list`);
    if (l.length > MAX_LIST) v.push(`access.${key}: more than ${MAX_LIST}`);
    l.forEach((s, i) => {
      if (typeof s !== 'string' || !s.trim() || s.length > MAX_ENTRY) v.push(`access.${key}[${i}]: not a short string`);
      else if (re && !re.test(s)) v.push(`access.${key}[${i}]: bad class pattern`);
      else if (/[\u0000-\u001f\u007f]/.test(s)) v.push(`access.${key}[${i}]: control character`);
    });
  };
  checkList('denyClasses', CLASS_ENTRY_RE);
  checkList('denyTitles');
  checkList('erpTitles');
  if (access.appGrant !== undefined && !APP_GRANTS.includes(access.appGrant)) v.push('access.appGrant: unknown');
  if (access.kioskAppAllowed !== undefined && typeof access.kioskAppAllowed !== 'boolean') v.push('access.kioskAppAllowed: not a boolean');
  return v;
}

/**
 * Modes Hub may offer on this device: the profile's modes up to `maxMode`.
 * @param {string} profile
 * @param {object} access settings.access (raw or effective)
 * @returns {string[]}
 */
export function allowedModes(profile, access) {
  const p = PROFILES.includes(profile) ? profile : 'kiosk';
  const max = effectiveAccess(access, p).maxMode;
  return PROFILE_MODES[p].filter((m) => MODE_RANK[m] <= MODE_RANK[max]);
}

/** True when `wider` reaches more than `narrower`. */
export function isWider(wider, narrower) {
  return (MODE_RANK[wider] ?? -1) > (MODE_RANK[narrower] ?? -1);
}

// --- classes and titles --------------------------------------------------------------------

function classMatches(cls, pattern) {
  const c = String(cls ?? '').toLowerCase();
  const p = String(pattern ?? '').toLowerCase();
  if (!p) return false;
  if (p === '*') return true;
  return p.endsWith('*') ? c.startsWith(p.slice(0, -1)) : c === p;
}

/**
 * Chrome `--app` window of a host Hands may never touch: `chrome-<host>_<path>-Default` where
 * the URL is hard-denied (vendor sign-in pages of the subscription brains, payment hosts …).
 * A Claude artifact page (`/artifact/<id>`) is not a sign-in window.
 * @param {string} cls
 */
export function isSignInClass(cls) {
  const m = /^chrome-([a-z0-9.-]+(?::\d+)?)_(.*)-[A-Za-z0-9 ]+$/i.exec(String(cls ?? ''));
  if (!m) return false;
  const path = '/' + m[2].replace(/^_/, '').replaceAll('_', '/');
  return hardDenyReason(`https://${m[1]}${path}`) !== null;
}

/** Floor and settings deny classes. */
export function isDeniedClass(cls, access) {
  const extra = Array.isArray(access?.denyClasses) ? access.denyClasses : [];
  return [...FLOOR_DENY_CLASSES, ...extra].some((p) => classMatches(cls, p));
}

const titleHas = (title, list) => {
  const t = String(title ?? '').normalize('NFKC').toLowerCase();
  return list.some((s) => typeof s === 'string' && s.trim() && t.includes(s.normalize('NFKC').toLowerCase()));
};

/** A full web browser window (FLOOR_BROWSER_CLASSES); Chrome `--app` windows are not. */
export function isBrowserClass(cls) {
  return FLOOR_BROWSER_CLASSES.some((p) => classMatches(cls, p));
}

/** Title contains one of `denyTitles` (case-insensitive substring). */
export function isDeniedTitle(title, access) {
  return titleHas(title, Array.isArray(access?.denyTitles) ? access.denyTitles : []);
}

/**
 * The target shows the ERP: its title names the ERP (floor titles plus `erpTitles`), or it is a
 * Chrome app window on an ERP host (`erpHosts`, e.g. from config/odoo.json). Screenshots of it
 * never leave the machine (§2.2) and the pixel tools are refused on it (effects.mjs).
 * @param {{title?:string, cls?:string}} target
 * @param {object} [access]
 * @param {{erpHosts?: string[]}} [opts]
 */
export function isErpTarget(target, access, { erpHosts = [] } = {}) {
  if (!target) return false;
  const titles = [...FLOOR_ERP_TITLES, ...(Array.isArray(access?.erpTitles) ? access.erpTitles : [])];
  if (titleHas(target.title, titles)) return true;
  const m = /^chrome-([a-z0-9.-]+(?::\d+)?)_/i.exec(String(target.cls ?? ''));
  return !!m && erpHosts.some((h) => typeof h === 'string' && h && m[1].toLowerCase() === h.toLowerCase());
}

// --- targets -------------------------------------------------------------------------------

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Logical rect of a Hyprland client. */
export function clientRect(c) {
  return { x: num(c?.at?.[0]), y: num(c?.at?.[1]), w: num(c?.size?.[0]), h: num(c?.size?.[1]) };
}

/** Workspace ids shown right now: each monitor's active workspace, plus an open special workspace. */
export function visibleWorkspaces(monitors) {
  const ids = new Set();
  for (const m of Array.isArray(monitors) ? monitors : []) {
    if (m?.disabled === true || m?.dpmsStatus === false) continue;
    if (Number.isInteger(m?.activeWorkspace?.id)) ids.add(m.activeWorkspace.id);
    if (Number.isInteger(m?.specialWorkspace?.id) && m.specialWorkspace.name) ids.add(m.specialWorkspace.id);
  }
  return ids;
}

function monitorName(c, monitors, workspaces) {
  const ms = Array.isArray(monitors) ? monitors : [];
  const byId = ms.find((m) => m?.id === c?.monitor);
  if (byId?.name) return String(byId.name);
  const ws = (Array.isArray(workspaces) ? workspaces : []).find((w) => w?.id === c?.workspace?.id);
  return ws?.monitor ? String(ws.monitor) : '';
}

function originOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** `https://<host>` from a Chrome `--app` window class, or null. */
export function originFromAppClass(cls) {
  const m = /^chrome-([a-z0-9.-]+(?::\d+)?)_/i.exec(String(cls ?? ''));
  return m ? originOf(`https://${m[1].toLowerCase()}`) : null;
}

/**
 * Why a window is outside `mode`, or null when it is inside. Visibility is not checked here
 * (listTargets and refreshTarget do that); everything else is.
 * @param {{cls:string, title:string, workspace:number, route:'cdp'|'desktop'}} t
 * @param {{mode:string, profile:string, access:object, open?:boolean}} ctx `open`: the run's preset
 *   is Open (runs.mjs). The kiosk app is reachable only when it is exactly `false`.
 * @returns {string|null}
 */
export function outsideReason(t, { mode, profile, access, open }) {
  const p = PROFILES.includes(profile) ? profile : null;
  if (!p) return 'profile';
  const a = effectiveAccess(access, p);
  if (!PROFILE_MODES[p].includes(mode) || MODE_RANK[mode] > MODE_RANK[a.maxMode]) return 'mode';
  if (!t || typeof t !== 'object') return 'no_target';
  const ws = Number(t.workspace);
  // The demo / Hands Chrome is reached over CDP only, after its gate passed (review #1, #13):
  // never by pixels, whatever the gate said and whichever route asks.
  if (t.route === 'demo_off') return 'demo_browser';
  if (isDeniedClass(t.cls, a)) return 'deny_class';
  if (isSignInClass(t.cls)) return 'sign_in';
  if (isDeniedTitle(t.title, a)) return 'deny_title';
  if (t.route !== 'cdp' && isBrowserClass(t.cls)) return 'web_browser';
  if (p === 'kiosk') {
    const kioskApp = ws === KIOSK_APP_WORKSPACE || String(t.cls ?? '').toLowerCase() === PAYLOAD_CLASS;
    // O2 review #2: an Open run never reaches the kiosk app, whatever kioskAppAllowed says. Fails
    // closed: only a caller that says the run is not Open (`open: false`) gets kioskAppAllowed.
    if (kioskApp && !(mode === 'full_desktop' && a.kioskAppAllowed && open === false)) return ws === KIOSK_APP_WORKSPACE ? 'workspace_1' : 'kiosk_app';
    if (mode !== 'full_desktop') {
      if (ws === VOICE_WORKSPACE) return 'workspace_6';
      if (!SLOT_WORKSPACE_IDS.includes(ws)) return 'not_a_slot';
    }
  }
  if (mode === 'browser' && t.route !== 'cdp') return 'not_demo_browser';
  return null;
}

/**
 * The windows Hands may use in `mode`, numbered `w` = 1, 2, … for the observation's window list.
 * Only visible windows (on the active workspace of some monitor) are listed.
 * `demo`: the demo Chrome (kiosk) or the Hands Chrome (desktop) whose gate passed: `{pid, windows?}`,
 * where `windows` is cdp/windows.mjs mapWindows().windows (gives each window's page URL). Its
 * windows take the CDP route. `demoPids`: every process that is the demo Chrome (its command line,
 * gate passed or not); with the `kiosk-demo` class, any demo window not covered by `demo` gets the
 * route `demo_off` and is never listed (review #1). Everything else takes the desktop route.
 * @param {{clients:any[], monitors:any[], workspaces?:any[]}} hy
 * @param {{mode:string, profile:string, access:object, demo?:{pid?:number, windows?:any[]}|null, demoPids?:number[]}} ctx
 * @returns {Target[]}
 *
 * @typedef {{w:number, address:string, pid:number, cls:string, title:string, workspace:number,
 *   monitor:string, rect:{x:number,y:number,w:number,h:number}, route:'cdp'|'desktop',
 *   appId:string, label:string}} Target
 */
export function listTargets({ clients, monitors, workspaces } = {}, { mode, profile, access, open, demo = null, demoPids = [] } = {}) {
  const shown = visibleWorkspaces(monitors);
  const urlByAddress = new Map((Array.isArray(demo?.windows) ? demo.windows : []).map((w) => [String(w?.address ?? ''), w?.url ?? null]));
  const out = [];
  for (const c of Array.isArray(clients) ? clients : []) {
    const t = toTarget(c, { monitors, workspaces, demo, demoPids, urlByAddress });
    if (!t || !isShown(c, shown)) continue;
    if (outsideReason(t, { mode, profile, access, open })) continue;
    out.push({ ...t, w: out.length + 1 });
  }
  return out;
}

function isShown(c, shown) {
  if (c?.mapped === false || c?.hidden === true || c?.visible === false) return false;
  return shown.has(c?.workspace?.id);
}

/**
 * Is this client the demo / Hands Chrome? By its class or by a pid known to be that browser.
 * @param {{pid?:number, class?:string}} c a Hyprland client
 * @param {number[]} [demoPids]
 */
export function isDemoClient(c, demoPids = []) {
  const pid = num(c?.pid);
  return String(c?.class ?? '').toLowerCase() === DEMO_BROWSER_CLASS || (pid > 0 && Array.isArray(demoPids) && demoPids.includes(pid));
}

function toTarget(c, { monitors, workspaces, demo, demoPids = [], urlByAddress }) {
  if (!c || typeof c !== 'object' || typeof c.address !== 'string' || !c.address) return null;
  const cls = String(c.class ?? '');
  const title = String(c.title ?? '');
  const pid = num(c.pid);
  const gated = Number.isInteger(demo?.pid) && demo.pid > 0 && pid === demo.pid;
  const route = gated ? 'cdp' : isDemoClient(c, demoPids) ? 'demo_off' : 'desktop';
  const origin = route === 'cdp' ? originOf(urlByAddress.get(c.address)) ?? originFromAppClass(cls) : null;
  const appId = origin ? `web:${origin}` : `cls:${cls}`;
  const label = safeText(origin ? new URL(origin).host : cls || 'app', 40);
  return { w: 0, address: c.address, pid, cls, title, workspace: num(c.workspace?.id), monitor: monitorName(c, monitors, workspaces), rect: clientRect(c), route, appId, label };
}

/**
 * Check a target against a mode (§1.3). Call it with a target freshly built from the current
 * `hypr clients` (refreshTarget does both).
 * @param {Target} target
 * @param {{mode:string, profile:string, access:object}} ctx
 * @returns {{ok:true}|{ok:false, code:'NOT_IN_MODE', reason:string}}
 */
export function checkTarget(target, { mode, profile, access, open } = {}) {
  const reason = outsideReason(target, { mode, profile, access, open });
  return reason ? { ok: false, code: 'NOT_IN_MODE', reason } : { ok: true };
}

/**
 * Re-read the pinned target from fresh Hyprland JSON and check it again: same address, still
 * visible, still inside the mode. The returned target has the new title, workspace and rect.
 * @param {Target} target the target pinned at run start or after focus_window
 * @param {{clients:any[], monitors:any[], workspaces?:any[]}} hy
 * @param {{mode:string, profile:string, access:object, demo?:object|null}} ctx
 * @returns {{ok:true, target:Target}|{ok:false, code:'NOT_IN_MODE', reason:string}}
 */
export function refreshTarget(target, hy = {}, ctx = {}) {
  const c = (Array.isArray(hy.clients) ? hy.clients : []).find((x) => x?.address === target?.address);
  if (!c) return { ok: false, code: 'NOT_IN_MODE', reason: 'gone' };
  const urlByAddress = new Map((Array.isArray(ctx.demo?.windows) ? ctx.demo.windows : []).map((w) => [String(w?.address ?? ''), w?.url ?? null]));
  const fresh = toTarget(c, { monitors: hy.monitors, workspaces: hy.workspaces, demo: ctx.demo, demoPids: ctx.demoPids, urlByAddress });
  if (!fresh) return { ok: false, code: 'NOT_IN_MODE', reason: 'gone' };
  if (fresh.pid !== target.pid || fresh.route !== target.route) return { ok: false, code: 'NOT_IN_MODE', reason: 'changed' };
  if (!isShown(c, visibleWorkspaces(hy.monitors))) return { ok: false, code: 'NOT_IN_MODE', reason: 'not_visible' };
  const chk = checkTarget(fresh, ctx);
  return chk.ok ? { ok: true, target: { ...fresh, w: target.w } } : chk;
}

// --- points --------------------------------------------------------------------------------

const inRect = (pt, r) => !!r && pt.x >= r.x && pt.y >= r.y && pt.x < r.x + r.w && pt.y < r.y + r.h;

/** Every layer surface from `hypr layers` (`{<monitor>: {levels: {<n>: [layer…]}}}`), flattened. */
export function flattenLayers(layers) {
  const out = [];
  if (!layers || typeof layers !== 'object') return out;
  for (const [monitor, m] of Object.entries(layers)) {
    for (const [lvl, list] of Object.entries(m?.levels ?? {})) {
      for (const l of Array.isArray(list) ? list : []) {
        out.push({ monitor, level: Number(lvl), namespace: String(l?.namespace ?? ''), x: num(l?.x), y: num(l?.y), w: num(l?.w), h: num(l?.h) });
      }
    }
  }
  return out;
}

/**
 * May an injected press land at `pt` (layout logical px)? Checked right before every press (§1.3):
 * - `outside`: not inside the target's rect (the pinned rect and, when the window is in `clients`,
 *   its current rect), or not a finite point, or the target is gone;
 * - `covered`: inside another visible floating, pinned or fullscreen window (z-order is not known,
 *   so any such overlap counts), or the target's workspace has another fullscreen window;
 * - `layer`: inside a top or overlay layer surface (bar, notifications, Hub, the Hands overlay).
 *   For the full-screen Hands overlay (MASKED_LAYER_NAMESPACES) only `overlayRects` count, the
 *   rects it takes input in (bar, card, orb) in the overlay's own px: each is placed at that layer
 *   surface's position, so it is tested on the monitor the overlay is on (review #17), not the
 *   focused one. Without them, the whole surface counts.
 *   For Maslow Voice's layer (VOICE_LAYER_NAMESPACE) only `voiceAreas` count, the rects the orb
 *   draws and takes input in, when they fit that layer (voiceLayerRects); else the whole layer.
 * Layer `x`/`y` are taken as layout coordinates (verify on a multi-monitor laptop).
 * @param {{x:number, y:number}} pt
 * @param {{target:Target, clients:any[], layers:object, overlayRects?: {x:number,y:number,w:number,h:number}[],
 *   voiceAreas?: VoiceAreas|null}} ctx
 * @returns {{ok:true}|{ok:false, reason:'outside'|'covered'|'layer'}}
 */
export function checkPoint(pt, { target, clients, layers, overlayRects, voiceAreas } = {}) {
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !target?.rect) return { ok: false, reason: 'outside' };
  if (!inRect(pt, target.rect)) return { ok: false, reason: 'outside' };
  const cs = Array.isArray(clients) ? clients : [];
  const self = cs.find((c) => c?.address === target.address);
  if (!self || !inRect(pt, clientRect(self))) return { ok: false, reason: 'outside' };
  const ws = self.workspace?.id;
  for (const c of cs) {
    if (!c || c.address === target.address || c.mapped === false || c.hidden === true || c.visible === false) continue;
    const cws = c.workspace?.id;
    const here = cws === ws || c.pinned === true || (Number.isInteger(cws) && cws < 0) || c.visible === true;
    if (!here) continue;
    const full = Number(c.fullscreen) > 0;
    if (full && cws === ws && !(Number(self.fullscreen) > 0)) return { ok: false, reason: 'covered' };
    if ((c.floating === true || c.pinned === true || full) && inRect(pt, clientRect(c))) return { ok: false, reason: 'covered' };
  }
  const all = flattenLayers(layers);
  for (const l of all) {
    if (!COVERING_LAYER_LEVELS.includes(l.level) || INPUTLESS_LAYER_NAMESPACES.includes(l.namespace)) continue;
    if (MASKED_LAYER_NAMESPACES.includes(l.namespace) && Array.isArray(overlayRects)) {
      if (overlayRects.some((r) => inRect(pt, { x: l.x + num(r?.x), y: l.y + num(r?.y), w: num(r?.w), h: num(r?.h) }))) return { ok: false, reason: 'layer' };
      continue;
    }
    const voice = voiceLayerRects(l, all, voiceAreas);
    if (voice) {
      if (voice.some((r) => inRect(pt, r))) return { ok: false, reason: 'layer' };
      continue;
    }
    if (inRect(pt, l)) return { ok: false, reason: 'layer' };
  }
  return { ok: true };
}

/**
 * @typedef {{monitor:string, w:number, h:number, rects:{x:number,y:number,w:number,h:number}[]}} VoiceAreas
 *   What the patched Voice orb reported (protocol `ui {voice}`): its layer's monitor and logical size,
 *   and the rects it draws and takes input in, in that layer's px. The engine passes it only while
 *   fresh, and only for a desktop run (runs.mjs voiceAreasFor).
 */

/**
 * The rects (layout px) Maslow Voice's layer `l` really covers, from the orb's report, or null when
 * the whole layer must count: `l` is not the one Voice layer above the windows (none, or two and
 * which one reported is unknown), or the report is missing, malformed, or for another monitor or
 * size (±1 px; a size in device px does not fit, so a scale mix-up fails closed).
 * @param {{monitor:string, level:number, namespace:string, x:number, y:number, w:number, h:number}} l
 * @param {object[]} all every layer (flattenLayers)
 * @param {VoiceAreas|null|undefined} areas
 * @returns {{x:number,y:number,w:number,h:number}[]|null}
 */
export function voiceLayerRects(l, all, areas) {
  if (!l || l.namespace !== VOICE_LAYER_NAMESPACE || !COVERING_LAYER_LEVELS.includes(l.level)) return null;
  if (!areas || typeof areas !== 'object' || !Array.isArray(areas.rects) || areas.rects.length > MAX_VOICE_RECTS) return null;
  const voice = (Array.isArray(all) ? all : []).filter((x) => x?.namespace === VOICE_LAYER_NAMESPACE && COVERING_LAYER_LEVELS.includes(x.level));
  if (voice.length !== 1 || voice[0] !== l) return null;
  if (typeof areas.monitor !== 'string' || areas.monitor !== l.monitor) return null;
  if (!(Math.abs(Number(areas.w) - l.w) <= 1 && Math.abs(Number(areas.h) - l.h) <= 1)) return null;
  const out = [];
  for (const r of areas.rects) {
    if (!r || ![r.x, r.y, r.w, r.h].every(Number.isFinite) || r.w < 0 || r.h < 0) return null;
    out.push({ x: l.x + r.x, y: l.y + r.y, w: r.w, h: r.h });
  }
  return out;
}

/**
 * What may be composited over the target's rect (review 2026-12-21 #5): `grim -g` captures the
 * screen, not the window, so these rects (layout px, clipped to the target) are blacked out of
 * every screenshot. Floating, pinned and fullscreen windows of the target's workspace, windows of
 * a special workspace that is shown, and top / overlay layer surfaces (notifications, popups), all
 * except the Hands overlay, which hides itself for the shot. For Maslow Voice's layer only the
 * orb's reported rects (`voiceAreas`, voiceLayerRects), when they fit it; else the whole layer.
 * @param {Target} target
 * @param {{clients:any[], monitors?:any[], layers?:object, voiceAreas?: VoiceAreas|null}} hy
 * @returns {{x:number,y:number,w:number,h:number}[]}
 */
export function coverRects(target, { clients, monitors, layers, voiceAreas } = {}) {
  const r = target?.rect;
  if (!r) return [];
  const clip = (b) => {
    const x0 = Math.max(r.x, b.x);
    const y0 = Math.max(r.y, b.y);
    const x1 = Math.min(r.x + r.w, b.x + b.w);
    const y1 = Math.min(r.y + r.h, b.y + b.h);
    return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  };
  const shown = visibleWorkspaces(monitors);
  const cs = Array.isArray(clients) ? clients : [];
  const self = cs.find((c) => c?.address === target.address);
  const ws = self?.workspace?.id ?? target.workspace;
  const out = [];
  for (const c of cs) {
    if (!c || c.address === target.address || c.mapped === false || c.hidden === true) continue;
    const cws = c.workspace?.id;
    const special = Number.isInteger(cws) && cws < 0 && shown.has(cws);
    const here = cws === ws || c.pinned === true || special;
    if (!here || !(c.floating === true || c.pinned === true || Number(c.fullscreen) > 0 || special)) continue;
    const b = clip(clientRect(c));
    if (b) out.push(b);
  }
  const all = flattenLayers(layers);
  for (const l of all) {
    if (!COVERING_LAYER_LEVELS.includes(l.level) || MASKED_LAYER_NAMESPACES.includes(l.namespace)) continue;
    const voice = voiceLayerRects(l, all, voiceAreas);
    for (const v of voice ?? [l]) {
      const b = clip(v);
      if (b) out.push(b);
    }
  }
  return out;
}

// --- budgets -------------------------------------------------------------------------------

/**
 * Run budgets (§4.6). Desktop-profile runs and desktop or pixel routes get the desktop budgets,
 * `settings.budgets.desktop` may change them up to the floor caps; a kiosk DOM run keeps
 * 25 steps / 60k tokens / 600 s.
 * @param {{profile:string, route:'dom'|'cdp'|'pixels'|'desktop', settings?:object}} o
 * @returns {{maxSteps:number, maxTokens:number, hardCapS:number}}
 */
export function budgetsFor({ profile, route, settings } = {}) {
  const wide = profile === 'desktop' || route === 'desktop' || route === 'pixels';
  if (!wide) return { ...DOM_BUDGETS };
  const over = settings?.budgets?.desktop;
  const out = { ...DESKTOP_BUDGETS };
  for (const k of Object.keys(out)) {
    const v = over?.[k];
    if (Number.isSafeInteger(v) && v > 0) out[k] = Math.min(v, BUDGET_CAPS[k]);
  }
  return out;
}

/** Problems in `settings.budgets` (for settings.mjs). */
export function validateBudgets(budgets) {
  if (budgets === undefined) return [];
  if (!budgets || typeof budgets !== 'object' || Array.isArray(budgets)) return ['budgets: not an object'];
  const v = [];
  for (const k of Object.keys(budgets)) if (k !== 'desktop') v.push(`budgets.${k}: unknown key`);
  const d = budgets.desktop;
  if (d === undefined) return v;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return [...v, 'budgets.desktop: not an object'];
  for (const [k, val] of Object.entries(d)) {
    if (!(k in BUDGET_CAPS)) v.push(`budgets.desktop.${k}: unknown key`);
    else if (!Number.isSafeInteger(val) || val < 1) v.push(`budgets.desktop.${k}: not a positive integer`);
    else if (val > BUDGET_CAPS[k]) v.push(`budgets.desktop.${k}: above the floor cap ${BUDGET_CAPS[k]}`);
  }
  return v;
}
