// The connector helper: mcp-remote (geelen/mcp-remote, MIT), pinned 0.19.0
// (WAVE2.md §4.2, lane `connectors`).
//
// mcp-remote turns a remote OAuth MCP server into a local stdio one. It does
// OAuth 2.1, dynamic client registration and PKCE, and keeps the tokens in its
// own store under MCP_REMOTE_CONFIG_DIR. Hands only chooses that folder (one per
// server, and per staff operator on a kiosk) and deletes it on sign-out; it
// never reads, copies or logs what is inside.
//
// It is installed by laptop/hands-bridge-install into Hands' own data folder,
// never fetched with npx at run time, so the engine keeps zero npm dependencies.
//
// Browser opening (checked in the 0.19.0 tarball, 2026-12-21): mcp-remote calls
// the `open` package, which on Linux runs its OWN bundled `xdg-open` script when
// that file is executable, else `xdg-open` from PATH. If that fails it falls
// back to the absolute /usr/bin/xdg-open, then gio, x-www-browser and
// sensible-browser. So the URL catcher (bin/hands-url-catcher/xdg-open) works
// only because (1) the installer removes the execute bit from every bundled
// `open/xdg-open`, which detectBridge checks, (2) the catcher is first in PATH,
// and (3) the catcher always exits 0, so the fallbacks never run.
//
// The whole tree is pinned (review wave 2 #3), not only mcp-remote's tarball: laptop/bridge/ holds
// the package.json and package-lock.json the installer runs `npm ci` from (every transitive
// package by exact version and sha512), and BRIDGE_TREE_SHA256 is the hash of every file npm lays
// out from it. The installer refuses a tree with another hash, and detectBridge re-hashes the files
// on disk, so an install that drifted (a dependency changed or edited after install) never runs.

import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stateDir, runtimeDir, handsRoot } from '../paths.mjs';
import { mcpWorkDir } from './stdio.mjs';

export const BRIDGE = Object.freeze({ name: 'mcp-remote', version: '0.19.0', licence: 'MIT' });
/** sha512 of mcp-remote-0.19.0.tgz as the npm registry published it (npm view mcp-remote@0.19.0 dist.integrity). */
export const BRIDGE_INTEGRITY = 'sha512-AUXj8NK0hNhpJRICZaWaHl6O7pbg7TnwMJi3viQuZAlKdmXfsfCgtJWhO+uHzmFcydOTBX8ltkI0G2VfulOZaw==';
/**
 * treeHash() of node_modules as `npm ci` lays it out from laptop/bridge/package-lock.json
 * (13 packages, all MIT; laptop/bridge/TREE.sha256 holds the same value, a test checks).
 */
export const BRIDGE_TREE_SHA256 = '29e8d1d081a7b77fd9d78968ecf42c3553a49cd09f3172536c37f0af43a8d3ae';
/** A tree with more files or bytes than this is not the pinned one (and is not hashed further). */
export const TREE_MAX_FILES = 2000;
export const TREE_MAX_BYTES = 32 * 1024 * 1024;

/**
 * sha256 over every entry under `<prefix>/node_modules`, sorted by path: `F <path> <sha256>` for a
 * file, `L <path> <target>` for a symlink, `X <path>` for anything else. npm's own
 * node_modules/.package-lock.json is left out (it is npm's cache of the lockfile). File modes are
 * not part of it (the installer clears the bundled opener's execute bit; detectBridge checks that).
 * Null when the folder is missing or too big.
 * @param {string} prefix @param {{fs?:typeof nodeFs}} [o]
 * @returns {string|null}
 */
