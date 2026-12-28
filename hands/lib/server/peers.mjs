// Who is at the other end of an engine socket connection (DESIGN.md §3.1, §8.3; R2#12).
//
// The engine gets the peer pid from the socket (socket.peerOf: the socket inode
// and `ss -xpH`; Node has no SO_PEERCRED) and then judges the process from
// /proc/<pid>/exe and /proc/<pid>/cmdline:
//
//   hub    Hub's helper: python3 running bin/maslow-handsctl (the kiosk wrapper
//          the Hands page runs) or /usr/bin/maslow-hubctl.     reload, audience, sign_in_env
//   voice  the patched Voice daemon: Voice's venv python running
//          /usr/lib/maslow-voice/bootstrap.py daemon.          resume, answers by:"voice"
//   cli    the Hands CLI: node running bin/hands.mjs.          answers by:"cli" (dev dry run)
//
// Each check is strict: the interpreter is the process image (/proc exe is the
// realpath of argv[0], so an `exec -a` disguise fails), only known interpreter
// flags may come before the script (no -c, -m, --eval, --import), and the
// script's realpath must be the expected file. It is tolerant of where the
// interpreter lives: Voice's venv python is a symlink to /usr/bin/python3.N, and
// the CLI's node is wherever mise installed Node 26.
//
// Code can also be injected through the environment without touching argv
// (review R3#1): PYTHONPATH + sitecustomize, a usercustomize in ~/.local, or
// NODE_OPTIONS=--import. So a python peer must run isolated (`-I`, or both
// `-E` and `-s`), `-X` takes only known harmless values, a node peer must not
// have NODE_OPTIONS in /proc/<pid>/environ, and no peer may carry LD_PRELOAD,
// LD_AUDIT or LD_LIBRARY_PATH. An unreadable environ fails the check.
//
// Same-uid processes can still run the real program with their own input, or
// edit the program files they own; that is the accepted residual risk of §8.10
// (one uid, development only).

import { readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { join, basename } from 'node:path';
import { handsRoot } from '../paths.mjs';

/** Where the installed Voice lives (voice-patch/ patches it in place). */
export const VOICE_ROOT = '/usr/lib/maslow-voice';
export const VOICE_SCRIPT = `${VOICE_ROOT}/bootstrap.py`;
/** Programs that count as Hub. Matched by realpath. */
export const HUB_PROGRAMS = Object.freeze([join(handsRoot(), 'bin', 'maslow-handsctl'), '/usr/bin/maslow-hubctl']);
/** The CLI script (bin/hands is a sh wrapper that execs node on it). */
export const CLI_SCRIPT = join(handsRoot(), 'bin', 'hands.mjs');

const PYTHON_EXE = /^python3(\.\d+)?$/;
const NODE_EXE = /^node$/;
/** Python flags that change nothing about which code runs. `-X opt` takes a value. */
const PY_FLAGS = new Set(['-I', '-S', '-B', '-E', '-s', '-u', '-O', '-OO', '-P']);
/** `-X` values allowed (Voice passes pycache_prefix=/dev/null). */
const PY_X_VALUE = /^(pycache_prefix=[^\0]*|utf8(=[01])?)$/;
/** Environment names that load code into any process. */
const BAD_ENV = new Set(['LD_PRELOAD', 'LD_AUDIT', 'LD_LIBRARY_PATH']);
/** ...and into node. */
const BAD_NODE_ENV = new Set(['NODE_OPTIONS']);
/** Node flags allowed before the script (bin/hands sets the heap cap). */
const NODE_FLAG = /^--max-old-space-size=\d{1,6}$/;
/** Interpreters given by bare name must come from here. */
const SYSTEM_BIN = '/usr/bin/';

const defaults = {
  readFile: (p) => readFileSync(p, 'latin1'),
  readlink: (p) => readlinkSync(p),
  realpath: (p) => realpathSync(p),
};

/**
 * `/proc/<pid>/exe`, argv and the environment variable names, or null when the
 * process is gone or unreadable.
 * @param {number} pid
 * @returns {{exe:string, argv:string[], env:Set<string>}|null}
 */
export function procInfo(pid, deps = {}) {
  const { readFile, readlink } = { ...defaults, ...deps };
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    // an interpreter upgraded under a running process reads "… (deleted)"
    const exe = String(readlink(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, '');
    const argv = String(readFile(`/proc/${pid}/cmdline`)).split('\0');
    if (argv.at(-1) === '') argv.pop();
    if (!exe.startsWith('/') || !argv.length) return null;
    const env = new Set(String(readFile(`/proc/${pid}/environ`)).split('\0').filter(Boolean).map((kv) => kv.split('=', 1)[0]));
    return { exe, argv: argv.slice(0, 16), env };
  } catch {
    return null;
  }
}

const real = (p, realpath) => {
  try {
    return realpath(p);
  } catch {
    return null;
  }
};

/** The process image is the interpreter argv[0] names (no `exec -a` disguise). */
function isInterpreter(info, exeRe, realpath) {
  if (!exeRe.test(basename(info.exe))) return false;
  const a0 = info.argv[0];
  if (!a0) return false;
  if (a0.startsWith('/')) return real(a0, realpath) === info.exe;
  // bare name (e.g. "python3" from a PATH lookup): the image must be a system interpreter
  return !a0.includes('/') && info.exe.startsWith(SYSTEM_BIN);
}

/**
 * The script an interpreter runs and the words after it, or null when anything
 * but an allowed flag comes first.
 * @returns {{script:string, rest:string[]}|null}
 */
function scriptOf(argv, isFlag, value = null) {
  const flags = [];
  for (let j = 1; j < argv.length; j += 1) {
    const a = argv[j];
    if (value && a === value.flag) {
      if (!value.ok(argv[j + 1] ?? '')) return null;
      j += 1;
      continue;
    }
    if (a.startsWith('-')) {
      if (!isFlag(a)) return null;
      flags.push(a);
      continue;
    }
    return { script: a, rest: argv.slice(j + 1), flags };
  }
  return null;
}

/** A python script run isolated: `-I`, or `-E` and `-s` (no PYTHON* env, no user site). */
function pyScript(argv) {
  const s = scriptOf(argv, (a) => PY_FLAGS.has(a), { flag: '-X', ok: (v) => PY_X_VALUE.test(v) });
  if (!s) return null;
  const isolated = s.flags.includes('-I') || (s.flags.includes('-E') && s.flags.includes('-s'));
  return isolated ? s : null;
}
const nodeScript = (argv) => scriptOf(argv, (a) => NODE_FLAG.test(a));

/** No environment variable that loads code (LD_PRELOAD …; NODE_OPTIONS for node). */
function cleanEnv(info, extra = null) {
  for (const k of info.env) if (BAD_ENV.has(k) || extra?.has(k)) return false;
  return true;
}

/**
 * Hub's helper (maslow-handsctl or maslow-hubctl under the system python3, run
 * with `-I`: maslow-handsctl's shebang has it; upstream maslow-hubctl needs it
 * too before it can talk to Hands, see UPSTREAM.md).
 * @param {{pid:number}|null} peer
 * @param {{readFile?:Function, readlink?:Function, realpath?:Function, programs?:readonly string[]}} [deps]
 */
export function isHubPeer(peer, deps = {}) {
  const d = { ...defaults, ...deps };
  const info = peer ? procInfo(peer.pid, d) : null;
  if (!info || !isInterpreter(info, PYTHON_EXE, d.realpath) || !cleanEnv(info)) return false;
  const s = pyScript(info.argv);
  if (!s || !s.script.startsWith('/')) return false;
  const want = new Set((deps.programs ?? HUB_PROGRAMS).map((p) => real(p, d.realpath) ?? p));
  return want.has(real(s.script, d.realpath));
}

/**
 * The patched Voice daemon: Voice's own venv python running `bootstrap.py daemon`.
 * @param {{pid:number}|null} peer
 * @param {{readFile?:Function, readlink?:Function, realpath?:Function, root?:string}} [deps]
 */
export function isVoicePeer(peer, deps = {}) {
  const d = { ...defaults, ...deps };
  const root = deps.root ?? VOICE_ROOT;
  const info = peer ? procInfo(peer.pid, d) : null;
  if (!info || !isInterpreter(info, PYTHON_EXE, d.realpath) || !cleanEnv(info)) return false;
  if (!info.argv[0].startsWith(`${root}/venv/bin/`)) return false;
  const s = pyScript(info.argv);
  if (!s || real(s.script, d.realpath) !== real(`${root}/bootstrap.py`, d.realpath)) return false;
  return s.rest[0] === 'daemon';
}

/**
 * The Hands CLI: node (any install path, e.g. mise) running bin/hands.mjs.
 * @param {{pid:number}|null} peer
 * @param {{readFile?:Function, readlink?:Function, realpath?:Function, script?:string}} [deps]
 */
export function isCliPeer(peer, deps = {}) {
  const d = { ...defaults, ...deps };
  const info = peer ? procInfo(peer.pid, d) : null;
  if (!info || !isInterpreter(info, NODE_EXE, d.realpath) || !cleanEnv(info, BAD_NODE_ENV)) return false;
  const s = nodeScript(info.argv);
  if (!s || !s.script.startsWith('/')) return false;
  return real(s.script, d.realpath) === real(deps.script ?? CLI_SCRIPT, d.realpath);
}

/** Role checks by name, for `peerIs(peer, role)`. */
export const PEER_CHECKS = Object.freeze({ hub: isHubPeer, voice: isVoicePeer, cli: isCliPeer });

/**
 * Default `peerIs`: whether `peer` is the program for `role`.
 * @param {{pid:number}|null} peer @param {'hub'|'voice'|'cli'} role
 */
export function peerIs(peer, role, deps = {}) {
  const check = PEER_CHECKS[role];
  return check ? check(peer, deps) === true : false;
}
