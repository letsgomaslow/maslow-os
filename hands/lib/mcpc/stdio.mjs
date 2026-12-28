// MCP stdio transport (WAVE1-FULL-PRODUCT.md §5.3, Lane D).
//
// Spawns the owner-listed argv with no shell, a minimal environment (PATH,
// HOME, LANG and XDG_* only), a private 0700 working folder under the Hands
// runtime dir, and stderr dropped. Newline-delimited JSON-RPC on stdin/stdout.
// The process is killed by close() (run end) or after STDIO_IDLE_MS without
// traffic. A stdio bridge such as `mcp-remote <url>` keeps any vendor login in
// its own store under HOME; Hands never sees it.
//
// Wave 2 (lane connectors): a built-in connector's run-time spec carries a
// `bridge` field, set by the registry and never a settings key: `env` adds only
// BRIDGE_ENV_KEYS (the token folder, the URL catcher's output file, BROWSER),
// and `pathPrefix` puts the URL catcher first in PATH.
//
// Connections v1: a Maslow Connect launcher's spec carries `connectBus` (also set by the
// registry only): its environment gains DBUS_SESSION_BUS_ADDRESS, built here as
// unix:path=$XDG_RUNTIME_DIR/bus, never passed through from the engine's own environment.

import { spawn as nodeSpawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import * as nodeFs from 'node:fs';
import { join } from 'node:path';
import { runtimeDir } from '../paths.mjs';

export const STDIO_IDLE_MS = 2 * 60 * 1000;
/** stdout lines above this are dropped (an image result can be ~2 MB of base64). */
export const MAX_LINE = 4 * 1024 * 1024;
export const KILL_GRACE_MS = 2000;
/** Real timers; tests pass a fake with the same shape. */
export const REAL_CLOCK = Object.freeze({ now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t) });
const ENV_KEEP = /^(PATH|HOME|LANG|LC_ALL|LC_CTYPE|XDG_[A-Z_]+)$/;

/**
 * The child's environment: PATH, HOME, LANG, LC_ALL, LC_CTYPE and XDG_* only.
 * @param {NodeJS.ProcessEnv} env
 */
export function stdioEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (ENV_KEEP.test(k) && typeof v === 'string') out[k] = v;
  return out;
}

/** Keys a connector's `spec.bridge.env` may add (catalog envKeys plus the URL catcher's own). */
export const BRIDGE_ENV_KEYS = Object.freeze(['MCP_REMOTE_CONFIG_DIR', 'HANDS_URL_CATCH', 'BROWSER']);
const ABS_PATH_RE = /^\/[^\0:]{1,4000}$/;

/**
 * The child's environment for a spec: stdioEnv() plus, for a connector, its
 * allowed bridge keys (absolute paths only) and the PATH prefix.
 * @param {{bridge?:{env?:Record<string,string>, pathPrefix?:string}}} spec
 * @param {NodeJS.ProcessEnv} env
 */
export function specEnv(spec, env = process.env) {
  const out = stdioEnv(env);
  // connections v1: the Maslow Connect launcher (registry `connectBus`, never a settings key) gets
  // the session bus for Secret Service, only in its standard form under the runtime dir
  if (spec?.connectBus === true && typeof out.XDG_RUNTIME_DIR === 'string' && /^\/run\/user\/[0-9]{1,10}$/.test(out.XDG_RUNTIME_DIR)) {
    out.DBUS_SESSION_BUS_ADDRESS = `unix:path=${out.XDG_RUNTIME_DIR}/bus`;
  }
  const b = spec?.bridge;
  if (!b || typeof b !== 'object') return out;
  for (const k of BRIDGE_ENV_KEYS) {
    const v = b.env?.[k];
    if (typeof v === 'string' && ABS_PATH_RE.test(v)) out[k] = v;
  }
  if (typeof b.pathPrefix === 'string' && ABS_PATH_RE.test(b.pathPrefix)) {
    out.PATH = out.PATH ? `${b.pathPrefix}:${out.PATH}` : `${b.pathPrefix}:/usr/local/bin:/usr/bin:/bin`;
  }
  return out;
}

