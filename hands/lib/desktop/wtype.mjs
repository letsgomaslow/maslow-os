// Text into the focused window with wtype (WAVE1-FULL-PRODUCT.md §3.3; Lane C).
//
// `wtype -` reads the text from stdin, so typed text never appears in argv
// (and so never in `ps`, the journal or a crash report). The caller focuses
// the target and checks `activewindow` first; this module only types.

import { spawn as nodeSpawn } from 'node:child_process';
import { MAX_TYPE_CHARS_MULTI } from '../agent/reach-tools.mjs';

export const MAX_WTYPE_CHARS = 500;
const TIMEOUT_MS = 15000;
// No line breaks (a newline would press Enter, outside the key rules) and no
// other control, bidi or zero-width characters.
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
/** The same, with LF allowed (multi-line typing, WAVE3 §1.4). */
const BAD_CHARS_MULTI = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
/** Shift+Return between lines: a line break that chat-style apps do not take as "send". No text in argv. */
export const SHIFT_RETURN_ARGS = Object.freeze(['-M', 'shift', '-k', 'Return', '-m', 'shift']);

const fail = (code, msg) => Object.assign(new Error(msg), { code });

/**
 * Windows (CRLF) and old Mac (CR) line endings as LF, for multi-line typing
 * only (R1-F8: pasted text often carries CRLF; the web route does the same in
 * act.type). Anything that is not a string is returned unchanged.
 * @param {unknown} text
 */
export function normalizeLines(text) {
  return typeof text === 'string' ? text.replace(/\r\n?/g, '\n') : text;
}

/**
 * null when `text` may be typed, else the reason. With `multiline`, LF line
 * breaks are allowed and the cap is MAX_TYPE_CHARS_MULTI.
 * @param {unknown} text
 * @param {{multiline?: boolean}} [o]
 */
export function checkText(text, { multiline = false } = {}) {
  if (typeof text !== 'string' || text.length === 0) return 'empty text';
  if ([...text].length > (multiline ? MAX_TYPE_CHARS_MULTI : MAX_WTYPE_CHARS)) return 'text too long';
  if (multiline) {
    if (BAD_CHARS_MULTI.test(text)) return 'control characters are not allowed';
    if (!text.replace(/\n/g, '')) return 'empty text';
    return null;
  }
  if (BAD_CHARS.test(text)) return 'line breaks and control characters are not allowed';
  return null;
}

/**
 * Type `text` with `wtype -`, the text on stdin. Rejects INVALID_REQUEST for
 * bad text (nothing is spawned) and INTERNAL when wtype fails.
 * @param {string} text
 * @param {{spawn?: typeof nodeSpawn, bin?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number}} [deps]
 * @returns {Promise<void>}
 */
export function wtypeText(text, deps = {}) {
  const bad = checkText(text);
  if (bad) return Promise.reject(fail('INVALID_REQUEST', `type: ${bad}`));
  return runWtype(['-'], text, deps);
}

/**
 * Type several lines (WAVE3 §1.4): each line with `wtype -` (text on stdin
 * only), and Shift+Return between lines as its own wtype call with no text.
 * Empty lines just add a line break. Rejects INVALID_REQUEST for bad text
 * before anything is spawned; stops at the first failing call.
 * @param {string} raw LF-separated (CRLF and CR are taken as LF)
 * @param {{spawn?: typeof nodeSpawn, bin?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number}} [deps]
 * @returns {Promise<void>}
 */
export async function wtypeLines(raw, deps = {}) {
  const text = normalizeLines(raw);
  const bad = checkText(text, { multiline: true });
  if (bad) throw fail('INVALID_REQUEST', `type: ${bad}`);
  const lines = text.split('\n');
  for (let k = 0; k < lines.length; k++) {
    if (k > 0) await runWtype([...SHIFT_RETURN_ARGS], null, deps);
    if (lines[k]) await runWtype(['-'], lines[k], deps);
  }
}

/** One wtype call; `stdinText` null closes stdin empty. */
function runWtype(args, stdinText, deps) {
  const spawn = deps.spawn ?? nodeSpawn;
  const env = deps.env ?? process.env;
  // Only what wtype needs to find the compositor.
  const childEnv = {};
  for (const k of ['PATH', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'LANG', 'LC_ALL']) if (env[k]) childEnv[k] = env[k];
  return new Promise((resolve, reject) => {
    let done = false;
    let child;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    try {
      child = spawn(deps.bin ?? 'wtype', args, { stdio: ['pipe', 'ignore', 'ignore'], env: childEnv, shell: false });
    } catch {
      finish(fail('INTERNAL', 'type: wtype could not start'));
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      finish(fail('INTERNAL', 'type: wtype timed out'));
    }, deps.timeoutMs ?? TIMEOUT_MS);
    child.on('error', () => finish(fail('INTERNAL', 'type: wtype could not start')));
    child.on('close', (code) => finish(code === 0 ? null : fail('INTERNAL', `type: wtype exited ${code}`)));
    child.stdin.on('error', () => {});
    if (stdinText === null) child.stdin.end();
    else child.stdin.end(stdinText, 'utf8');
  });
}