export function treeHash(prefix, { fs = nodeFs } = {}) {
  const root = join(prefix, 'node_modules');
  const lines = [];
  let files = 0;
  let bytes = 0;
  const walk = (rel) => {
    const names = fs.readdirSync(rel ? join(root, rel) : root).map(String).sort();
    for (const name of names) {
      const r = rel ? `${rel}/${name}` : name;
      if (r === '.package-lock.json') continue;
      if (++files > TREE_MAX_FILES) throw new Error('too many files');
      const abs = join(root, r);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) lines.push(`L ${r} ${fs.readlinkSync(abs)}`);
      else if (st.isDirectory()) walk(r);
      else if (st.isFile()) {
        bytes += st.size;
        if (bytes > TREE_MAX_BYTES) throw new Error('too big');
        lines.push(`F ${r} ${createHash('sha256').update(fs.readFileSync(abs)).digest('hex')}`);
      } else lines.push(`X ${r}`);
    }
  };
  try {
    walk('');
  } catch {
    return null;
  }
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** Seconds the bridge waits for the person to finish signing in (its own default is 30). */
export const SIGN_IN_AUTH_TIMEOUT_S = 300;
/** Folder holding the `xdg-open` catcher; put first in the bridge's PATH. */
export const urlCatcherDir = () => join(handsRoot(), 'bin', 'hands-url-catcher');
/** Where the catcher writes a sign-in URL for one server (inside the 0700 stdio work folder). */
export const catchPath = (serverId, env = process.env) => join(mcpWorkDir(serverId, env), 'signin-url');
const SERVER_ID_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const OPERATOR_RE = /^[0-9a-f]{8,32}$/;

function dataHome(env) {
  return env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share');
}

/**
 * Install locations: `${XDG_DATA_HOME:-~/.local/share}/maslow-hands/bridges/mcp-remote-0.19.0`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{prefix:string, bin:string, client:string, installed:string, pkg:string, openers:string[]}}
 */
export function bridgePaths(env = process.env) {
  const prefix = join(dataHome(env), 'maslow-hands', 'bridges', `${BRIDGE.name}-${BRIDGE.version}`);
  const mod = join(prefix, 'node_modules', BRIDGE.name);
  return {
    prefix,
    bin: join(mod, 'dist', 'proxy.js'),
    client: join(mod, 'dist', 'client.js'),
    installed: join(prefix, 'INSTALLED'),
    pkg: join(mod, 'package.json'),
    // the `open` package's own xdg-open, hoisted or nested
    openers: [join(prefix, 'node_modules', 'open', 'xdg-open'), join(mod, 'node_modules', 'open', 'xdg-open')],
  };
}

/**
 * Is the pinned bridge installed, and is it safe to run? `tree` is the expected treeHash (tests
 * lay out a fake tree and pass its hash).
 * @param {{fs?:typeof nodeFs, env?:NodeJS.ProcessEnv, tree?:string}} [o]
 * @returns {Promise<{ok:true, bin:string, client:string, version:string}|{ok:false, why:'NOT_INSTALLED'|'INCOMPLETE'|'WRONG_VERSION'|'OPENER_EXECUTABLE'|'MODIFIED'}>}
 */
export async function detectBridge({ fs = nodeFs, env = process.env, tree = BRIDGE_TREE_SHA256 } = {}) {
  const p = bridgePaths(env);
  let rec;
  try {
    rec = fs.readFileSync(p.installed, 'utf8');
  } catch {
    return { ok: false, why: 'NOT_INSTALLED' };
  }
  const field = (k) => (new RegExp(`^${k}=(.*)$`, 'm').exec(rec)?.[1] ?? '').trim();
  if (field('version') !== BRIDGE.version) return { ok: false, why: 'WRONG_VERSION' };
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(p.pkg, 'utf8'));
    fs.statSync(p.bin);
    fs.statSync(p.client);
  } catch {
    return { ok: false, why: 'INCOMPLETE' };
  }
  if (pkg?.name !== BRIDGE.name || pkg?.version !== BRIDGE.version) return { ok: false, why: 'WRONG_VERSION' };
  for (const o of p.openers) {
    let st;
    try {
      st = fs.statSync(o);
    } catch {
      continue;
    }
    if (st.mode & 0o111) return { ok: false, why: 'OPENER_EXECUTABLE' };
  }
  // every file, every dependency: exactly the pinned tree (review wave 2 #3)
  if (treeHash(p.prefix, { fs }) !== tree) return { ok: false, why: 'MODIFIED' };
  return { ok: true, bin: p.bin, client: p.client, version: BRIDGE.version };
}

