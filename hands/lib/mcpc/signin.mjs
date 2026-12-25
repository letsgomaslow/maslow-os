// Connector sign-in and sign-out (WAVE2.md §4.2, lane `connectors`).
//
// Sign-in runs the same bridge command the runs use (mcp-remote, with a longer
// auth timeout) through the wave-1 stdio client. With no token yet, the bridge
// asks for a browser; the URL catcher writes the URL to a file instead, and
// Hands opens it only if it is https on one of the entry's authHosts. The person
// signs in on the vendor's page, the vendor redirects to the bridge's loopback
// port, the bridge stores the token in its own folder and finishes connecting,
// and Hands lists the tools and closes it. Using the run-time command (rather
// than mcp-remote-client) keeps one client registration and one callback port.
//
// Hands never reads, copies or logs anything in the token folder. `signedIn`
// looks at file NAMES only. Sign-out deletes the folder.
//
// Desktop: the URL opens in the person's default browser (xdg-open); signing in
// is the one time their own browser is used, and Hands never drives it. Kiosk:
// a sign-in window must not open over workspace 1; that opener waits for the
// on-site session, so a kiosk sign-in needs an `open` passed in.

import { spawn as nodeSpawn } from 'node:child_process';
import * as nodeFs from 'node:fs';
import { join } from 'node:path';
import { connectServer } from './client.mjs';
import { REAL_CLOCK } from './stdio.mjs';
import { detectBridge, authDir, authRoot, catchPath, runtimeSpec } from './bridge.mjs';

export const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
export const CATCH_POLL_MS = 250;
/** Sign-in pages opened per attempt, at most (the bridge may ask again after a refusal). */
export const MAX_OPENS = 3;
export const URL_MAX = 4096;
const TOKEN_NAME_RE = /_tokens\.json$/;
const STORE_SUBDIR = 'mcp-remote-v1';

/**
 * Is this a sign-in page Hands may open? https, no user info, host equal to or
 * under one of the entry's authHosts.
 * @param {unknown} url @param {{authHosts:string[]}} entry
 */
export function checkAuthUrl(url, entry) {
  if (typeof url !== 'string' || !url || url.length > URL_MAX) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const h = u.hostname.toLowerCase();
  return (entry?.authHosts ?? []).some((a) => h === a || h.endsWith(`.${a}`));
}

/** Open a URL in the person's default browser (desktop only). */
function desktopOpen(url) {
  return new Promise((resolve, reject) => {
    const c = nodeSpawn('xdg-open', [url], { stdio: 'ignore', detached: true, shell: false });
    c.once('error', reject);
    c.once('spawn', () => {
      c.unref();
      resolve();
    });
  });
}

/** Read and remove the catcher's file; the URL or null. */
export function takeCaught(serverId, { fs = nodeFs, env = process.env } = {}) {
  const p = catchPath(serverId, env);
  let text;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
  try { fs.rmSync(p, { force: true }); } catch { /* gone */ }
  const line = text.split('\n')[0].trim();
  return line || null;
}

const nonEmpty = (fs, dir) => {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
};

/**
 * Sign in to one connector.
 * @param {string} serverId
 * @param {{entry:object, spawn?:Function, open?:(url:string) => Promise<void>|void, fs?:typeof nodeFs,
 *          env?:NodeJS.ProcessEnv, profile?:'kiosk'|'desktop', operator?:string, timeoutMs?:number,
 *          bridge?:{ok:boolean, bin?:string}, connect?:typeof connectServer, clock?:object, pollMs?:number, node?:string}} o
 * @returns {Promise<{ok:true, tools:number, names:string[]}|{ok:false, code:'SIGN_IN_TIMEOUT'|'SIGN_IN_FAILED'|'AUTH_HOST'|'NO_BRIDGE', why?:string}>}
 */
