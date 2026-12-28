// ydotool: the fallback pointer backend (WAVE1-FULL-PRODUCT.md §3.3; Lane C).
//
// Used only on the desktop profile, only when the virtual pointer fails
// calibration, and only when the owner installed ydotool and runs ydotoold
// themselves. Hands never installs it and never starts the daemon. Pointer
// only: keys still go through Hyprland to a window address and text through
// wtype, so typed text never reaches ydotool's argv.

import { execFile as nodeExecFile } from 'node:child_process';
import { stat as fsStat } from 'node:fs/promises';
import { join } from 'node:path';

const TIMEOUT_MS = 3000;
/** ydotool click codes: button | 0x40 down | 0x80 up. */
export const YDO_BUTTON = Object.freeze({ left: 0x00, right: 0x01, middle: 0x02 });
const fail = (code, msg) => Object.assign(new Error(msg), { code });

function run(execFile, bin, args, env) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env, timeout: TIMEOUT_MS, shell: false }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout ?? ''));
    });
  });
}

/** Socket candidates, in ydotool's own order. */
export function ydotoolSockets(env = process.env) {
  const out = [];
  if (env.YDOTOOL_SOCKET) out.push(env.YDOTOOL_SOCKET);
  if (env.XDG_RUNTIME_DIR) out.push(join(env.XDG_RUNTIME_DIR, '.ydotool_socket'));
  out.push('/tmp/.ydotool_socket');
  return [...new Set(out)];
}

/**
 * Is ydotool usable? Needs the `ydotool` binary and a ydotoold socket.
 * Nothing is installed or started.
 * @param {{execFile?: typeof nodeExecFile, env?: NodeJS.ProcessEnv, stat?: typeof fsStat, bin?: string}} [deps]
 * @returns {Promise<{ok:boolean, socket?:string, reason?:string}>}
 */
export async function detectYdotool(deps = {}) {
  const execFile = deps.execFile ?? nodeExecFile;
  const env = deps.env ?? process.env;
  const stat = deps.stat ?? fsStat;
  const bin = deps.bin ?? 'ydotool';
  try {
    await run(execFile, bin, ['help'], { PATH: env.PATH ?? '/usr/bin:/bin' });
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: false, reason: 'ydotool not installed' };
    // `ydotool help` may exit non-zero on some builds; the binary is there.
  }
  for (const s of ydotoolSockets(env)) {
    try {
      const st = await stat(s);
      if (st.isSocket()) return { ok: true, socket: s };
    } catch {
      // try the next one
    }
  }
  return { ok: false, reason: 'ydotoold is not running (no socket)' };
}

/**
 * A pointer driver on ydotool. Points are layout px relative to the layout
 * box's top-left (the caller subtracts box.x/box.y). `--absolute` units and
 * the wheel sign are (verify) items: calibration measures the first.
 * @param {{socket:string, execFile?: typeof nodeExecFile, env?: NodeJS.ProcessEnv, bin?: string}} o
 */
export function createYdotoolPointer({ socket, execFile = nodeExecFile, env = process.env, bin = 'ydotool' }) {
  if (!socket) throw fail('INTERNAL', 'ydotool: no socket');
  const childEnv = { PATH: env.PATH ?? '/usr/bin:/bin', YDOTOOL_SOCKET: socket };
  const go = (args) => run(execFile, bin, args, childEnv).catch(() => {
    throw fail('INTERNAL', 'ydotool failed');
  });
  const int = (v) => {
    if (!Number.isFinite(v) || Math.abs(v) > 1 << 20) throw fail('INVALID_REQUEST', 'ydotool: bad number');
    return String(Math.round(v));
  };
  return {
    moveAbs: (x, y) => go(['mousemove', '--absolute', '-x', int(x), '-y', int(y)]),
    button: (name, pressed) => {
      if (!Object.hasOwn(YDO_BUTTON, name)) throw fail('INVALID_REQUEST', 'ydotool: button not allowed');
      const code = YDO_BUTTON[name] | (pressed ? 0x40 : 0x80);
      return go(['click', `0x${code.toString(16).padStart(2, '0')}`]);
    },
    wheel: (dx, dy) => go(['mousemove', '--wheel', '-x', int(dx), '-y', int(-dy)]),
    close() {},
  };
}
