// Connections for Hands v1 (design 2026-12-26 and its critique, which wins where they differ).
//
// One list of outside servers: Maslow Connect's shared MCP registry, the same one Hub's
// Connections page shows (hubctl `connect-servers list` → `maslow-connect servers list --json`,
// schemaVersion 1). Hands keeps no second list: a Connect server Hands may use is an ordinary
// settings.mcpServers entry with `source:'connect'` and `connectId`, written by Hub's helper
// (hands.py mcp-connect-add, a confirm), and started through a launcher Connect owns:
//
//   argv: ['/usr/bin/maslow-connect', 'servers', 'run', '<connectId>']   (fixed, never from Connect output)
//
// Hands never holds a Composio key or an OAuth token: the launcher reads them itself. That
// launcher is not verified yet (Connect is not installed on this laptop, and no `servers run`
// has been seen), so every Connect entry stays dark: `connectState()` answers
// CONNECT_LAUNCHER_NEEDED and the registry refuses to start one until LAUNCHER_VERIFIED is set
// here, in code, after the launcher has been checked. Composio's accounts ride on the same
// launcher (Hub's reserved server id `apps`).
//
// Hands' own connectors.json (Canva, Miro through mcp-remote) is read as a compatibility
// source: mergedConnections() shows it in the same list, once per id, Connect's row first.
// Existing Canva/Miro settings entries keep working unchanged.
//
// v1 rules this module carries (the registry, risk/policy and runs apply them):
// - only tools whose server says readOnlyHint:true AND whose name passes a conservative read
//   allowlist are offered (connectReadTool); anything else, or anything unknown, is not offered;
// - desktop profile, owner audience, runs started from Hub or the overlay only (serversFor);
// - offered names start with CONNECT_NAME_PREFIX, so the recorder and replay can refuse them.

import * as nodeFs from 'node:fs';
import { execFile as nodeExecFile } from 'node:child_process';
import { safeText } from '../log.mjs';

export const CONNECT_BIN = '/usr/bin/maslow-connect';
/** Set only after `maslow-connect servers run <id>` has been checked to be a secret-free stdio launcher. */
export const LAUNCHER_VERIFIED = false;
/** Hub's reserved Connect server id for Your accounts (Composio), hubctl.py custom_server_args. */
export const COMPOSIO_SERVER_ID = 'apps';
/** Hands server ids of Connect entries: `cx-<connectId>`; `cx` and `cx-*` are reserved for them. */
export const CONNECT_ID_PREFIX = 'cx-';
/** A Connect id Hands accepts: Hub's SERVER_ID, short enough that `cx-<id>` is a Hands id (24). */
export const CONNECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,20}$/;
/** registry.offeredName of a Connect entry's tool: `m_cx_<id>_<tool>`. */
export const CONNECT_NAME_PREFIX = 'm_cx_';
export const CONNECT_LIST_TIMEOUT_MS = 10_000;
export const CONNECT_LIST_MAX = 64;
export const NEEDS_LAUNCHER = 'needs maslow-connect servers run launcher';
/** Why a Connect row cannot be used while the owner's brain may not hold account data (H3). */
export const NEEDS_TIER = 'needs your Claude Code plan, a paid or a local brain';
/** Why a Connect row whose id is longer than Hands' ids allow cannot be added. */
export const ID_TOO_LONG = 'its id is too long for Hands (21 characters at most)';

/** Is a settings id one of the reserved Connect ids? */
export const isConnectId = (id) => typeof id === 'string' && (id === 'cx' || id.startsWith(CONNECT_ID_PREFIX));
/** Is an offered tool name (registry.offeredName) a Connect entry's? */
export const isConnectName = (name) => typeof name === 'string' && name.startsWith(CONNECT_NAME_PREFIX);
/** The Hands server id for a Connect id, or null when it does not fit. */
export const connectServerId = (connectId) => (typeof connectId === 'string' && CONNECT_ID_RE.test(connectId) ? `${CONNECT_ID_PREFIX}${connectId}` : null);
/** The only argv a Connect entry may have. */
export const launcherArgv = (connectId) => [CONNECT_BIN, 'servers', 'run', connectId];
export const sameArgv = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Is the Connect binary one Hands may start? Root-owned, a regular file, not group- or
 * world-writable (the trusted-binary check the design asks for).
 * @param {{fs?:typeof nodeFs, path?:string}} [o]
 */
