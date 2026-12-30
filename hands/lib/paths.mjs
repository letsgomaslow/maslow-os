// Every file and socket location Maslow Hands uses (DESIGN.md §2 scaffold, §4).
// Frozen shared contract: lanes import from here instead of building paths.
//
// Every function takes an optional `env` (default `process.env`) so tests can
// point the whole tree at a temp dir with MASLOW_HANDS_STATE_DIR,
// MASLOW_HANDS_RUNTIME_DIR, XDG_STATE_HOME, XDG_RUNTIME_DIR or HOME, and the
// packaged defaults at MASLOW_HANDS_DEFAULTS_DIR (tests only; never /usr in tests).

import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync, statSync, lstatSync } from 'node:fs';

/** @param {NodeJS.ProcessEnv} env */
function home(env) {
  return env.HOME || homedir();
}

/** `${XDG_STATE_HOME:-~/.local/state}` (the base for Hands, kiosk and omarchy state). */
export function stateHome(env = process.env) {
  return env.XDG_STATE_HOME || join(home(env), '.local', 'state');
}

/** `$MASLOW_HANDS_STATE_DIR` or `${XDG_STATE_HOME:-~/.local/state}/maslow-hands`. Dir mode 0700. */
export function stateDir(env = process.env) {
  return env.MASLOW_HANDS_STATE_DIR || join(stateHome(env), 'maslow-hands');
}

/**
 * `$MASLOW_HANDS_RUNTIME_DIR` or `$XDG_RUNTIME_DIR/maslow-hands`
 * (falls back to `/run/user/<uid>/maslow-hands`). Dir mode 0700.
 */
export function runtimeDir(env = process.env) {
  if (env.MASLOW_HANDS_RUNTIME_DIR) return env.MASLOW_HANDS_RUNTIME_DIR;
  return join(xdgRuntime(env), 'maslow-hands');
}

/** @param {NodeJS.ProcessEnv} env */
function xdgRuntime(env) {
  return env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
}

/**
 * Longest unix socket path, in bytes (Linux `sun_path` is 108 bytes; Node uses all
 * of them without a terminating NUL). A longer path fails with a bare EINVAL.
 */
export const MAX_SOCKET_PATH = 108;

/** Thrown for a socket path over MAX_SOCKET_PATH: the message names the path and the limit. */
export class SocketPathError extends Error {
  constructor(path, what = 'socket') {
    const n = Buffer.byteLength(String(path));
    super(`${what} path is ${n} bytes, over the ${MAX_SOCKET_PATH}-byte limit for unix sockets: ${path}`
      + ' (use a shorter XDG_RUNTIME_DIR or MASLOW_HANDS_RUNTIME_DIR)');
    this.name = 'SocketPathError';
    this.code = 'SOCKET_PATH_TOO_LONG';
    this.path = String(path);
    this.bytes = n;
  }
}

/**
 * Throw SocketPathError when `path` is too long to bind or connect to.
 * @param {string} path @param {string} [what] e.g. 'engine socket'
 * @returns {string} the path
 */
export function checkSocketPath(path, what = 'socket') {
  if (Buffer.byteLength(String(path)) > MAX_SOCKET_PATH) throw new SocketPathError(path, what);
  return path;
}

/** The one engine socket (§0, §3). 0600. */
export const socketPath = (env = process.env) => join(runtimeDir(env), 'hands.sock');
/** Engine status for Hub (§4.2), gone after reboot. */
export const statusPath = (env = process.env) => join(runtimeDir(env), 'status.json');
/** Settings written only by Hub's hands.py (§4.1). 0600. */
export const settingsPath = (env = process.env) => join(stateDir(env), 'settings.json');
/** One line per run end (§4.3). */
export const activityPath = (env = process.env) => join(stateDir(env), 'activity.jsonl');
/** One line per desktop, pixel, outside-tool or rule-matched step (WAVE1 §4.9, WAVE2 §3.3); never typed text. */
export const stepsPath = (env = process.env) => join(stateDir(env), 'steps.jsonl');
/** Odoo read audit, names only (§4.4). */
export const auditPath = (env = process.env) => join(stateDir(env), 'odoo-audit.jsonl');
/** Subscription-brain terms acceptances, written by Hub (§13, decisions.md rule 2). */
export const brainTermsPath = (env = process.env) => join(stateDir(env), 'brain-terms.jsonl');
/**
 * trace.v1 (Experiment A, maslowd r8 §7): one JSON-lines file per run or engine day, dir 0700,
 * files 0600, kept 30 days (lib/trace.mjs). A store of its own, never the activity log.
 */
export const traceDir = (env = process.env) => join(stateDir(env), 'trace');
/** Untracked flag that makes the committed unit start (§0). */
export const enabledFlag = (env = process.env) => join(stateDir(env), 'enabled');

/** Held by the H21 on-panel test run; eval refuses while present (Lane 7). */
export const h21Lock = (env = process.env) => join(runtimeDir(env), 'h21.lock');
/** One evaluation at a time (Lane 7). */
export const evalLock = (env = process.env) => join(runtimeDir(env), 'eval.lock');

/**
 * Per-operator config dir for a subscription brain (§13): created empty 0700 by
 * the router, removed with `rm -rf` on sign-out/idle. `tag` is random hex.
 * @param {string} tag
 */
export function operatorDir(tag, env = process.env) {
  if (!/^[0-9a-f]{8,32}$/.test(tag)) throw new Error('operatorDir: tag must be 8-32 hex chars');
  return join(runtimeDir(env), `operator-${tag}`);
}

