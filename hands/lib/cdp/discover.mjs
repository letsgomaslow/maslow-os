// Finding demo Chrome's DevTools endpoint (DESIGN.md §2 Lane 1, §8.1;
// design/chrome.md §2.3, §3.1). Read-only: reads a file, asks /json/version,
// runs `ss`, reads /proc/<pid>/cmdline. Every function takes its deps.

import { readFileSync } from 'node:fs';
import { execFile as execFileCb } from 'node:child_process';
import { join } from 'node:path';

const PORT_FILE = 'DevToolsActivePort';
const BROWSER_PATH_RE = /^\/devtools\/browser\/[A-Za-z0-9-]{1,64}$/;
const PROBE_TIMEOUT_MS = 1000;
const PROBE_MAX_BYTES = 16 * 1024;

/** execFile as a promise of stdout, with a timeout and no shell. */
export function defaultExecFile(file, args, { timeout = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    execFileCb(file, args, { timeout, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

const validPort = (n) => Number.isInteger(n) && n > 0 && n < 65536;

/**
 * Read `<profile>/DevToolsActivePort`: line 1 the port, line 2 the browser
 * WebSocket path. Null when missing or malformed.
 * @param {string} profile demo Chrome's --user-data-dir
 * @param {{fs?: {readFileSync: Function}}} [deps]
 * @returns {{port: number, browserPath: string} | null}
 */
export function readActivePort(profile, { fs = { readFileSync } } = {}) {
  let text;
  try {
    text = fs.readFileSync(join(profile, PORT_FILE), 'utf8');
  } catch {
    return null;
  }
  const [portLine = '', pathLine = ''] = String(text).split('\n').map((l) => l.trim());
  if (!/^\d{1,5}$/.test(portLine)) return null;
  const port = Number(portLine);
  if (!validPort(port) || !BROWSER_PATH_RE.test(pathLine)) return null;
  return { port, browserPath: pathLine };
}

/** Body text, or null once it passes `max` bytes (stops reading there). */
async function readCapped(res, max) {
  if (!res.body?.getReader) {
    const t = await res.text();
    return Buffer.byteLength(t) > max ? null : t;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * GET `http://127.0.0.1:<port>/json/version` (1 s, no redirects, ≤ 16 KB).
 * The returned WebSocket URL must point back at exactly 127.0.0.1:<port>.
 * @param {number} port
 * @param {{fetch?: typeof fetch, timeoutMs?: number}} [deps]
 * @returns {Promise<{browser: string, webSocketDebuggerUrl: string, browserPath: string} | null>}
 */
export async function probe(port, { fetch: fetchImpl = globalThis.fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  if (!validPort(port)) return null;
  let body;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const text = await readCapped(res, PROBE_MAX_BYTES);
    if (text === null) return null;
    body = JSON.parse(text);
  } catch {
    return null;
  }
  const ws = body?.webSocketDebuggerUrl;
  if (typeof ws !== 'string') return null;
  let u;
  try {
    u = new URL(ws);
  } catch {
    return null;
  }
  if (u.protocol !== 'ws:' || u.hostname !== '127.0.0.1' || Number(u.port) !== port) return null;
  if (!BROWSER_PATH_RE.test(u.pathname) || u.search || u.hash) return null;
  return { browser: typeof body.Browser === 'string' ? body.Browser.slice(0, 80) : '', webSocketDebuggerUrl: ws, browserPath: u.pathname };
}

/**
 * Parse `ss -ltnH` / `ss -ltnpH` lines into local addresses and owning pids.
 * A line: `LISTEN 0 10 127.0.0.1:41567 0.0.0.0:* users:(("chrome",pid=26064,fd=67))`.
 * @param {string} text
 * @param {number} port only lines whose local port is this one
 * @returns {{addr: string, pids: number[]}[]}
 */
export function parseSs(text, port) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    const local = cols[3];
    const m = /^(.*):(\d+)$/.exec(local);
    if (!m || Number(m[2]) !== port) continue;
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((x) => Number(x[1]));
    out.push({ addr: local, pids });
  }
  return out;
}

/**
 * Local listen addresses for a TCP port, e.g. `["127.0.0.1:41567"]`.
 * @param {number} port
 * @param {{execFile?: typeof defaultExecFile}} [deps]
 * @returns {Promise<string[]>}
 */
export async function listenAddrs(port, { execFile = defaultExecFile } = {}) {
  if (!validPort(port)) return [];
  let text;
  try {
    text = await execFile('ss', ['-ltnH', `sport = :${port}`]);
  } catch {
    return [];
  }
  return parseSs(text, port).map((r) => r.addr);
}

/**
 * Read `/proc/<pid>/cmdline` as an argument list.
 * @param {number} pid
 * @param {{fs?: {readFileSync: Function}}} [deps]
 * @returns {string[] | null}
 */
export function cmdlineOf(pid, { fs = { readFileSync } } = {}) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    const args = String(raw).split('\0').filter(Boolean);
    // Chrome rewrites its own argv into one space-joined string (found live in
    // H21: `/opt/google/chrome/chrome --ozone-… --user-data-dir=…` with no NULs).
    // Split that form on spaces; the demo profile path has none.
    if (args.length === 1 && args[0].includes(' --')) return args[0].split(' ').filter(Boolean);
    return args;
  } catch {
    return null;
  }
}

const stripSlash = (p) => p.replace(/\/+$/, '');

/**
 * True when `args` is demo Chrome's browser process: it has
 * `--user-data-dir=<profile>` and `--class=kiosk-demo`, and never `kiosk-payload`.
 * @param {string[]} args
 * @param {string} profile
 */
export function isDemoChromeArgs(args, profile) {
  if (!Array.isArray(args)) return false;
  if (args.some((a) => a.includes('kiosk-payload'))) return false;
  const dirs = args.filter((a) => a.startsWith('--user-data-dir=')).map((a) => stripSlash(a.slice(16)));
  if (dirs.length !== 1 || dirs[0] !== stripSlash(profile)) return false;
  return args.includes('--class=kiosk-demo');
}

/**
 * Which of `pids` are the demo Chrome, by command line alone (no port, no gate). Used to keep the
 * demo / Hands Chrome off the desktop route even when its gate fails (review 2026-12-21 #1).
 * @param {Iterable<number>} pids
 * @param {{fs?: {readFileSync: Function}, profile: string}} deps
 * @returns {number[]}
 */
export function demoChromePids(pids, { fs = { readFileSync }, profile }) {
  const out = [];
  for (const pid of new Set(pids)) {
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (isDemoChromeArgs(cmdlineOf(pid, { fs }), profile)) out.push(pid);
  }
  return out;
}

/**
 * The pid listening on `port`, checked to be demo Chrome. Every pid that
 * owns the listening socket must pass `isDemoChromeArgs`.
 * @param {number} port
 * @param {{execFile?: typeof defaultExecFile, fs?: {readFileSync: Function}, profile: string}} deps
 * @returns {Promise<{ok: true, pid: number, args: string[]} | {ok: false, reason: 'no_listener'|'not_demo_chrome'}>}
 */
export async function demoChromePid(port, { execFile = defaultExecFile, fs = { readFileSync }, profile }) {
  let text;
  try {
    text = await execFile('ss', ['-ltnpH', `sport = :${port}`]);
  } catch {
    return { ok: false, reason: 'no_listener' };
  }
  const rows = parseSs(text, port);
  const pids = [...new Set(rows.flatMap((r) => r.pids))];
  if (!rows.length) return { ok: false, reason: 'no_listener' };
  if (!pids.length) return { ok: false, reason: 'not_demo_chrome' };
  let first = null;
  for (const pid of pids) {
    const args = cmdlineOf(pid, { fs });
    if (!isDemoChromeArgs(args, profile)) return { ok: false, reason: 'not_demo_chrome' };
    first ??= { pid, args };
  }
  return { ok: true, ...first };
}