export function trustedBinary({ fs = nodeFs, path = CONNECT_BIN } = {}) {
  try {
    const st = fs.statSync(path);
    return st.isFile() && st.uid === 0 && (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

/**
 * May Connect entries start now? {ok:true} or {ok:false, code, why}. `verified` is for tests (a
 * stub launcher); the engine always passes the constant.
 * @param {{fs?:typeof nodeFs, path?:string, verified?:boolean}} [o]
 */
export function connectState({ fs = nodeFs, path = CONNECT_BIN, verified = LAUNCHER_VERIFIED } = {}) {
  let exists = false;
  try {
    exists = fs.statSync(path).isFile();
  } catch { /* missing */ }
  if (!exists) return { ok: false, code: 'CONNECT_UNAVAILABLE', why: 'Maslow Connect is not installed' };
  if (!trustedBinary({ fs, path })) return { ok: false, code: 'CONNECT_UNTRUSTED', why: 'Maslow Connect is not a root-owned program' };
  if (!verified) return { ok: false, code: 'CONNECT_LAUNCHER_NEEDED', why: NEEDS_LAUNCHER };
  return { ok: true };
}

/**
 * Composio (Your accounts through Connect's `apps` server): built behind the same launcher and
 * left disabled until it is verified. Never enabled by a setting.
 * @param {{ok:boolean, code?:string, why?:string}} state  connectState()
 */
export function composioStatus(state) {
  if (state?.ok) return { enabled: true, state: 'ready' };
  if (state?.code === 'CONNECT_LAUNCHER_NEEDED') return { enabled: false, state: 'needs-launcher', why: NEEDS_LAUNCHER };
  return { enabled: false, state: 'unavailable', why: `${state?.why ?? 'Maslow Connect is not ready'}; then it ${NEEDS_LAUNCHER}` };
}

// ---------------------------------------------------------------- read-only tools (v1)

/** Read verbs: a v1 tool name starts with one (list_files, getUser), has one after an app prefix
 * (GMAIL_FETCH_EMAILS) or ends with one (GOOGLECALENDAR_EVENTS_LIST). */
const READ_VERBS = new Set(['get', 'list', 'search', 'fetch', 'find', 'read', 'query', 'lookup', 'describe', 'view', 'show', 'count']);
/** Any of these as a word of the name and it is not offered, whatever its hints say. */
const WRITE_WORDS = new Set(['create', 'update', 'upsert', 'insert', 'add', 'set', 'put', 'post', 'patch', 'edit', 'modify',
  'move', 'copy', 'rename', 'draft', 'drafts', 'label', 'tag', 'delete', 'remove', 'trash', 'purge', 'archive', 'clear', 'reset',
  'send', 'reply', 'forward', 'share', 'invite', 'publish', 'upload', 'import', 'export', 'download', 'pay', 'charge',
  'transfer', 'book', 'schedule', 'accept', 'decline', 'approve', 'grant', 'revoke', 'execute', 'exec', 'run', 'call',
  'invoke', 'trigger', 'login', 'auth', 'token', 'secret', 'password', 'key', 'or', 'and', 'then', 'batch', 'bulk']);

/** A tool name as lower-case words: snake, kebab, dotted and camelCase all split. */
export function nameWords(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1_$2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());
}

/**
 * Is this listed tool one a v1 Connect entry may offer? Only with the server's own
 * readOnlyHint:true, no destructiveHint:true, a read verb in the name's first, second or last
 * word, and no write word anywhere (GET_OR_CREATE, list_and_delete). Missing annotations, an
 * unknown name or any doubt: not offered.
 * @param {{name?:string, annotations?:{readOnlyHint?:boolean, destructiveHint?:boolean, openWorldHint?:boolean}}} tool
 */
export function connectReadTool(tool) {
  const name = tool?.name;
  if (typeof name !== 'string' || !name || name.length > 128) return false;
  const ann = tool.annotations;
  if (!ann || typeof ann !== 'object' || ann.readOnlyHint !== true || ann.destructiveHint === true) return false;
  const w = nameWords(name);
  if (!w.length || w.some((x) => WRITE_WORDS.has(x))) return false;
  return READ_VERBS.has(w[0]) || (w.length > 2 && READ_VERBS.has(w[1])) || (w.length > 1 && READ_VERBS.has(w[w.length - 1]));
}

// ---------------------------------------------------------------- the one list

/**
 * Connect's server list (schemaVersion 1) as safe rows, the way hubctl.py safe_server keeps it:
 * id, name, web or local, built in or not. No command, URL or secret is kept.
 * @param {unknown} value  parsed `maslow-connect servers list --json`
 * @returns {{id:string, name:string, kind:'web'|'local', builtin:boolean, composio:boolean}[]|null}  null = unsupported
 */
export function parseConnectList(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1) return null;
  const servers = Array.isArray(value.servers) ? value.servers : [];
  const out = [];
  const seen = new Set();
  for (const s of servers.slice(0, CONNECT_LIST_MAX)) {
    if (!s || typeof s !== 'object' || typeof s.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(s.id) || seen.has(s.id)) continue;
    seen.add(s.id);
    out.push({
      id: s.id,
      name: safeText(s.name ?? s.id, 80) || s.id,
      kind: s.transport?.type === 'http' ? 'web' : 'local',
      builtin: s.source === 'builtin',
      composio: s.id === COMPOSIO_SERVER_ID,
    });
  }
  return out;
}

/**
 * Read Connect's list through the trusted binary (10 s). Null when Connect is missing, not
 * trusted, slow or answers something else: the merged list then shows Hands' own rows only.
 * @param {{execFile?:Function, fs?:typeof nodeFs, path?:string, timeoutMs?:number}} [o]
 */
export function readConnectList({ execFile = nodeExecFile, fs = nodeFs, path = CONNECT_BIN, timeoutMs = CONNECT_LIST_TIMEOUT_MS } = {}) {
  if (!trustedBinary({ fs, path })) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      execFile(path, ['servers', 'list', '--json'], { timeout: timeoutMs, maxBuffer: 1024 * 1024, env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '' } }, (err, stdout) => {
        if (err) return resolve(null);
        try {
          resolve(parseConnectList(JSON.parse(String(stdout))));
        } catch {
          resolve(null);
        }
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * The one list Hub and `hands connections` show: Connect's servers first, then Hands' own
 * connectors.json entries (Canva, Miro) that Connect does not list (the compatibility read),
 * each with what Hands does with it. Kiosk profile: Connect rows are listed but never usable.
 * A Connect row is not usable either while the owner's brain may not hold account data (`tierOk`
 * false, floor.accountTierOk: a free or unknown-tier API brain, or a Codex plan; the owner's Claude
 * Code plan may since 2026-12-27; risk/policy refuses every Connect call with ACCOUNT_TIER), or when
 * its id does not fit a Hands id (`cx-<id>`).
 * @param {{connect:ReturnType<typeof parseConnectList>, catalog?:Record<string, {label:string}>|null,
 *          servers?:object[], profile?:string, state?:{ok:boolean, code?:string, why?:string}, tierOk?:boolean}} o
 */
export function mergedConnections({ connect, catalog = null, servers = [], profile = 'kiosk', state = { ok: false, code: 'CONNECT_UNAVAILABLE' }, tierOk = false }) {
  const list = Array.isArray(servers) ? servers : [];
  const byConnect = new Map(list.filter((s) => s?.source === 'connect').map((s) => [s.connectId, s]));
  const byCatalog = new Map(list.filter((s) => s?.catalog).map((s) => [s.catalog, s]));
  const rows = [];
  const hands = (s) => (s ? { id: s.id, enabled: s.enabled === true, tools: Object.keys(s.tools ?? {}).length } : null);
  const why = (c) => (profile !== 'desktop' ? 'desktop only' : !state.ok ? state.why ?? NEEDS_LAUNCHER
    : !connectServerId(c.id) ? ID_TOO_LONG : tierOk !== true ? NEEDS_TIER : null);
  for (const c of Array.isArray(connect) ? connect : []) {
    const w = why(c);
    rows.push({
      id: c.id, name: c.name, from: 'connect', kind: c.kind, composio: c.composio === true,
      hands: hands(byConnect.get(c.id)), usable: w === null, why: w,
    });
  }
  const listed = new Set(rows.map((r) => r.id));
  for (const [id, entry] of Object.entries(catalog ?? {})) {
    if (listed.has(id)) {
      // Connect lists it too: one row; Hands' own sign-in still drives its own entry
      const r = rows.find((x) => x.id === id);
      r.handsCatalog = hands(byCatalog.get(id));
      continue;
    }
    rows.push({ id, name: safeText(entry?.label ?? id, 80), from: 'hands', kind: 'web', composio: false, hands: hands(byCatalog.get(id)), usable: true, why: null });
  }
  // Connect entries whose server Connect no longer lists: shown so Hub can remove them
  for (const [cid, s] of byConnect) {
    if (!listed.has(cid)) rows.push({ id: cid, name: safeText(s.label, 80), from: 'connect', kind: 'local', composio: cid === COMPOSIO_SERVER_ID, hands: hands(s), usable: false, why: 'not in Maslow Connect any more' });
  }
  return { connect: state.ok ? 'ready' : state.code === 'CONNECT_LAUNCHER_NEEDED' ? 'needs-launcher' : 'unavailable', composio: composioStatus(state), rows };
}
