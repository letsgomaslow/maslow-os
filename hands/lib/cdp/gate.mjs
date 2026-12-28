// The Chrome gate (DESIGN.md §2 Lane 1, §8.1). Decides whether Hands may
// connect to demo Chrome at all. Read-only. There is deliberately no polling
// API: the engine calls check() before connect and before every act, and
// watchDuringRun() only exists while a run does, so an idle engine spawns nothing.

import { existsSync, readdirSync, readFileSync, watch as fsWatch } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, dirname, join } from 'node:path';
import * as paths from '../paths.mjs';
import { readActivePort, probe, listenAddrs, demoChromePid, defaultExecFile } from './discover.mjs';
import { kioskToggleFlag } from './launch.mjs';

/** @typedef {{ok:true, port:number, wsUrl:string, pid:number} | {ok:false, reason:string}} GateResult */

const LOOPBACK_RE = /^127\.0\.0\.1:\d+$/;
// Flags that widen who can reach the port. --remote-allow-origins is folded into
// not_loopback because it has the same effect class (DESIGN §8.1: never passed).
const WIDENING_FLAGS = ['--remote-debugging-address', '--remote-allow-origins'];

/**
 * True when a managed Chrome policy disables remote debugging
 * (`RemoteDebuggingAllowed:false` or `DeveloperToolsAvailability:2`).
 * Reads the directory of the lock policy file (env-overridable for tests).
 * @param {{env?: NodeJS.ProcessEnv, fs?: {readdirSync: Function, readFileSync: Function}}} [deps]
 */
export function debuggingBlockedByPolicy({ env = process.env, fs = { readdirSync, readFileSync } } = {}) {
  const dir = dirname(paths.browserLockPolicy(env));
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  for (const name of names) {
    if (!String(name).endsWith('.json')) continue;
    try {
      const p = JSON.parse(fs.readFileSync(join(dir, name), 'utf8'));
      if (p?.RemoteDebuggingAllowed === false || p?.DeveloperToolsAvailability === 2) return true;
    } catch {
      // unreadable or not JSON: Chrome ignores it too
    }
  }
  return false;
}

/**
 * Run the gate (§8.1), in order: presenter flag, presenter-hands flag, browser
 * lock off, no policy blocking debugging, DevToolsActivePort present, the port
 * answers with the same browser path, the listener is demo Chrome, and it
 * listens on 127.0.0.1 only with no widening flags.
 *
 * Desktop profile only (HUB-PLAN Phase 2 item 7): a browser this engine started itself
 * (launch.mjs, `launched(pid)`) stands in for the two flags. Every other check still runs, and
 * with the kiosk toggle flag set, or any other profile, the flags are required as before.
 * @param {{env?: NodeJS.ProcessEnv, fs?: object, exists?: (p: string) => boolean,
 *          execFile?: Function, fetch?: typeof fetch,
 *          profile?: string, launched?: (pid: number) => boolean}} [deps]
 * @returns {Promise<GateResult>}
 */
export async function check(deps = {}) {
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? existsSync;
  const fs = deps.fs ?? { readFileSync, readdirSync };
  const execFile = deps.execFile ?? defaultExecFile;
  const no = (reason) => ({ ok: false, reason });

  const flagOff = !exists(paths.presenterFlag(env)) ? 'presenter_off'
    : !exists(paths.presenterHandsFlag(env)) ? 'hands_flag_off' : null;
  const ownOk = deps.profile === 'desktop' && typeof deps.launched === 'function' && !exists(kioskToggleFlag(env));
  if (flagOff && !ownOk) return no(flagOff);
  if (exists(paths.browserLockPolicy(env))) return no('lock_on');
  if (debuggingBlockedByPolicy({ env, fs })) return no('cdp_blocked_by_policy');

  const profile = paths.demoProfile(env);
  const active = readActivePort(profile, { fs });
  if (!active) return no(flagOff ?? 'no_port');

  const version = await probe(active.port, { fetch: deps.fetch });
  if (!version || version.browserPath !== active.browserPath) return no('stale_port');

  const addrs = await listenAddrs(active.port, { execFile });
  if (!addrs.length) return no('stale_port');

  const owner = await demoChromePid(active.port, { execFile, fs, profile });
  if (!owner.ok) return no(owner.reason === 'no_listener' ? 'stale_port' : 'not_demo_chrome');

  if (!addrs.every((a) => LOOPBACK_RE.test(a))) return no('not_loopback');
  if (owner.args.some((a) => WIDENING_FLAGS.some((f) => a === f || a.startsWith(f + '=')))) return no('not_loopback');
  // Without the flags only a browser this engine started passes.
  if (flagOff && deps.launched(owner.pid) !== true) return no(flagOff);

  return { ok: true, port: active.port, wsUrl: version.webSocketDebuggerUrl, pid: owner.pid };
}

