// Background commands and direct app launch for the desktop profile (owner decision 2026-12-26:
// "terminal work runs in the background, never in a visible terminal window").
//
// run_command: the command text is written to a 0600 file in a per-command scratch folder and run
// as `bash -l <file>` in a transient systemd user scope (as subscription.mjs scopedCommand runs a
// brain CLI), with --expand-environment=no, so systemd never rewrites a `$` in it. It runs inside a
// bubblewrap sandbox (sandboxArgs), which is the boundary (owner: commands are otherwise free):
// - the whole filesystem read-only, $HOME included. Writable are only the work folders
//   (WORK_DIRS: ~/Documents, ~/Downloads, ~/Desktop, ~/Pictures, ~/Music, ~/Videos, ~/HandsEval,
//   each only when it is a real folder in $HOME, not a symlink), a private tmpfs /tmp and the
//   command's scratch folder ($HANDS_SCRATCH, removed afterwards). So nothing a command writes can
//   run later outside the sandbox: no shell start file, user unit, D-Bus service, git hook, repo
//   .claude, desktop file, mimeapps, app plugin (mpv, nautilus, obsidian) or Hands/Hub state can be
//   created or changed, and a hidden folder cannot be reached by renaming a parent (red-team round 2);
// - /run is an empty tmpfs apart from the resolver file /etc/resolv.conf points at, so the Docker,
//   containerd, podman, libvirt and sshd sockets, the system bus and $XDG_RUNTIME_DIR (Wayland, X,
//   Hyprland, the session bus, hands.sock, the keyring) are gone; container sockets kept elsewhere
//   (SYSTEM_SOCKETS) are hidden too;
// - every secret place (SECRET_DIRS, SECRET_FILES, release-key files, the Hands state dir that holds
//   settings, preferences and the owner's brain config) is an empty tmpfs or /dev/null;
// - a private /proc, /dev, pid and IPC namespace; bwrap sets no_new_privs, so sudo, su and pkexec
//   cannot raise privileges whatever the command text says.
// The network is NOT separated (owner: commands may fetch): the internet and services on localhost
// (CUPS, the resolver, a browser's DevTools port while one is open) stay reachable.
// The environment is an allowlist (commandEnv) and bwrap unsets the session bus, display and agent
// variables again inside. stdin is /dev/null, so nothing it starts can open a window or wait for a
// keystroke. It needs no Allow card (owner decision 2026-12-26: background commands are free; the
// hard limits are no root and no secrets, which the sandbox enforces). The text check
// (commandRefusal) stays as a fast, friendly early refusal only: it is not what keeps secrets out.
// On a timeout or a stop the whole scope is killed (systemctl --user kill), and the pid namespace
// ends when bash exits, so nothing a command left in the background outlives it.
//
// launch_app: an app from config/desktop-apps.json (`launch` on an entry), started detached in its
// own scope so it outlives the engine, the way the eval's launch_app does (eval/core/input.mjs).
// Terminals are never in the registry: a class the floor denies is dropped when it is loaded. A file
// argument must resolve (after every symlink) inside a work folder or a media place (MEDIA_ROOTS),
// never in a secret, hidden or start-up place (launchArgRefusal).
//
// Neither is offered on the kiosk profile (agent/tools.mjs toolsFor, risk/policy.mjs assess,
// server/runs.mjs all check the profile).

import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configPath, stateDir as defaultStateDir, handsRoot } from '../paths.mjs';
import { safeText } from '../log.mjs';
import { isDeniedClass } from '../access/modes.mjs';