/**
 * The bridge's command line. Node is named explicitly (the script's
 * `#!/usr/bin/env node` would depend on the child's PATH).
 * @param {{url:string, port:number}} entry
 * @param {{bin:string, node?:string, signIn?:boolean}} o
 */
export function bridgeArgv(entry, { bin, node = process.execPath, signIn = false } = {}) {
  if (typeof bin !== 'string' || !bin.startsWith('/')) throw new Error('bridgeArgv: absolute bin required');
  const argv = [node, bin, entry.url, String(entry.port), '--transport', 'http-only', '--silent'];
  if (signIn) argv.push('--auth-timeout', String(SIGN_IN_AUTH_TIMEOUT_S));
  return argv;
}

/**
 * The bridge's token folder for one server. Desktop: `<state>/mcp-auth/self/<id>`
 * (kept until Disconnect). Kiosk: `<runtime>/mcp-auth/op-<tag>/<id>`, one per
 * staff operator, removed at staff Done and gone after a reboot.
 * @param {string} serverId
 * @param {{env?:NodeJS.ProcessEnv, profile?:'kiosk'|'desktop', operator?:string}} [o]
 */
export function authDir(serverId, { env = process.env, profile = 'desktop', operator } = {}) {
  if (!SERVER_ID_RE.test(String(serverId))) throw new Error('authDir: bad server id');
  return join(authRoot({ env, profile, operator }), serverId);
}

/** The folder holding every server's token folder for this scope. */
export function authRoot({ env = process.env, profile = 'desktop', operator } = {}) {
  if (profile === 'kiosk') {
    if (!OPERATOR_RE.test(String(operator ?? ''))) throw Object.assign(new Error('authDir: a kiosk needs the staff operator tag'), { code: 'NO_OPERATOR' });
    return join(runtimeDir(env), 'mcp-auth', `op-${operator}`);
  }
  return join(stateDir(env), 'mcp-auth', 'self');
}

/**
 * Extra environment for the bridge (on top of the wave-1 stdio allowlist):
 * the catalog's envKeys plus the catcher's output file and BROWSER.
 * @param {{envKeys?:string[]}} entry
 * @param {{env?:NodeJS.ProcessEnv, profile?:'kiosk'|'desktop', operator?:string, serverId:string}} o
 */
export function bridgeEnv(entry, { env = process.env, profile = 'desktop', operator, serverId } = {}) {
  const id = serverId ?? entry?.id;
  const out = {};
  if ((entry?.envKeys ?? ['MCP_REMOTE_CONFIG_DIR']).includes('MCP_REMOTE_CONFIG_DIR')) out.MCP_REMOTE_CONFIG_DIR = authDir(id, { env, profile, operator });
  out.HANDS_URL_CATCH = catchPath(id, env);
  out.BROWSER = join(urlCatcherDir(), 'xdg-open');
  return out;
}

/**
 * The run-time stdio spec for a connector: the saved spec with argv rebuilt from
 * the bridge found now, plus the `bridge` field stdio.mjs reads (env and PATH
 * prefix). `bridge` is never a settings key (validateMcpServers refuses it).
 */
export function runtimeSpec(spec, entry, { bridge, env = process.env, profile = 'desktop', operator, signIn = false, node } = {}) {
  return {
    ...spec,
    transport: 'stdio',
    argv: bridgeArgv(entry, { bin: bridge.bin, node, signIn }),
    bridge: { env: bridgeEnv(entry, { env, profile, operator, serverId: spec.id }), pathPrefix: urlCatcherDir() },
  };
}
