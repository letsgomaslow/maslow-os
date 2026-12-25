// The engine's own Hands browser, on the desktop profile only (HUB-PLAN §4 Phase 2 item 7).
//
// On a laptop the demo browser was started by hand (laptop/hands-chrome start). Here the
// engine starts the same browser itself when a run needs one and none is connected: the same
// profile (~/.local/state/kiosk/demo-chrome, 0700), the same Chrome arguments, DevTools on
// --remote-debugging-port=0 only (a random 127.0.0.1 port, found through DevToolsActivePort),
// on workspace 4. It runs in its own `systemd-run --user --scope` so it outlives an engine
// restart and is not part of maslow-hands.service. The pid this engine spawned is recorded,
// and the gate (gate.mjs) accepts that pid in place of the presenter flags, on the desktop
// profile only. The record is also kept in a 0600 file (ownBrowserRecord) so an engine that
// restarts still knows its browser; a pid from that file counts only while /proc shows it is
// still demo Chrome and still in the hands-browser scope it was started in.
//
// A kiosk never gets here: ensure() launches nothing unless the profile is 'desktop' and the
// Omarchy kiosk toggle flag is absent, so kiosks keep presenter mode and kiosk-presenter's flags.
// Nothing is spawned outside a run's ensure(); every side effect is a dependency.

import { spawn as spawnCb, execFile as execFileCb } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { demoProfile, isPackagedInstall, stateDir, stateHome } from '../paths.mjs';
import { cmdlineOf, isDemoChromeArgs, readActivePort } from './discover.mjs';
import { HANDS_START_PAGE } from './follow.mjs';

/** The workspace hands-chrome opens the demo browser on (hands-chrome DEMO_WS). */
export const DEMO_WS = 4;
/** What the browser opens when a run names no page: the laptop mock ERP (common.sh MOCK_URL). */
export const DEFAULT_URL = 'http://127.0.0.1:8765/odoo';
/**
 * The same for the maslow-hands package, which ships no mock ERP: a blank page. Nothing of ours
 * listens on 127.0.0.1:8765 there, and whatever does is not a page the person chose. Not
 * about:blank: Chrome refuses it as an --app URL and opens a normal window on its New Tab page
 * (checked 2026-12-25), so it is follow.mjs HANDS_START_PAGE, a data: page with only a title.
 */
export const PACKAGED_DEFAULT_URL = HANDS_START_PAGE;
/** @param {boolean} [packaged] */
export const defaultUrl = (packaged = isPackagedInstall()) => (packaged ? PACKAGED_DEFAULT_URL : DEFAULT_URL);
/** Browsers in hands-chrome's order (find_browser). */
export const BROWSERS = ['google-chrome-stable', 'google-chrome', 'chromium'];
// hands-chrome waits 40 × 0.25 s for the port file.
const WAIT_STEPS = 40;
const WAIT_STEP_MS = 250;
// Gate reasons that mean "no Hands browser is up": the only ones a launch can fix.
const LAUNCH_ON = new Set(['presenter_off', 'hands_flag_off', 'no_port', 'stale_port']);
// The environment the browser gets: the session it draws on and little else.
const PASS_ENV = ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR', 'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'HYPRLAND_INSTANCE_SIGNATURE', 'XDG_STATE_HOME'];

/** Omarchy's kiosk toggle flag (`omarchy-toggle kiosk on`, kiosk/bin/kiosk-mode). */
export const kioskToggleFlag = (env = process.env) => join(stateHome(env), 'omarchy', 'toggles', 'kiosk');

/** The Hands browser this engine last started, `{pid, unit}`, kept across an engine restart. 0600. */
export const ownBrowserRecord = (env = process.env) => join(stateDir(env), 'hands-browser.json');
const UNIT_RE = /^hands-browser-\d+$/;

/**
 * True when `pid` is the browser named in the record: the record names it, its cmdline is still
 * demo Chrome, and /proc/<pid>/cgroup still puts it in the record's scope (a reused pid is not).
 * @param {number} pid
 * @param {{env?: NodeJS.ProcessEnv, fs?: {readFileSync: Function}}} [deps]
 */
