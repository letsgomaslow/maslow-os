// Privacy-safe logging (DESIGN.md §4.3, §4.4, §8.6, §8.11). Frozen shared contract.
//
// Nothing written here may contain a goal, a model `say`, typed values, page
// text, URLs with paths or queries, or secrets. The helpers below enforce what
// they can (field whitelists, host-only URLs, key-name redaction); callers
// still must not pass page text or secrets in.

import { mkdirSync, appendFileSync, statSync, readFileSync, renameSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activityPath, auditPath, stepsPath } from './paths.mjs';
import { RUN_ID_RE, SOURCES, MODES, CATEGORIES, OUTCOMES, ERROR_CODES } from './protocol.mjs';

export const ROTATE_LINES = 1000;
export const ROTATE_BYTES = 512 * 1024;

// C0/C1 controls, bidi overrides/isolates, zero-width and BOM characters.
const cp = (n) => String.fromCharCode(n);
const range = (a, b) => `${cp(a)}-${cp(b)}`;
const UNSAFE_CHARS = new RegExp(
  `[${range(0x00, 0x1f)}${range(0x7f, 0x9f)}${range(0x200b, 0x200f)}${range(0x2028, 0x202e)}${range(0x2060, 0x2069)}${cp(0xfeff)}]`,
  'g',
);
const URL_IN_TEXT = /\b([a-z][a-z0-9+.-]{1,15}):\/\/[^\s"'<>]+/gi;

/**
 * Plain, single-line, length-capped text for logs, status and labels: NFKC,
 * control/bidi/zero-width characters removed, whitespace collapsed, any URL
 * replaced by its host, cut to `max` characters with an ellipsis.
 * @param {unknown} s
 * @param {number} [max=160]
 * @returns {string}
 */
export function safeText(s, max = 160) {
  if (s === null || s === undefined) return '';
  let t = String(s).normalize('NFKC').replace(UNSAFE_CHARS, ' ');
  t = t.replace(URL_IN_TEXT, (m) => hostOf(m) || '[link]');
  t = t.replace(/\s+/g, ' ').trim();
  const chars = Array.from(t);
  if (chars.length <= max) return t;
  return chars.slice(0, Math.max(0, max - 1)).join('').trimEnd() + '…';
}

/**
 * Host (with port when present) of a URL, lower-case, no user info, path,
 * query or fragment. For non-network schemes (`file:`, `data:`, `chrome:` …)
 * returns just the scheme. Empty string when it is not a URL.
 * @param {unknown} url
 * @returns {string}
 */
/**
 * A window class as a person reads it: a reverse-DNS app id (three or more plain parts, as desktop
 * entries name them: `com.anthropic.Claude`, `org.gnome.TextEditor`) shows its last part; any other
 * class is kept (`firefox`, a Chrome app's `chrome-…__-Default`).
 */
export function friendlyClass(cls) {
  return /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9][A-Za-z0-9-]*){2,}$/.test(cls) ? cls.slice(cls.lastIndexOf('.') + 1) : cls;
}

export function hostOf(url) {
  if (typeof url !== 'string' || !url) return '';
  let u;
  try {
    u = new URL(url);
  } catch {
    return '';
  }
  if (u.host) return u.host.toLowerCase();
  return u.protocol.toLowerCase();
}

function ensureDir(file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
}

/** Rotate `file` to `file.1` (one old file kept) when adding `addBytes` would pass a limit. */
function rotateIfNeeded(file, addBytes, fs) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return;
  }
  let rotate = size + addBytes > ROTATE_BYTES;
  if (!rotate) {
    // file is at most 512 KB here, so counting lines is cheap
    const text = fs.readFileSync(file);
    let lines = 0;
    for (const b of text) if (b === 0x0a) lines++;
    rotate = lines >= ROTATE_LINES;
  }
  if (rotate) fs.renameSync(file, file + '.1');
}