/** Demo Chrome profile (0700), as set in kiosk-presenter. */
export const demoProfile = (env = process.env) => join(stateHome(env), 'kiosk', 'demo-chrome');
/** Omarchy toggle flag: presenter mode is on. */
export const presenterFlag = (env = process.env) =>
  join(stateHome(env), 'omarchy', 'toggles', 'presenter');
/**
 * Omarchy toggle flag: kiosk mode is on (`omarchy-toggle kiosk on`, kiosk/bin/kiosk-mode). While it
 * exists the engine's profile is `kiosk`, whatever settings.json says (access/modes.mjs profileOf).
 */
export const kioskFlag = (env = process.env) =>
  join(stateHome(env), 'omarchy', 'toggles', 'kiosk');
/** Untracked flag: demo Chrome gets `--remote-debugging-port=0` (§0). */
export const presenterHandsFlag = (env = process.env) =>
  join(stateHome(env), 'kiosk', 'presenter-hands');

/**
 * Chrome managed policy file that exists while the browser lock is ON
 * (`_system/kiosk-browser-lock`). Read-only existence check for gate.mjs;
 * `env.MASLOW_HANDS_LOCK_POLICY` overrides it for tests.
 */
export const browserLockPolicy = (env = process.env) =>
  env.MASLOW_HANDS_LOCK_POLICY || '/etc/opt/chrome/policies/managed/kiosk-lock.json';

/** Root of the hands tree (`~/.config/kiosk/hands`), from this file's location. */
export function handsRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

/** Where the maslow-hands package installs the engine (HUB-PLAN §3.6). */
export const PACKAGED_ROOT = '/usr/lib/maslow-hands';
/** Where the maslow-hands package installs its config defaults (HUB-PLAN §3.6). */
export const PACKAGED_DEFAULTS = '/usr/share/maslow-hands/defaults';
/** Which source a package build consumed (`version` pkgver-pkgrel, `sourceCommit`), written by the PKGBUILD. */
export const PACKAGED_SOURCE = '/usr/share/maslow-hands/source.json';

/**
 * True when this engine runs from the package (`/usr/lib/maslow-hands`), not from a
 * kiosk repo or laptop kit checkout. Kiosks and the kit always run from source.
 * @param {string} [root] defaults to handsRoot()
 */
export function isPackagedInstall(root = handsRoot()) {
  return root === PACKAGED_ROOT || root.startsWith(`${PACKAGED_ROOT}/`);
}

/**
 * Config dirs, first wins: the user's overrides (`<stateDir>/config`), the package
 * defaults (`$MASLOW_HANDS_DEFAULTS_DIR` or PACKAGED_DEFAULTS), then the hands tree.
 * Only CONFIG_OVERRIDABLE names are looked up outside the tree.
 */
export function configDirs(env = process.env) {
  return [join(stateDir(env), 'config'), env.MASLOW_HANDS_DEFAULTS_DIR || PACKAGED_DEFAULTS, join(handsRoot(), 'config')];
}

/**
 * Data-only tables that a user or package copy may replace. Policy files (apps.json,
 * connectors.json, odoo.json, odoo-allowlist.json, ...) always come from the hands tree,
 * which git and kiosk-update track, so a copy outside it can never loosen them.
 */
export const CONFIG_OVERRIDABLE = Object.freeze(new Set(['prices.json', 'groq-models.json']));

/** A user override counts only as a regular file (no symlink) of ours, not group/world-writable. */
function usableOverride(p, userDir) {
  const st = (userDir ? lstatSync : statSync)(p);
  if (!st.isFile()) return false;
  if (!userDir) return true;
  const uid = typeof process.getuid === 'function' ? process.getuid() : st.uid;
  return st.uid === uid && (st.mode & 0o022) === 0;
}

/**
 * `<name>` from the hands tree, or for a CONFIG_OVERRIDABLE name the first config dir that
 * has it (see usableOverride for the user dir). Falls back to the hands tree's path, so a
 * missing file fails where it always did. Resolved per call.
 * @param {string} name @param {NodeJS.ProcessEnv} [env]
 */
export function configPath(name, env = process.env) {
  if (!/^[a-z0-9][a-z0-9._-]*\.json$/.test(name)) throw new Error('configPath: bad name');
  const dirs = configDirs(env);
  const tree = join(dirs[dirs.length - 1], name);
  if (!CONFIG_OVERRIDABLE.has(name)) return tree;
  for (const [i, dir] of dirs.slice(0, -1).entries()) {
    const p = join(dir, name);
    try {
      if (usableOverride(p, i === 0)) return p;
    } catch {
      // not in this dir
    }
  }
  return tree;
}

/**
 * Newest Hyprland instance socket by mtime, resolved at call time (never from a
 * possibly stale HYPRLAND_INSTANCE_SIGNATURE). Null when Hyprland is not running.
 * @param {'.socket2.sock'|'.socket.sock'} file
 * @param {{env?: NodeJS.ProcessEnv, fs?: {readdirSync: Function, statSync: Function}}} [opts]
 */
function newestHyprSocket(file, { env = process.env, fs = { readdirSync, statSync } } = {}) {
  const base = join(xdgRuntime(env), 'hypr');
  let best = null;
  let bestTime = -Infinity;
  let names;
  try {
    names = fs.readdirSync(base);
  } catch {
    return null;
  }
  for (const name of names) {
    const p = join(base, name, file);
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs > bestTime) {
        bestTime = st.mtimeMs;
        best = p;
      }
    } catch {
      // instance dir without this socket
    }
  }
  return best;
}

/** Hyprland event socket (socket2), newest instance. Null if none. */
export const hyprSocket2 = (opts) => newestHyprSocket('.socket2.sock', opts);
/** Hyprland request socket, newest instance. Null if none. */
export const hyprSocket = (opts) => newestHyprSocket('.socket.sock', opts);