/** Default and longest run time of one command, seconds. */
export const COMMAND_TIMEOUT_S = 60;
export const COMMAND_MAX_TIMEOUT_S = 300;
/** Output handed back to the brain: the last this many bytes of stdout and stderr together. */
export const COMMAND_OUTPUT_MAX = 8192;
/** Longest command text accepted. */
export const MAX_COMMAND_CHARS = 4000;
/** The scope a command runs in (the brain CLI's limits, subscription.mjs BRAIN_SCOPE). */
export const COMMAND_SCOPE = Object.freeze({ memoryHigh: '768M', memoryMax: '1G', cpuWeight: 50 });
/** Variables removed inside the scope: nothing it runs can reach the screen. */
export const NO_DISPLAY_VARS = Object.freeze(['WAYLAND_DISPLAY', 'DISPLAY', 'HYPRLAND_INSTANCE_SIGNATURE']);
/** Unset again inside the sandbox (bwrap --unsetenv): the screen, the session bus, the ssh agent. */
export const SANDBOX_UNSET_VARS = Object.freeze([...NO_DISPLAY_VARS, 'DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK']);
/** Variables never passed to a command or an app (API keys the engine may hold). */
const SECRET_VAR_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;
/** Never passed to an app either: they reach an agent or ask for a password. */
const AGENT_VARS = new Set(['SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GPG_AGENT_INFO', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SUDO_ASKPASS']);
/**
 * The only variables a command gets (commandEnv), plus LC_*. XDG_RUNTIME_DIR and
 * DBUS_SESSION_BUS_ADDRESS are for systemd-run itself (it asks the user manager for the scope);
 * inside the sandbox the runtime dir is an empty tmpfs and bwrap unsets the bus address.
 */
export const COMMAND_ENV_ALLOW = Object.freeze(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS', 'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS', 'EDITOR', 'VISUAL', 'PAGER', 'NO_COLOR']);
export const BWRAP = '/usr/bin/bwrap';

/**
 * Secret folders under $HOME, hidden by an empty tmpfs inside the sandbox (owner: never secret
 * files). Browser profiles hold signed-in sessions, so they count. Paths relative to $HOME.
 */
export const SECRET_DIRS = Object.freeze(['.ssh', '.gnupg', '.password-store', '.local/share/keyrings', '.claude', '.codex',
  '.config/gh', '.config/maslow-release-signing', '.config/maslow-release', '.docker', '.aws', '.kube', '.config/Claude',
  '.local/share/opencode', '.config/Bitwarden', '.mozilla', '.config/google-chrome', '.config/google-chrome-beta',
  '.config/google-chrome-unstable', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge',
  '.config/microsoft-edge-dev', '.config/vivaldi', '.config/opera', '.local/state/kiosk', '.local/state/maslow-hub',
  '.local/state/maslow-hands-eval', '.local/state/maslow-voice', '.azure', '.config/gcloud', '.config/rclone', '.pki',
  '.local/share/pki', '.hermes', '.gemini', '.config/opencode', '.pi', '.claude-server-commander',
  // connections v1 (critique H7): the state of Maslow Connect and Composio, and the agent configs
  // Connect may write a relay address or key into (the VS Code MCP list, LM Studio, Grok)
  '.config/maslow-connect', '.local/share/maslow-connect', '.local/state/maslow-connect', '.cache/maslow-connect',
  '.composio', '.config/composio', '.config/Code/User', '.lmstudio', '.grok']);
/**
 * Secret files under $HOME, replaced by /dev/null inside the sandbox (which cannot even be opened
 * there: a device node on a mount made in a user namespace never opens). Shell and REPL histories
 * hold pasted tokens (2026-12-26 review N4).
 */
export const SECRET_FILES = Object.freeze(['.git-credentials', '.netrc', '.pgpass', '.claude.json', '.bash_history', '.zsh_history',
  '.python_history', '.node_repl_history']);
/** Secret places outside $HOME (/run/dbus is also under the /run tmpfs). */
export const SYSTEM_SECRET_DIRS = Object.freeze(['/root', '/run/dbus']);
export const SYSTEM_SECRET_FILES = Object.freeze(['/crypto_keyfile.bin']);
/**
 * Root-equivalent daemon sockets kept outside /run (whose sockets the /run tmpfs already hides: docker.sock,
 * containerd, podman, libvirt, ssh-unix-local; /var/run is a link to /run). Hidden when present.
 */
export const SYSTEM_SOCKETS = Object.freeze(['/var/lib/docker', '/var/lib/containerd', '/var/lib/lxd', '/var/snap/lxd',
  '/var/lib/incus', '/var/lib/libvirt', '/var/lib/containers']);
/**
 * The only places under $HOME a command can write (each only when it is a real folder there, not a
 * symlink). Everything else in $HOME is read-only.
 */
export const WORK_DIRS = Object.freeze(['Documents', 'Downloads', 'Desktop', 'Pictures', 'Music', 'Videos', 'HandsEval']);
/** Outside $HOME, launch_app may also open files under these (removable media; /run/media/$USER). */
export const MEDIA_ROOTS = Object.freeze(['/run/media', '/media', '/mnt']);
/**
 * What runs later outside the sandbox (a hypr file applies on save, a user unit or an autostart entry
 * starts at login, a shell start file runs in the next terminal, the launcher's entries, the Omarchy
 * and kiosk scripts). $HOME is read-only in the sandbox, so none can be written; launch_app never
 * opens one either.
 */
export const AUTORUN_PATHS = Object.freeze(['.config/hypr', '.config/systemd', '.config/autostart', '.config/environment.d',
  '.config/uwsm', '.config/omarchy', '.config/kiosk', '.config/maslow-hub', '.config/maslow-os', '.config/quickshell',
  '.local/share/omarchy', '.local/share/applications', '.local/bin', '.bashrc', '.bash_profile', '.bash_login', '.profile',
  '.zshrc', '.zprofile', '.zshenv', '.config/fish', '.inputrc', '.xprofile', '.local/share/systemd', '.local/share/dbus-1',
  '.config/git', '.gitconfig', '.config/mimeapps.list', '.local/share/maslow-hands', '.config/mpv', '.config/obsidian',
  '.config/libreoffice', '.local/share/nautilus-python', '.local/share/nautilus']);
/** Under these folders a file named like a release key is hidden too (found by name, never opened). */
const RELEASE_KEY_ROOTS = Object.freeze(['.config', '.local/share', '.local/state', ...WORK_DIRS]);
const RELEASE_KEY_RE = /release[-_]?key|signing[-_]?key/i;

/** Privilege tools refused anywhere in a command, as a word (also /usr/bin/sudo, `exec sudo`). */
export const PRIVILEGE_WORDS = Object.freeze(['sudo', 'su', 'pkexec', 'doas', 'run0']);
const PRIVILEGE_RE = new RegExp(`(^|[\\s;&|()\`$<>{}!'"\\\\/=])(${PRIVILEGE_WORDS.join('|')})(?=$|[\\s;&|()\`<>{}'"])`, 'i');

/**
 * Secret paths (owner decision 2026-12-26): never in a command, its cwd or an app's arguments.
 * Matched on the text, case-insensitively.
 */
export const SECRET_PATTERNS = Object.freeze([
  { re: /\.ssh(\b|\/|$)/i, what: '~/.ssh' },
  { re: /\.gnupg|\.password-store|\.git-credentials|\.netrc\b/i, what: 'keys and credentials' },
  { re: /\.config\/+gh(\/|\b|$)/i, what: '~/.config/gh' },
  { re: /release-key/i, what: 'release keys' },
  { re: /maslow-release-signing/i, what: '~/.config/maslow-release-signing' },
  { re: /keyring/i, what: 'keyrings' },
  { re: /secret-tool/i, what: 'keyrings' },
  { re: /\.codex\/+auth|auth\.json/i, what: '~/.codex/auth.json' },
  { re: /\.credentials/i, what: '~/.claude/.credentials' },
  { re: /crypto_keyfile/i, what: '/crypto_keyfile.bin' },
  { re: /kiosk-boot-backup/i, what: '/root/kiosk-boot-backup' },
]);

/**
 * Why a command (or a cwd / app argument) is refused, or null.
 * @param {string} text
 * @returns {{reason:'privilege'|'secret_path', what:string}|null}
 */
export function commandRefusal(text) {
  const t = String(text ?? '');
  const p = PRIVILEGE_RE.exec(t);
  if (p) return { reason: 'privilege', what: p[2].toLowerCase() };
  for (const s of SECRET_PATTERNS) if (s.re.test(t)) return { reason: 'secret_path', what: s.what };
  return null;
}

/** The line the brain gets for a refusal (fixed text). */
export function refusalText(r) {
  if (r?.reason === 'privilege') return `refused: ${safeText(r.what, 10)} is never run (no sudo, su, pkexec or doas)`;
  if (r?.reason === 'secret_path') return `refused: ${safeText(r.what, 40)} is a secret path Hands never touches`;
  return 'refused';
}

const expandHome = (p, home) => (p === '~' ? home : p.startsWith('~/') ? `${home}${p.slice(1)}` : p);

/**
 * The environment for an app (launch_app): the engine's, without secret-looking variables or the
 * ssh / gpg agent. An app needs the display and the session bus, so those stay.
 * @param {NodeJS.ProcessEnv} base
 */
export function cleanEnv(base = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(base ?? {})) if (typeof v === 'string' && !SECRET_VAR_RE.test(k) && !AGENT_VARS.has(k)) out[k] = v;
  return out;
}

/**
 * The environment systemd-run gets for a command: only COMMAND_ENV_ALLOW and LC_*, never a
 * secret-looking name. Inside the sandbox bwrap unsets the bus address again (SANDBOX_UNSET_VARS).
 * @param {NodeJS.ProcessEnv} base
 */
export function commandEnv(base = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(base ?? {})) {
    if (typeof v !== 'string' || SECRET_VAR_RE.test(k) && k !== 'DBUS_SESSION_BUS_ADDRESS') continue;
    if (COMMAND_ENV_ALLOW.includes(k) || /^LC_[A-Z_]+$/.test(k)) out[k] = v;
  }
  return out;
}

/** A path's kind, without following a final symlink: 'dir' | 'file' | 'link' | null. */
function kindOf(fs, p) {
  try {
    const st = fs.lstatSync(p);
    return st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file';
  } catch {
    return null;
  }
}
function realOf(fs, p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** Files named like a release key in a few config folders, two levels down (names only; never opened). */
function releaseKeyFiles(fs, home) {
  const out = [];
  const walk = (dir, depth) => {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents.slice(0, 500)) {
      const p = `${dir}/${e.name}`;
      if (RELEASE_KEY_RE.test(e.name) && (e.isFile() || e.isSymbolicLink())) out.push(p);
      else if (e.isDirectory() && depth > 0) walk(p, depth - 1);
    }
  };
  for (const r of RELEASE_KEY_ROOTS) walk(`${home}/${r}`, 2);
  return out;
}

const within = (p, root) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`);

/**
 * The work folders that exist as real folders directly in $HOME (never a symlink, never a folder
 * whose real path is somewhere else), as real paths.
 * @param {string} home
 * @param {typeof nodeFs} [fs]
 */
export function workDirs(home, fs = nodeFs) {
  const homeReal = realOf(fs, home) ?? home;
  const out = [];
  for (const w of WORK_DIRS) {
    const p = `${homeReal}/${w}`;
    if (kindOf(fs, p) === 'dir' && realOf(fs, p) === p) out.push(p);
  }
  return out;
}

/**
 * Every secret place for this home (as written and, for a symlink, its target): the folders and
 * files the sandbox hides, release-key files, the Hands state dir, the runtime dir. Only places that
 * exist are listed. `{dirs, files}`.
 */
function secretPlaces({ home, env = process.env, state, fs }) {
  const dirs = [];
  const files = [];
  const seen = new Set();
  const add = (p) => {
    for (const q of [p, kindOf(fs, p) === 'link' ? realOf(fs, p) : null]) {
      if (!q || seen.has(q)) continue;
      const k = kindOf(fs, q);
      if (k === 'dir') dirs.push(q);
      else if (k === 'file') files.push(q);
      else continue;
      seen.add(q);
    }
  };
  const runtime = env?.XDG_RUNTIME_DIR;
  if (runtime && runtime.startsWith('/')) add(runtime);
  for (const d of [...SYSTEM_SECRET_DIRS, ...SYSTEM_SECRET_FILES, ...SYSTEM_SOCKETS]) add(d);
  for (const d of [...SECRET_DIRS, ...SECRET_FILES]) add(`${home}/${d}`);
  if (state) add(state);
  const under = (f) => dirs.some((h) => f.startsWith(`${h}/`) || (realOf(fs, f) ?? f).startsWith(`${h}/`));
  for (const f of releaseKeyFiles(fs, home)) if (!under(f)) add(f);
  return { dirs, files };
}

/**
 * bwrap's options for a command (before `--`): read-only root and $HOME, writable work folders and
 * scratch folder, private /tmp, /run (only the resolver file), /dev, /proc and pid namespace, the
 * runtime dir and the secret places hidden. Only places that exist are named; a secret place that is
 * a symlink is hidden at its target too.
 * @param {{home:string, env?:NodeJS.ProcessEnv, cwd?:string, stateDir?:string, codeRoot?:string|null, fs?:typeof nodeFs,
 *   scratch?:string|null, script?:string|null}} o
 * @returns {string[]}
 */
export function sandboxArgs({ home, env = process.env, cwd = home, stateDir: state = defaultStateDir(env), codeRoot = handsRoot(), fs = nodeFs,
  scratch = null, script = null }) {
  const a = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run'];
  // DNS: the file /etc/resolv.conf points at (systemd-resolved's stub under /run), read-only; nss falls
  // back from the hidden resolved socket to plain DNS
  const resolv = realOf(fs, '/etc/resolv.conf');
  if (resolv && within(resolv, '/run') && kindOf(fs, resolv) === 'file') a.push('--ro-bind', resolv, resolv);
  // $HOME read-only again in case it lies under /tmp or /run (tests), then the work folders writable
  const homeReal = realOf(fs, home) ?? home;
  a.push('--ro-bind', homeReal, homeReal);
  const work = workDirs(home, fs);
  for (const w of work) a.push('--bind', w, w);
  if (scratch) a.push('--bind', scratch, scratch);
  if (script) a.push('--ro-bind', script, script);
  const { dirs, files } = secretPlaces({ home, env, state, fs });
  // under the /run tmpfs a secret is gone already; the runtime dir comes back as an empty folder
  const runtime = env?.XDG_RUNTIME_DIR;
  for (const d of dirs) if (!within(d, '/run') || d === runtime) a.push('--tmpfs', d);
  for (const f of files) if (!within(f, '/run')) a.push('--ro-bind', '/dev/null', f);
  // the engine code stays read-only even if it lives in a work folder
  if (codeRoot) {
    const r = realOf(fs, codeRoot);
    if (r && work.some((w) => within(r, w)) && !dirs.some((d) => within(r, d))) a.push('--ro-bind', r, r);
  }
  const unset = new Set([...SANDBOX_UNSET_VARS, ...Object.keys(env ?? {}).filter((k) => SECRET_VAR_RE.test(k))]);
  for (const v of unset) a.push('--unsetenv', v);
  a.push('--setenv', 'TMPDIR', '/tmp', '--setenv', 'XDG_CACHE_HOME', '/tmp/.cache');
  if (scratch) a.push('--setenv', 'HANDS_SCRATCH', scratch);
  a.push('--unshare-pid', '--unshare-ipc', '--new-session', '--die-with-parent', '--chdir', cwd);
  return a;
}

/**
 * Why a path is in a secret or hidden place for this home (as given or after every symlink), or null.
 * @returns {string|null} what, for refusalText
 */
export function hiddenPlace(p, { home, env = process.env, stateDir: state = defaultStateDir(env), fs = nodeFs }) {
  const real = realOf(fs, p);
  const { dirs, files } = secretPlaces({ home, env, state, fs });
  for (const q of [p, real].filter(Boolean)) {
    const name = q.split('/').pop() ?? '';
    if (RELEASE_KEY_RE.test(name) || name.toLowerCase().startsWith('.credentials')) return 'release keys';
    if (files.includes(q) || dirs.some((d) => within(q, d))) return 'this path';
    if (within(q, '/run') && !(real && MEDIA_ROOTS.some((m) => within(real, m)))) return 'this path';
  }
  return null;
}

/**
 * The argv that runs the command file `script` headless in its own transient user scope, in the bwrap
 * sandbox (`bash -l <script>`: a login shell, as `bash -lc` was). systemd-run gets
 * --expand-environment=no, so nothing in the argv is rewritten; the command text itself never passes
 * through systemd at all. RuntimeMaxSec is a backstop: the scope (and anything in it) is killed 2 s
 * after the timeout.
 * @param {string} script path of the 0600 command file
 * @param {{unit:string, timeoutS:number, sandbox:string[], systemdRun?:string, bwrap?:string, bash?:string}} o
 * @returns {{file:string, args:string[]}}
 */
export function commandArgv(script, { unit, timeoutS, sandbox, systemdRun = '/usr/bin/systemd-run', bwrap = BWRAP, bash = '/usr/bin/bash' }) {
  if (!Array.isArray(sandbox) || !sandbox.includes('--ro-bind')) throw new Error('commandArgv: no sandbox');
  if (typeof script !== 'string' || !script.startsWith('/')) throw new Error('commandArgv: no command file');
  return {
    file: systemdRun,
    args: [
      '--user', '--scope', '--quiet', '--collect', '--expand-environment=no', `--unit=${unit}`,
      '-p', `MemoryHigh=${COMMAND_SCOPE.memoryHigh}`, '-p', `MemoryMax=${COMMAND_SCOPE.memoryMax}`, '-p', `CPUWeight=${COMMAND_SCOPE.cpuWeight}`,
      '-p', `RuntimeMaxSec=${Math.ceil(timeoutS) + 2}`,
      '--', bwrap, ...sandbox, '--', bash, '-l', '--', script,
    ],
  };
}

/**
 * Check a run_command call's fields (agent/tools.mjs toAction).
 * @param {{command?:unknown, cwd?:unknown, timeout_s?:unknown}} a
 * @returns {{command:string, cwd?:string, timeoutS:number}|{error:string}}
 */
export function parseRunCommand(a = {}) {
  if (typeof a.command !== 'string' || !a.command.trim()) return { error: 'command must be a non-empty string' };
  if (a.command.length > MAX_COMMAND_CHARS) return { error: `command is longer than ${MAX_COMMAND_CHARS} characters` };
  if (a.command.includes('\u0000')) return { error: 'command has a NUL character' };
  const out = { command: a.command, timeoutS: COMMAND_TIMEOUT_S };
  if (a.cwd !== undefined && a.cwd !== null && a.cwd !== '') {
    if (typeof a.cwd !== 'string' || a.cwd.length > 500 || a.cwd.includes('\u0000')) return { error: 'cwd must be a folder path' };
    if (!a.cwd.startsWith('/') && a.cwd !== '~' && !a.cwd.startsWith('~/')) return { error: 'cwd must be absolute or start with ~/' };
    out.cwd = a.cwd;
  }
  if (a.timeout_s !== undefined && a.timeout_s !== null) {
    const n = typeof a.timeout_s === 'string' ? Number(a.timeout_s) : a.timeout_s;
    if (!Number.isFinite(n) || n <= 0) return { error: `timeout_s must be 1 to ${COMMAND_MAX_TIMEOUT_S}` };
    out.timeoutS = Math.min(COMMAND_MAX_TIMEOUT_S, Math.max(1, Math.round(n)));
  }
  return out;
}

/** Output as text for the brain: no escape sequences or control characters but newline and tab. */
function cleanOutput(s) {
  return s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b\][^\u0007]*(\u0007|\u001b\\)/g, '')
    .replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

/** Keeps the last `max` bytes of a stream and counts what it dropped. */
function tailBuffer(max) {
  let chunks = [];
  let held = 0;
  let total = 0;
  return {
    push(b) {
      const buf = Buffer.isBuffer(b) ? b : Buffer.from(String(b));
      chunks.push(buf);
      held += buf.length;
      total += buf.length;
      if (held > max * 2) {
        const all = Buffer.concat(chunks);
        chunks = [all.subarray(all.length - max)];
        held = max;
      }
    },
    text() {
      const all = Buffer.concat(chunks);
      const tail = all.length > max ? all.subarray(all.length - max) : all;
      // a cut may land inside a UTF-8 character: drop the broken lead
      return { text: cleanOutput(tail.toString('utf8').replace(/^�+/, '')), dropped: total - tail.length };
    },
  };
}

/**
 * Run one command headless. Never throws for the command's own failure: a refusal, a missing cwd,
 * a timeout or a spawn error comes back as `{ok:false, error}`.
 * @param {{command:string, cwd?:string, timeoutS?:number}} req
 * @param {{spawn?:typeof nodeSpawn, env?:NodeJS.ProcessEnv, fs?:typeof nodeFs, signal?:AbortSignal|null,
 *   clock?:{now():number}, kill?:(pid:number, sig:string) => void, systemdRun?:string, bwrap?:string, bash?:string,
 *   systemctl?:string, unit?:string, stateDir?:string, codeRoot?:string|null}} [deps]
 * @returns {Promise<{ok:boolean, error?:string, refused?:string, exit?:number|null, signal?:string|null,
 *   timedOut?:boolean, ms?:number, output?:string, dropped?:number}>}
 */
export async function runCommand(req, deps = {}) {
  const env = deps.env ?? process.env;
  const fs = deps.fs ?? nodeFs;
  const clock = deps.clock ?? Date;
  const spawn = deps.spawn ?? nodeSpawn;
  const kill = deps.kill ?? ((pid, sig) => process.kill(pid, sig));
  const home = env.HOME || '/';
  const command = String(req?.command ?? '');
  const timeoutS = Math.min(COMMAND_MAX_TIMEOUT_S, Math.max(1, Number(req?.timeoutS) || COMMAND_TIMEOUT_S));
  const refusal = commandRefusal(command) ?? (req?.cwd ? commandRefusal(req.cwd) : null);
  if (refusal) return { ok: false, refused: refusal.reason, error: refusalText(refusal) };
  const cwd = expandHome(req?.cwd || home, home);
  const stateOpt = 'stateDir' in deps ? { stateDir: deps.stateDir } : {};
  // a cwd in a hidden place gets the same answer as a missing one (review N8: no existence oracle)
  if (hiddenPlace(cwd, { home, env, fs, ...stateOpt })) return { ok: false, error: 'cwd does not exist' };
  try {
    if (!fs.statSync(cwd).isDirectory()) return { ok: false, error: 'cwd is not a folder' };
  } catch {
    return { ok: false, error: 'cwd does not exist' };
  }
  const bwrap = deps.bwrap ?? BWRAP;
  try {
    fs.accessSync(bwrap, nodeFs.constants.X_OK);
  } catch {
    // no sandbox, no command: never fall back to running it unsandboxed
    return { ok: false, error: 'commands need bubblewrap (bwrap), which is not installed' };
  }
  const unit = deps.unit ?? `hands-cmd-${randomBytes(4).toString('hex')}`;
  // the command text goes to a 0600 file in a private scratch folder, never through systemd's argv
  let scratch = null;
  const cleanup = () => {
    if (!scratch) return;
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch { /* a leftover in the temp dir */ }
    scratch = null;
  };
  let sandbox;
  let script;
  try {
    scratch = fs.mkdtempSync(join(deps.scratchRoot ?? tmpdir(), 'hands-run-'));
    fs.chmodSync(scratch, 0o700);
    script = join(scratch, 'command.sh');
    fs.writeFileSync(script, command.endsWith('\n') ? command : `${command}\n`, { mode: 0o600, flag: 'wx' });
    sandbox = sandboxArgs({ home, env, cwd, fs, scratch, script, ...stateOpt, ...('codeRoot' in deps ? { codeRoot: deps.codeRoot } : {}) });
  } catch {
    cleanup();
    return { ok: false, error: 'the command could not start' };
  }
  const c = commandArgv(script, { unit, timeoutS, sandbox, systemdRun: deps.systemdRun, bwrap, bash: deps.bash });
  const out = tailBuffer(COMMAND_OUTPUT_MAX);
  const t0 = clock.now();
  return new Promise((resolve) => {
    let child;
    let done = false;
    let timedOut = false;
    let aborted = false;
    let timer = null;
    const finish = (r) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      deps.signal?.removeEventListener?.('abort', onAbort);
      cleanup();
      resolve({ ms: Math.max(0, Math.round(clock.now() - t0)), ...r });
    };
    // the whole scope first (bwrap and everything in its pid namespace, whatever session or group a
    // child moved to), then the process group as before; RuntimeMaxSec is the backstop
    const stop = () => {
      try {
        const k = spawn(deps.systemctl ?? '/usr/bin/systemctl', ['--user', 'kill', '--signal=SIGKILL', `${unit}.scope`],
          { env: commandEnv(env), stdio: 'ignore' });
        k?.on?.('error', () => {});
      } catch { /* the group kill below still runs */ }
      try {
        kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch { /* gone */ }
      }
    };
    const onAbort = () => {
      aborted = true;
      if (child) stop();
    };
    try {
      child = spawn(c.file, c.args, { cwd, env: commandEnv(env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch {
      finish({ ok: false, error: 'the command could not start' });
      return;
    }
    child.stdout?.on('data', (b) => out.push(b));
    child.stderr?.on('data', (b) => out.push(b));
    child.on('error', () => finish({ ok: false, error: 'the command could not start' }));
    child.on('close', (code, sig) => {
      const { text, dropped } = out.text();
      const base = { exit: Number.isInteger(code) ? code : null, signal: sig ?? null, output: text, dropped };
      if (timedOut) finish({ ok: false, timedOut: true, error: `timed out after ${timeoutS} s`, ...base });
      else if (aborted) finish({ ok: false, error: 'stopped', ...base });
      else finish({ ok: true, ...base });
    });
    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutS * 1000);
    if (deps.signal?.aborted) onAbort();
    else deps.signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

// ---- launch_app

/** Longest wait for an app's window, ms (LibreOffice and Obsidian can take longer; their entries say so). */
export const LAUNCH_WAIT_MS = 8000;
export const LAUNCH_MAX_WAIT_MS = 30000;
export const MAX_LAUNCH_ARGS = 8;
const LAUNCH_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const BIN_RE = /^(\/[A-Za-z0-9._+\-/]+|[A-Za-z0-9._+-]+)$/;

/**
 * The launchable apps from desktop-apps.json: entries with `launch: {id, argv, cls?, aliases?, waitMs?}`.
 * The entry's key is the window class to wait for unless `cls` says otherwise. An entry whose class the
 * floor denies (terminals and the like, access/modes FLOOR_DENY_CLASSES) is dropped.
 * @param {unknown} raw parsed desktop-apps.json
 * @returns {Array<{id:string, label:string, argv:string[], cls:string, aliases:string[], waitMs:number}>}
 */
export function launchAppsFrom(raw) {
  const out = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const ids = new Set();
  for (const [k, v] of Object.entries(raw)) {
    const l = v?.launch;
    if (k.startsWith('_') || k.startsWith('web:') || !l || typeof l !== 'object') continue;
    if (typeof l.id !== 'string' || !LAUNCH_ID_RE.test(l.id) || ids.has(l.id)) continue;
    if (!Array.isArray(l.argv) || !l.argv.length || l.argv.length > 8 || !l.argv.every((a) => typeof a === 'string' && a && a.length <= 200)) continue;
    if (!BIN_RE.test(l.argv[0])) continue;
    const cls = typeof l.cls === 'string' && l.cls ? l.cls : k.replace(/\*$/, '');
    if (isDeniedClass(cls, null) || isDeniedClass(k, null)) continue;
    if (l.argv.some((a) => commandRefusal(a))) continue;
    ids.add(l.id);
    const aliases = Array.isArray(l.aliases) ? l.aliases.filter((a) => typeof a === 'string' && a.length <= 40).map((a) => a.toLowerCase()) : [];
    const waitMs = Number.isSafeInteger(l.waitMs) ? Math.min(LAUNCH_MAX_WAIT_MS, Math.max(500, l.waitMs)) : LAUNCH_WAIT_MS;
    out.push({ id: l.id, label: safeText(v.label || l.id, 40), argv: [...l.argv], cls, aliases, waitMs });
  }
  return out;
}

/** Read the launchable apps (missing or broken file: none). */
export function loadLaunchApps({ fs = nodeFs, path = configPath('desktop-apps.json') } = {}) {
  try {
    return launchAppsFrom(JSON.parse(fs.readFileSync(path, 'utf8')));
  } catch {
    return [];
  }
}

/** An app by its id, an alias or its label (case-insensitive), or null. */
export function resolveLaunchApp(apps, name) {
  const n = String(name ?? '').trim().toLowerCase();
  if (!n) return null;
  return apps.find((a) => a.id === n) ?? apps.find((a) => a.aliases.includes(n)) ?? apps.find((a) => a.label.toLowerCase() === n) ?? null;
}

/** An absolute or ~/ path (launch_app checks that it exists). */
const isPathArg = (x) => x.startsWith('/') || x === '~' || x.startsWith('~/');
/** An https:// address with a host, as typed (never an app's own scheme: macro:, obsidian:, vnd.sun.star.script:). */
function httpsArg(x) {
  try {
    const u = new URL(x);
    return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * Check a launch_app call's fields (agent/tools.mjs toAction). Arguments are existing files or
 * folders, or https:// addresses (2026-12-26 review: an app's own URI schemes can run macros):
 * never an option (nothing starting with "-"), never a secret path.
 * @param {{app?:unknown, args?:unknown}} a
 * @returns {{app:string, args:string[]}|{error:string}}
 */
export function parseLaunchApp(a = {}) {
  if (typeof a.app !== 'string' || !a.app.trim() || a.app.length > 60) return { error: 'app must be an app id' };
  let args = [];
  if (a.args !== undefined && a.args !== null) {
    const list = Array.isArray(a.args) ? a.args : [a.args];
    if (list.length > MAX_LAUNCH_ARGS) return { error: `at most ${MAX_LAUNCH_ARGS} args` };
    for (const x of list) {
      if (typeof x !== 'string' || !x || x.length > 500 || /[\u0000-\u001f]/.test(x)) return { error: 'args must be file paths or addresses' };
      if (x.startsWith('-')) return { error: 'args are files, folders or addresses, not options' };
      if (!isPathArg(x) && !httpsArg(x)) return { error: 'args are existing files or folders (absolute or ~/...) or https:// addresses' };
    }
    args = list;
  }
  return { app: a.app.trim(), args };
}

/**
 * Why launch_app refuses a file argument (an absolute path), or null. Its real path (after every
 * symlink) must exist and lie in a work folder (workDirs) or a media place (MEDIA_ROOTS); neither it
 * nor the path as given may be in a secret or hidden place (hiddenPlace) or a start-up place
 * (AUTORUN_PATHS), so a symlink a command planted in ~/Documents cannot point an app at a key, and an
 * app is never pointed at a config it would load code from.
 * @returns {{refused?:string, error:string}|null}
 */
export function launchArgRefusal(a, { home, env = process.env, stateDir: state = defaultStateDir(env), fs = nodeFs }) {
  const real = realOf(fs, a);
  if (!real) return { error: `${safeText(a, 80)} does not exist` };
  const hidden = hiddenPlace(a, { home, env, stateDir: state, fs });
  if (hidden) return { refused: 'secret_path', error: refusalText({ reason: 'secret_path', what: hidden }) };
  const homeReal = realOf(fs, home) ?? home;
  for (const q of [a, real]) {
    for (const x of AUTORUN_PATHS) {
      if (within(q, `${home}/${x}`) || within(q, `${homeReal}/${x}`)) return { refused: 'autorun_path', error: `refused: ${safeText(a, 80)} is a start-up or settings place apps are never opened on` };
    }
  }
  const roots = [...workDirs(home, fs), ...MEDIA_ROOTS.map((m) => realOf(fs, m)).filter(Boolean)];
  if (!roots.some((r) => within(real, r))) {
    return { refused: 'outside_work', error: `refused: apps open files only in ${WORK_DIRS.map((w) => `~/${w}`).join(', ')} or removable media` };
  }
  return null;
}

/**
 * Start an app detached and wait briefly for its window.
 * @param {{app:string, args?:string[]}} req
 * @param {{apps:ReturnType<typeof launchAppsFrom>, hypr?:(cmd:string) => Promise<any>, spawn?:typeof nodeSpawn,
 *   env?:NodeJS.ProcessEnv, sleep?:(ms:number) => Promise<void>, clock?:{now():number}, signal?:AbortSignal|null,
 *   systemdRun?:string}} deps
 * @returns {Promise<{ok:boolean, error?:string, refused?:string, id?:string, label?:string, ms?:number,
 *   window?:{cls:string, title:string}|null}>}
 */
export async function launchApp(req, deps) {
  const apps = deps.apps ?? [];
  const env = deps.env ?? process.env;
  const clock = deps.clock ?? Date;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const spawn = deps.spawn ?? nodeSpawn;
  const app = resolveLaunchApp(apps, req?.app);
  if (!app) {
    return { ok: false, error: `unknown app "${safeText(req?.app, 40)}"; known: ${apps.map((a) => a.id).join(', ') || 'none'}` };
  }
  const home = env.HOME || '/';
  const fs = deps.fs ?? nodeFs;
  const args = (req.args ?? []).map((a) => (httpsArg(a) ? a : expandHome(a, home)));
  for (const a of args) {
    const r = commandRefusal(a);
    if (r) return { ok: false, refused: r.reason, error: refusalText(r) };
    if (httpsArg(a)) continue;
    if (!a.startsWith('/')) return { ok: false, error: 'args are existing files or folders, or https:// addresses' };
    const why = launchArgRefusal(a, { home, env, fs, ...('stateDir' in deps ? { stateDir: deps.stateDir } : {}) });
    if (why) return { ok: false, ...why };
  }
  const list = async () => {
    try {
      const c = await deps.hypr?.('clients');
      return Array.isArray(c) ? c : [];
    } catch {
      return [];
    }
  };
  const before = new Set((await list()).map((c) => c?.address));
  const unit = `hands-app-${app.id}-${randomBytes(3).toString('hex')}`;
  const t0 = clock.now();
  try {
    // its own scope: the app outlives an engine restart, as one started from the launcher does
    const ch = spawn(deps.systemdRun ?? '/usr/bin/systemd-run', ['--user', '--scope', '--quiet', '--collect', '--expand-environment=no', `--unit=${unit}`, '--', ...app.argv, ...args], {
      cwd: home, env: cleanEnv(env), stdio: 'ignore', detached: true,
    });
    ch.on?.('error', () => {});
    ch.unref?.();
  } catch {
    return { ok: false, error: `${app.label} could not start` };
  }
  const want = app.cls.toLowerCase();
  while (clock.now() - t0 < app.waitMs && !deps.signal?.aborted) {
    await sleep(250);
    // a splash screen (LibreOffice: class "") is skipped until the real window shows
    const w = (await list()).find((c) => c?.address && !before.has(c.address) && String(c.class ?? '').toLowerCase() === want);
    if (w) {
      return { ok: true, id: app.id, label: app.label, ms: Math.round(clock.now() - t0), window: { cls: safeText(w.class, 80), title: safeText(w.title, 80) } };
    }
  }
  return { ok: true, id: app.id, label: app.label, ms: Math.round(clock.now() - t0), window: null };
}

/**
 * The engine's command and launch service (engine.mjs gives it to server/runs.mjs).
 * @param {{env?:NodeJS.ProcessEnv, hypr?:(cmd:string) => Promise<any>, loadApps?:() => object[], spawn?:typeof nodeSpawn}} [o]
 */
export function createHostTools({ env = process.env, hypr, loadApps = () => loadLaunchApps(), spawn } = {}) {
  return {
    apps: () => loadApps(),
    run: (req, { signal = null } = {}) => runCommand(req, { env, signal, ...(spawn ? { spawn } : {}) }),
    launch: (req, { signal = null } = {}) => launchApp(req, { apps: loadApps(), hypr, env, signal, ...(spawn ? { spawn } : {}) }),
  };
}