export function recordedBrowser(pid, { env = process.env, fs = { readFileSync } } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(ownBrowserRecord(env), 'utf8'));
  } catch {
    return false;
  }
  if (rec?.pid !== pid || typeof rec.unit !== 'string' || !UNIT_RE.test(rec.unit)) return false;
  if (!isDemoChromeArgs(cmdlineOf(pid, { fs }), demoProfile(env))) return false;
  try {
    return String(fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8')).split('\n').some((l) => l.endsWith(`/${rec.unit}.scope`));
  } catch {
    return false;
  }
}

/**
 * The first of BROWSERS on `PATH` that is executable, like hands-chrome's `command -v`.
 * @param {{env?: NodeJS.ProcessEnv, access?: (p: string) => void}} [deps] `access` throws when not executable
 * @returns {string|null}
 */
export function findBrowser({ env = process.env, access = (p) => accessSync(p, constants.X_OK) } = {}) {
  const dirs = String(env.PATH ?? '').split(':').filter((d) => d.startsWith('/'));
  for (const name of BROWSERS) {
    for (const d of dirs) {
      const p = join(d, name);
      try {
        access(p);
        return p;
      } catch { /* not here */ }
    }
  }
  return null;
}

/**
 * hands-chrome's Chrome arguments, exactly. --app windows: Hyprland's title is the page title
 * (windows.mjs mapWindows). Never --remote-debugging-address or --remote-allow-origins.
 * @param {string} profile @param {string} url
 */
export function chromeArgs(profile, url) {
  return [
    '--ozone-platform=wayland', '--ozone-platform-hint=wayland',
    `--user-data-dir=${profile}`, '--class=kiosk-demo',
    '--no-first-run', '--no-default-browser-check', '--password-store=basic',
    '--hide-crash-restore-bubble', '--disable-features=TranslateUI',
    '--touch-events=enabled',
    '--remote-debugging-port=0',
    `--app=${url}`,
  ];
}

/** http(s) with no spaces, as hands-chrome start requires, or the packaged blank page. */
const goodUrl = (u) => u === PACKAGED_DEFAULT_URL || (typeof u === 'string' && /^https?:\/\/\S+$/.test(u) && u.length <= 2048);

/**
 * `WAYLAND_DISPLAY` from the environment, else the first `wayland-<n>` socket in the runtime dir
 * (a user service may start before the session exports it). Null when there is none.
 */