function appendJsonLine(file, record, fs) {
  const line = JSON.stringify(record) + '\n';
  ensureDir(file);
  rotateIfNeeded(file, Buffer.byteLength(line), fs);
  fs.appendFileSync(file, line, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // best effort; the dir is 0700 anyway
  }
}

const DEFAULT_FS = { statSync, readFileSync, renameSync, appendFileSync, chmodSync };
const nowIso = () => new Date().toISOString();
const pick = (v, list) => (list.includes(v) ? v : null);
const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);

/**
 * Append one run-end line to activity.jsonl (§4.3). Only
 * `{ts, run, source, mode, category, host, n_steps, outcome}` (and a failed run's `code`) are written;
 * anything else in `entry` is dropped. `host` may be a URL; only its host is kept.
 * Rotates at 1000 lines or 512 KB.
 * @param {{ts?:string, run:string, source?:string, mode?:string, category?:string|null,
 *          host?:string, n_steps?:number, outcome:string, code?:string}} entry
 * @param {{env?: NodeJS.ProcessEnv, path?: string, fs?: object, now?: () => string}} [opts]
 * @returns {object} the record written
 */
export function appendActivity(entry, opts = {}) {
  const { env = process.env, path = activityPath(env), fs = DEFAULT_FS, now = nowIso } = opts;
  const ts = typeof entry.ts === 'string' ? safeText(entry.ts, 40) : now();
  if (entry.kind === 'preset') {
    // WAVE2 §1.2: one line per preset switch, ids and fixed words only
    const record = {
      ts, kind: 'preset', from: presetId(entry.from), to: presetId(entry.to), by: pick(entry.by, PRESET_LINE_BY),
      staff: entry.staff === true, at: typeof entry.at === 'string' ? safeText(entry.at, 40) : ts,
    };
    appendJsonLine(path, record, fs);
    return record;
  }
  const host = entry.host ? hostOf(entry.host) || hostOf('http://' + entry.host) : '';
  const record = {
    ts,
    run: RUN_ID_RE.test(entry.run ?? '') ? entry.run : null,
    source: pick(entry.source, SOURCES),
    mode: pick(entry.mode, MODES),
    category: pick(entry.category, CATEGORIES),
    host: host || null,
    n_steps: count(entry.n_steps),
    outcome: pick(entry.outcome, OUTCOMES),
  };
  // WAVE2 §1.2, §2: the preset the run ran under, and how many saved steps it replayed
  if (presetId(entry.preset)) record.preset = presetId(entry.preset);
  if (entry.memory && typeof entry.memory === 'object') record.memory = { replayed: count(entry.memory.replayed), healed: count(entry.memory.healed) };
  // a failed run's error code (NO_TARGET, CDP_GATE …), so the Hub can say why; protocol codes only
  if (record.outcome === 'failed' && ERROR_CODES.includes(entry.code)) record.code = entry.code;
  appendJsonLine(path, record, fs);
  return record;
}

const PRESET_ID_RE = /^(lockdown|browser|presenter|staff_desktop|desktop|open|c-[a-z0-9][a-z0-9-]{0,29})$/;
const PRESET_LINE_BY = ['hub', 'boot', 'staff_end', 'expiry', 'migrate'];
const presetId = (v) => (typeof v === 'string' && PRESET_ID_RE.test(v) ? v : null);

const STEP_TEXT = { route: 10, app: 80, title: 40, kind: 20, combo: 40, dir: 10, effect: 20, labelSource: 10, labelCategory: 40, level: 10, category: 40, by: 10,
  // run_command / launch_app (access/audit hostStepLine): the command text, never its output
  command: 300, cwd: 120, refused: 40 };
const STEP_RULE_RE = /^[a-z0-9-]{1,40}$/;
/** wave 3 §2.1: the step's network tally (counts only; netgate.closeWindow). */
export const STEP_NET_KEYS = Object.freeze(['writes', 'blocked', 'quietBlocked', 'quietWrites', 'sameSiteWrites', 'wsFrames']);
const num = (v) => (Number.isFinite(v) ? Math.round(v) : null);
const pair = (v) => (Array.isArray(v) && v.length === 2 ? [num(v[0]), num(v[1])] : null);