export async function signIn(serverId, {
  entry, spawn = nodeSpawn, open, fs = nodeFs, env = process.env, profile = 'desktop', operator,
  timeoutMs = SIGN_IN_TIMEOUT_MS, bridge, connect = connectServer, clock = REAL_CLOCK, pollMs = CATCH_POLL_MS, node,
} = {}) {
  if (!entry || typeof entry.url !== 'string') return { ok: false, code: 'SIGN_IN_FAILED', why: 'UNKNOWN_CONNECTOR' };
  if (profile === 'kiosk' && typeof open !== 'function') return { ok: false, code: 'SIGN_IN_FAILED', why: 'KIOSK_ON_SITE' };
  const opener = typeof open === 'function' ? open : desktopOpen;
  const br = bridge ?? await detectBridge({ fs, env });
  if (!br?.ok) return { ok: false, code: 'NO_BRIDGE', why: br?.why ?? 'NOT_INSTALLED' };

  let dir;
  try {
    dir = authDir(serverId, { env, profile, operator });
  } catch (e) {
    return { ok: false, code: 'SIGN_IN_FAILED', why: e?.code ?? 'BAD_ID' };
  }
  const hadTokens = nonEmpty(fs, dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  takeCaught(serverId, { fs, env }); // a stale URL from an earlier attempt

  const spec = runtimeSpec({ id: serverId, label: entry.label ?? serverId }, entry, { bridge: br, env, profile, operator, signIn: true, node });
  let child = null;
  const spawnW = (...a) => {
    child = spawn(...a);
    return child;
  };

  let done = false;
  let settle;
  const result = new Promise((r) => { settle = r; });
  let pollTimer = null;
  let deadline = null;
  let opens = 0;
  let opening = false;
  const kill = () => {
    try { child?.kill?.('SIGTERM'); } catch { /* gone */ }
  };
  const finish = (r) => {
    if (done) return;
    done = true;
    if (pollTimer) clock.clearTimeout(pollTimer);
    if (deadline) clock.clearTimeout(deadline);
    if (!r.ok) {
      kill();
      if (!hadTokens) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
      }
    }
    takeCaught(serverId, { fs, env });
    settle(r);
  };

  const poll = async () => {
    pollTimer = null;
    if (done) return;
    const url = opening ? null : takeCaught(serverId, { fs, env });
    if (url) {
      if (!checkAuthUrl(url, entry)) return finish({ ok: false, code: 'AUTH_HOST' });
      if (opens >= MAX_OPENS) return finish({ ok: false, code: 'SIGN_IN_FAILED', why: 'TOO_MANY_PAGES' });
      opens += 1;
      opening = true;
      try {
        await opener(url);
      } catch {
        return finish({ ok: false, code: 'SIGN_IN_FAILED', why: 'OPEN_FAILED' });
      } finally {
        opening = false;
      }
    }
    if (!done) {
      pollTimer = clock.setTimeout(poll, pollMs);
      pollTimer?.unref?.();
    }
  };

  deadline = clock.setTimeout(() => finish({ ok: false, code: 'SIGN_IN_TIMEOUT' }), timeoutMs);
  deadline?.unref?.();
  pollTimer = clock.setTimeout(poll, 0);

  connect(spec, { spawn: spawnW, env, fs, clock, initTimeoutMs: timeoutMs + 5000 }).then(async (conn) => {
    const names = conn.tools().map((t) => t.name);
    await conn.close().catch(() => {});
    if (done) return;
    finish({ ok: true, tools: names.length, names });
  }, (e) => {
    finish({ ok: false, code: e?.code === 'MCP_TIMEOUT' ? 'SIGN_IN_TIMEOUT' : 'SIGN_IN_FAILED', why: typeof e?.code === 'string' ? e.code : 'MCP_CONNECT' });
  });
  return result;
}

/**
 * Sign out of one connector: stop its bridge (via `kill`), delete its token folder.
 * @param {string} serverId
 * @param {{fs?:typeof nodeFs, env?:NodeJS.ProcessEnv, profile?:'kiosk'|'desktop', operator?:string,
 *          kill?:(serverId:string) => unknown}} [o]
 * @returns {Promise<{removed:boolean}>}
 */
export async function signOut(serverId, { fs = nodeFs, env = process.env, profile = 'desktop', operator, kill } = {}) {
  try {
    await kill?.(serverId);
  } catch { /* already stopped */ }
  const dir = authDir(serverId, { env, profile, operator });
  const removed = fs.existsSync(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  takeCaught(serverId, { fs, env });
  return { removed };
}

/**
 * Kiosk staff Done: sign the operator out of every connector (the whole
 * `mcp-auth/op-<tag>` folder goes).
 * @returns {Promise<{removed:string[]}>} the server ids that had a folder
 */
export async function signOutOperator({ fs = nodeFs, env = process.env, operator, kill } = {}) {
  const root = authRoot({ env, profile: 'kiosk', operator });
  let ids = [];
  try {
    ids = fs.readdirSync(root);
  } catch { /* none */ }
  for (const id of ids) {
    try { await kill?.(id); } catch { /* already stopped */ }
  }
  fs.rmSync(root, { recursive: true, force: true });
  return { removed: ids };
}

/**
 * Engine start on a kiosk: remove operator token folders left by a crash,
 * except the operators in `keep`.
 * @returns {string[]} the operator tags removed
 */
export function sweepOperators({ fs = nodeFs, env = process.env, keep = [] } = {}) {
  const base = join(authRoot({ env, profile: 'kiosk', operator: '00000000' }), '..');
  const gone = [];
  let names = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    return gone;
  }
  for (const n of names) {
    const m = /^op-([0-9a-f]{8,32})$/.exec(n);
    if (!m || keep.includes(m[1])) continue;
    fs.rmSync(join(base, n), { recursive: true, force: true });
    gone.push(m[1]);
  }
  return gone;
}

/**
 * Has the bridge stored a token for this connector? File names only; the
 * contents are never read.
 */
export function signedIn(serverId, { fs = nodeFs, env = process.env, profile = 'desktop', operator } = {}) {
  let dir;
  try {
    dir = authDir(serverId, { env, profile, operator });
  } catch {
    return false;
  }
  try {
    return fs.readdirSync(join(dir, STORE_SUBDIR)).some((n) => TOKEN_NAME_RE.test(n));
  } catch {
    return false;
  }
}