export function waylandDisplay({ env = process.env, fs = { readdirSync } } = {}) {
  if (/^[A-Za-z0-9._-]{1,64}$/.test(env.WAYLAND_DISPLAY ?? '')) return env.WAYLAND_DISPLAY;
  if (!env.XDG_RUNTIME_DIR) return null;
  try {
    return fs.readdirSync(env.XDG_RUNTIME_DIR).map(String).filter((n) => /^wayland-\d+$/.test(n)).sort()[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * True when Chrome's SingletonLock in `profile` names a live process (`<host>-<pid>`): a
 * browser already owns the profile, and a second start would only hand it a window and exit.
 */
export function profileInUse(profile, { fs = { readlinkSync, existsSync } } = {}) {
  let target;
  try {
    target = String(fs.readlinkSync(join(profile, 'SingletonLock')));
  } catch {
    return false;
  }
  const m = /-(\d+)$/.exec(target);
  return !!m && fs.existsSync(`/proc/${m[1]}`);
}

/** Best effort, as hands-chrome focus_ws: the Lua form first, then the old dispatcher. */
function defaultFocusWorkspace(ws) {
  const run = (args) => new Promise((resolve) => {
    execFileCb('hyprctl', args, { timeout: 2000, encoding: 'utf8' }, (err, out) => resolve(err ? '' : String(out).trim()));
  });
  return run(['dispatch', `hl.dsp.focus({ workspace = ${ws} })`]).then((out) => (out === 'ok' ? undefined : run(['dispatch', 'workspace', String(ws)])));
}

/**
 * One launcher per engine. `launched(pid)` is what the gate asks; `ensure()` is the one entry
 * point for runs.
 * @param {{env?: NodeJS.ProcessEnv, spawn?: typeof spawnCb, fs?: object, exists?: (p: string) => boolean,
 *          access?: Function, focusWorkspace?: (ws: number) => Promise<unknown>,
 *          sleep?: (ms: number) => Promise<void>, now?: () => number}} [deps]
 */
export function createLauncher(deps = {}) {
  const env = deps.env ?? process.env;
  const spawn = deps.spawn ?? spawnCb;
  const exists = deps.exists ?? existsSync;
  const fs = { readFileSync, readdirSync, readlinkSync, existsSync, mkdirSync, chmodSync, rmSync, writeFileSync, renameSync, ...deps.fs };
  const focusWorkspace = deps.focusWorkspace ?? defaultFocusWorkspace;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const startUrl = deps.defaultUrl ?? defaultUrl();
  const pids = new Set();
  let inflight = null;

  /** Best effort: without the record only a restart loses the browser, as before. */
  function remember(pid, unit) {
    const file = ownBrowserRecord(env);
    try {
      fs.mkdirSync(stateDir(env), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ pid, unit })}\n`, { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch { /* not recorded */ }
  }

  /**
   * Start the Hands browser once and wait for its DevTools port.
   * @param {{url?: string}} [o]
   * @returns {Promise<{ok: true, pid: number, port: number} | {ok: false, reason: string}>}
   */
  async function launch({ url = startUrl } = {}) {
    if (!goodUrl(url)) return { ok: false, reason: 'bad_url' };
    const browser = findBrowser({ env, access: deps.access });
    if (!browser) return { ok: false, reason: 'no_browser' };
    const wayland = waylandDisplay({ env, fs });
    if (!wayland || !env.XDG_RUNTIME_DIR) return { ok: false, reason: 'no_display' };
    const profile = demoProfile(env);
    if (profileInUse(profile, { fs })) return { ok: false, reason: 'browser_running' };
    try {
      fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
      fs.chmodSync(profile, 0o700);
      // A port file left by a dead browser would end the wait below at once with a dead port.
      fs.rmSync(join(profile, 'DevToolsActivePort'), { force: true });
    } catch {
      return { ok: false, reason: 'profile_error' };
    }
    await Promise.resolve(focusWorkspace(DEMO_WS)).catch(() => {});

    const childEnv = {};
    for (const k of PASS_ENV) if (env[k] !== undefined) childEnv[k] = env[k];
    childEnv.WAYLAND_DISPLAY = wayland;
    // --scope: systemd-run execs the browser in place, so the child's pid is the browser's.
    const unit = `hands-browser-${now()}`;
    const args = ['--user', '--scope', '--quiet', `--unit=${unit}`, '--', browser, ...chromeArgs(profile, url)];
    let exited = false;
    let child;
    try {
      child = spawn('systemd-run', args, { detached: true, stdio: 'ignore', env: childEnv });
    } catch {
      return { ok: false, reason: 'launch_failed' };
    }
    child.on?.('error', () => { exited = true; });
    child.on?.('exit', () => { exited = true; });
    child.unref?.();
    if (!Number.isSafeInteger(child.pid) || child.pid <= 0) return { ok: false, reason: 'launch_failed' };
    pids.add(child.pid);

    for (let i = 0; i < WAIT_STEPS; i++) {
      const active = readActivePort(profile, { fs });
      if (active) {
        remember(child.pid, unit);
        return { ok: true, pid: child.pid, port: active.port };
      }
      if (exited) break;
      await sleep(WAIT_STEP_MS);
    }
    pids.delete(child.pid);
    return { ok: false, reason: exited ? 'launch_failed' : 'launch_timeout' };
  }

  return {
    /**
     * True for a browser pid this engine started (the gate's desktop-profile exception), or one
     * an earlier run of the engine started and recorded (recordedBrowser).
     */
    launched: (pid) => pids.has(pid) || recordedBrowser(pid, { env, fs }),
    launch,
    /**
     * The gate result a run uses. On the desktop profile, with no kiosk toggle flag, a gate that
     * failed only because no Hands browser is up starts one (once at a time) and asks again.
     * Anything else, and every kiosk, gets the gate's answer unchanged. A gate that passes after
     * a launch here carries `fresh: true`.
     * @param {{gate: () => Promise<object>, profile: string, url?: string}} o
     */
    async ensure({ gate, profile, url }) {
      const g = await gate();
      if (g?.ok || profile !== 'desktop' || !LAUNCH_ON.has(g?.reason)) return g;
      if (exists(kioskToggleFlag(env))) return g;
      inflight ??= launch({ url }).finally(() => { inflight = null; });
      const r = await inflight;
      if (!r.ok) return { ok: false, reason: r.reason };
      // `fresh`: its window may not be in Hyprland yet (engine.mjs waits for it, bounded)
      const after = await gate();
      return after?.ok ? { ...after, fresh: true } : after;
    },
  };
}