/**
 * Append one step line to steps.jsonl (WAVE1 §4.9, WAVE2 §3.3), as access/audit.mjs
 * desktopStepLine builds it: only its fields, text capped, numbers and ids checked. Never typed
 * text (only its length), images, tool results or rule facts. Same rotation as activity.
 * @param {object} entry @param {{env?: NodeJS.ProcessEnv, path?: string, fs?: object, now?: () => string}} [opts]
 * @returns {object} the record written
 */
export function appendStep(entry, opts = {}) {
  const { env = process.env, path = stepsPath(env), fs = DEFAULT_FS, now = nowIso } = opts;
  const record = {
    ts: typeof entry.ts === 'string' ? safeText(entry.ts, 40) : now(),
    run: RUN_ID_RE.test(entry.run ?? '') ? entry.run : null,
    n: Number.isSafeInteger(entry.n) ? entry.n : null,
  };
  for (const [k, max] of Object.entries(STEP_TEXT)) {
    if (typeof entry[k] === 'string') record[k] = safeText(entry[k], max);
    else if (entry[k] === null && k !== 'title') record[k] = null;
  }
  for (const k of ['point', 'to']) if (k in entry) record[k] = pair(entry[k]);
  for (const k of ['len', 'via', 'amount']) if (k in entry) record[k] = Number.isSafeInteger(entry[k]) ? entry[k] : null;
  for (const k of ['exit', 'ms']) if (k in entry && Number.isSafeInteger(entry[k])) record[k] = entry[k];
  for (const k of ['timedOut', 'window']) if (typeof entry[k] === 'boolean') record[k] = entry[k];
  if (entry.unverified === true) record.unverified = true;
  if (typeof entry.rule === 'string' && STEP_RULE_RE.test(entry.rule)) record.rule = entry.rule;
  if (entry.net && typeof entry.net === 'object') {
    const net = {};
    for (const k of STEP_NET_KEYS) if (Number.isSafeInteger(entry.net[k]) && entry.net[k] >= 0) net[k] = entry.net[k];
    record.net = net;
  }
  appendJsonLine(path, record, fs);
  return record;
}

const NAME_RE = /^[a-z_][a-z0-9_.]{0,63}$/;
const names = (a) => (Array.isArray(a) ? a.filter((n) => typeof n === 'string' && NAME_RE.test(n)).slice(0, 64) : []);

/**
 * Append one Odoo read to odoo-audit.jsonl (§4.4): names and counts, never values.
 * Same rotation as activity.
 * @param {{ts?:string, run:string, transport:'page'|'json2', model:string, method:string,
 *          fields?:string[], domainFields?:string[], count?:number, ok:boolean}} entry
 * @param {{env?: NodeJS.ProcessEnv, path?: string, fs?: object, now?: () => string}} [opts]
 * @returns {object} the record written
 */
export function appendAudit(entry, opts = {}) {
  const { env = process.env, path = auditPath(env), fs = DEFAULT_FS, now = nowIso } = opts;
  const record = {
    ts: typeof entry.ts === 'string' ? safeText(entry.ts, 40) : now(),
    run: RUN_ID_RE.test(entry.run ?? '') ? entry.run : null,
    transport: pick(entry.transport, ['page', 'json2']),
    model: NAME_RE.test(entry.model ?? '') ? entry.model : null,
    method: NAME_RE.test(entry.method ?? '') ? entry.method : null,
    fields: names(entry.fields),
    domainFields: names(entry.domainFields),
    count: count(entry.count),
    ok: entry.ok === true,
  };
  appendJsonLine(path, record, fs);
  return record;
}

// ---------------------------------------------------------------- stderr