/** Private working folder for one server: `${runtimeDir}/mcp/<id>` (0700). */
export const mcpWorkDir = (id, env = process.env) => join(runtimeDir(env), 'mcp', id);

/**
 * Split a byte stream into lines; lines over `max` are dropped whole.
 * @param {(line:string) => void} onLine
 */
export function lineSplitter(onLine, max = MAX_LINE) {
  let buf = '';
  let skipping = false;
  // review #21: a character split across two pipe chunks is joined, not turned into U+FFFD
  const dec = new StringDecoder('utf8');
  return (chunk) => {
    buf += typeof chunk === 'string' ? chunk : dec.write(chunk);
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (skipping) skipping = false;
      else if (line.trim()) onLine(line);
    }
    if (buf.length > max) {
      buf = '';
      skipping = true;
    }
  };
}

/**
 * @typedef {object} Transport
 * @property {(msg:object, o?:{signal?:AbortSignal}) => void} send
 * @property {(cb:(msg:object) => void) => void} onMessage
 * @property {(cb:(reason:string) => void) => void} onClose
 * @property {() => void} touch       marks activity (resets the idle timer)
 * @property {() => Promise<void>} close
 * @property {() => boolean} alive
 */

/**
 * @param {{id:string, argv:string[]}} spec
 * @param {{spawn?:typeof nodeSpawn, env?:NodeJS.ProcessEnv, fs?:typeof nodeFs,
 *          clock?:{now():number, setTimeout:typeof setTimeout, clearTimeout:typeof clearTimeout},
 *          idleMs?:number, cwd?:string}} [deps]
 * @returns {Transport}
 */
export function openStdio(spec, { spawn = nodeSpawn, env = process.env, fs = nodeFs, clock = REAL_CLOCK, idleMs = STDIO_IDLE_MS, cwd } = {}) {
  if (!Array.isArray(spec?.argv) || !spec.argv.length) throw new Error('openStdio: argv required');
  const dir = cwd ?? mcpWorkDir(spec.id, env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const child = spawn(spec.argv[0], spec.argv.slice(1), {
    cwd: dir,
    env: specEnv(spec, env),
    stdio: ['pipe', 'pipe', 'ignore'],
    shell: false,
    windowsHide: true,
  });
  const msgCbs = [];
  const closeCbs = [];
  let open = true;
  let last = clock.now();
  let idleTimer = null;
  let killTimer = null;

  const finish = (reason) => {
    if (!open) return;
    open = false;
    if (idleTimer) clock.clearTimeout(idleTimer);
    for (const cb of closeCbs) {
      try { cb(reason); } catch { /* listener error */ }
    }
  };
  const armIdle = (ms) => {
    idleTimer = clock.setTimeout(() => {
      const left = idleMs - (clock.now() - last);
      if (left > 0) armIdle(left);
      else void close('idle');
    }, ms);
    idleTimer?.unref?.();
  };

  child.on('error', () => finish('spawn_error'));
  child.on('exit', () => {
    if (killTimer) clock.clearTimeout(killTimer);
    finish('exited');
  });
  child.stdin?.on?.('error', () => { /* EPIPE after exit */ });
  child.stdout.on('data', lineSplitter((line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return; // log noise on stdout
    }
    if (!m || typeof m !== 'object') return;
    last = clock.now();
    for (const cb of msgCbs) cb(m);
  }));
  armIdle(idleMs);

  async function close(reason = 'closed') {
    if (!open) return;
    finish(reason);
    try { child.stdin?.end?.(); } catch { /* already closed */ }
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    killTimer = clock.setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
    }, KILL_GRACE_MS);
    killTimer?.unref?.();
  }

  return {
    send(msg) {
      if (!open) throw Object.assign(new Error('server closed'), { code: 'MCP_CLOSED' });
      last = clock.now();
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    },
    onMessage(cb) { msgCbs.push(cb); },
    onClose(cb) { closeCbs.push(cb); },
    touch() { last = clock.now(); },
    close: () => close('closed'),
    alive: () => open,
  };
}