/**
 * Parse one Hyprland socket2 line (`event>>data`).
 * @param {string} line
 * @returns {{event: string, data: string} | null}
 */
export function parseHyprEvent(line) {
  const i = line.indexOf('>>');
  if (i <= 0) return null;
  return { event: line.slice(0, i), data: line.slice(i + 2) };
}

/**
 * Watch for things that must re-run the gate during a run: Hyprland socket2
 * events and the presenter / presenter-hands flags appearing or vanishing.
 * Start it at run start and close it at run end.
 *
 * `cb` gets `{kind:'hypr', event, data}` or `{kind:'flag', flag:'presenter'|'presenter_hands', present}`
 * or `{kind:'error', what}` (the caller should then re-check the gate).
 * @param {(ev: object) => void} cb
 * @param {{env?: NodeJS.ProcessEnv, connect?: typeof createConnection, watch?: typeof fsWatch,
 *          exists?: (p: string) => boolean, socketPath?: string|null}} [deps]
 * @returns {{close(): void}}
 */
export function watchDuringRun(cb, deps = {}) {
  const env = deps.env ?? process.env;
  const connect = deps.connect ?? createConnection;
  const watch = deps.watch ?? fsWatch;
  const exists = deps.exists ?? existsSync;
  const closers = [];
  let closed = false;
  const emit = (ev) => {
    if (closed) return;
    try { cb(ev); } catch { /* caller's bug */ }
  };

  const sock2 = deps.socketPath !== undefined ? deps.socketPath : paths.hyprSocket2({ env });
  if (sock2) {
    const s = connect(sock2);
    let buf = '';
    s.setEncoding?.('utf8');
    s.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 1 << 20) buf = ''; // never grow without bound
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const ev = parseHyprEvent(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (ev) emit({ kind: 'hypr', ...ev });
      }
    });
    // An ended socket would silently stop the workspace-1 rule, so it is an error too (once).
    let lost = false;
    const lose = () => {
      if (lost) return;
      lost = true;
      emit({ kind: 'error', what: 'hypr' });
    };
    s.on('error', lose);
    s.on('end', lose);
    s.on('close', lose);
    closers.push(() => s.destroy());
  } else {
    queueMicrotask(() => emit({ kind: 'error', what: 'hypr' }));
  }

  const flags = [
    ['presenter', paths.presenterFlag(env)],
    ['presenter_hands', paths.presenterHandsFlag(env)],
  ];
  // Watch the parent directories: a flag file that does not exist yet cannot be watched.
  const byDir = new Map();
  for (const [flag, file] of flags) {
    const d = dirname(file);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push([flag, file]);
  }
  for (const [dir, entries] of byDir) {
    try {
      const w = watch(dir, { persistent: false }, (_type, name) => {
        for (const [flag, file] of entries) {
          if (name && String(name) !== basename(file)) continue;
          emit({ kind: 'flag', flag, present: exists(file) });
        }
      });
      w.on?.('error', () => emit({ kind: 'error', what: 'flag' }));
      // The directory itself going away ends the watch without an error event.
      w.on?.('close', () => emit({ kind: 'error', what: 'flag' }));
      closers.push(() => w.close());
    } catch {
      queueMicrotask(() => emit({ kind: 'error', what: 'flag' }));
    }
  }

  return {
    close() {
      if (closed) return;
      closed = true;
      for (const c of closers) {
        try { c(); } catch { /* already closed */ }
      }
    },
  };
}