const SECRET_KEYS = /^(key|apikey|api_key|token|secret|password|passwd|authorization|cookie|nonce|value|values|text|goal|say|prompt|content|body|headers?)$/i;
let sink = (line) => process.stderr.write(line + '\n');

/**
 * Redirect stderr output (tests). Returns the previous sink.
 * @param {(line: string) => void} fn
 */
export function setLogSink(fn) {
  const prev = sink;
  sink = fn;
  return prev;
}

// The package root (lib/..): /usr/lib/maslow-hands when installed, kiosk/hands in the repo.
const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FRAME_RE = /(?:file:\/\/)?(\/[^\s()]+):(\d+):\d+\)?\s*$/;
const CODE_RE = /^[A-Za-z0-9_.-]{1,40}$/;
export const ERROR_FRAMES = 4;

/**
 * Where an Error was thrown, safe for the journal: the top `max` stack frames inside this
 * package as "lib/perceive/capture.mjs:220" (package-relative file:line). The stack's first
 * line (the message) and frames outside the package (node internals, node_modules paths) are
 * never read into the result.
 * @param {unknown} e
 * @param {number} [max]
 * @returns {string[]}
 */
export function errorFrames(e, max = ERROR_FRAMES) {
  let stack = '';
  try {
    stack = typeof e?.stack === 'string' ? e.stack : '';
  } catch {
    return [];
  }
  const out = [];
  for (const line of stack.split('\n')) {
    if (!/^\s+at /.test(line)) continue;
    const m = line.match(FRAME_RE);
    if (!m) continue;
    let file = m[1];
    try {
      file = decodeURIComponent(file);
    } catch { /* keep as is */ }
    if (!file.startsWith(PKG_ROOT) || file.includes('/node_modules/')) continue;
    const rel = file.slice(PKG_ROOT.length);
    if (!/^[A-Za-z0-9_./-]{1,120}$/.test(rel)) continue;
    out.push(`${rel}:${m[2]}`);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * An Error for the journal: name, code and in-package frames (errorFrames). Never the
 * message, cause or any own property, which can carry goals, URLs, page text or keys.
 * @param {unknown} e
 * @returns {{name:string, code?:string, at:string[]}}
 */
export function errorInfo(e) {
  let name = 'Error';
  let code;
  try {
    name = typeof e?.name === 'string' && CODE_RE.test(e.name) ? e.name : 'Error';
    const c = e?.code;
    code = typeof c === 'string' && CODE_RE.test(c) ? c : typeof c === 'number' && Number.isFinite(c) ? String(c) : undefined;
  } catch { /* hostile getter */ }
  return { name, ...(code ? { code } : {}), at: errorFrames(e) };
}

function scrubValue(v, depth = 0) {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return safeText(v, 200);
  if (v instanceof Error) return errorInfo(v);
  if (depth > 3) return '[…]';
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => scrubValue(x, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v).slice(0, 30)) {
      out[k] = SECRET_KEYS.test(k) ? '[redacted]' : /url|href|origin/i.test(k) && typeof x === 'string' ? hostOf(x) : scrubValue(x, depth + 1);
    }
    return out;
  }
  return String(typeof v);
}

function emit(level, args) {
  const parts = args.map((a) => (typeof a === 'string' ? safeText(a, 300) : JSON.stringify(scrubValue(a))));
  sink(safeText(`hands ${level}: ${parts.join(' ')}`, 600));
}

/**
 * Journal line on stderr, only when `HANDS_DEBUG=1`. Strings are safeText'd
 * (URLs become hosts); objects are scrubbed: keys like key/token/value/text/goal/say
 * are replaced with "[redacted]", url/href/origin values reduced to hosts, Errors
 * reduced to name, code and in-package file:line frames (errorInfo; never message or cause,
 * which can carry request data).
 * @param {...unknown} args
 */
export function debug(...args) {
  if (process.env.HANDS_DEBUG === '1') emit('debug', args);
}

/** Like `debug` but always written (lifecycle and errors). @param {...unknown} args */
export function info(...args) {
  emit('info', args);
}
