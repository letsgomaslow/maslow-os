// A packaged engine picks up a package upgrade on its own (2026-12-25 laptop).
//
// Packaged laptops are updated by `maslow update` (pacman, as root), which replaces the files
// under /usr/lib/maslow-hands but cannot restart a user service. The engine there kept running the
// old code in memory until someone restarted it. Now `hands serve` on a packaged desktop engine
// looks at the installed tree every INSTALL_CHECK_MS; when it has changed, has stopped changing
// (two looks agree, so pacman is done writing) and no run is active, the engine stops cleanly and
// exits with RESTART_EXIT_CODE, and the unit's Restart=on-failure starts it again on the new code.
//
// Never on a kiosk or the laptop kit: they run from a checkout, where a git pull must not restart
// anything (shouldWatchInstall), and on the kiosk profile at all.

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { handsRoot, isPackagedInstall } from '../paths.mjs';

/** How often the installed tree is looked at. */
export const INSTALL_CHECK_MS = 15_000;
/** The exit code of an engine that restarts for an upgrade: non-zero, so Restart=on-failure acts. */
export const RESTART_EXIT_CODE = 75;
/** Files every package upgrade replaces (pacman writes each one anew, so its inode changes). */
export const STAMP_FILES = Object.freeze(['package.json', 'bin/hands.mjs']);

/**
 * A string that changes whenever pacman replaces one of STAMP_FILES (inode, size, mtime), or null
 * when one of them cannot be read (missing for a moment during an upgrade, or removed).
 * @param {string} root the engine tree (paths.handsRoot())
 * @param {{fs?: {statSync: Function}}} [deps]
 */
export function installStamp(root, { fs = { statSync } } = {}) {
  try {
    return STAMP_FILES.map((f) => {
      const st = fs.statSync(join(root, f));
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    }).join('|');
  } catch {
    return null;
  }
}

/**
 * Whether `hands serve` watches its install: a packaged engine on the desktop profile only.
 * @param {{packaged: boolean, profile: string}} o
 */
export function shouldWatchInstall({ packaged, profile }) {
  return packaged === true && profile === 'desktop';
}

/**
 * Watch `root` and call `onChanged` once, when the tree differs from the one this engine started
 * on, read the same on the last two looks, and `busy()` is false.
 * @param {{root: string, busy: () => boolean, onChanged: (o: {reason: string}) => void,
 *          started?: string|null, everyMs?: number, fs?: object, setInterval?: Function, clearInterval?: Function}} o
 *   `started`: the stamp of the tree this engine's code was loaded from (taken at the top of
 *   `hands serve`, before the engine is imported); taken now when not given.
 * @returns {{tick: () => void, close: () => void}}
 */
export function createInstallWatch({ root, busy, onChanged, started: loaded, everyMs = INSTALL_CHECK_MS, fs, setInterval: si = setInterval, clearInterval: ci = clearInterval }) {
  const stamp = () => installStamp(root, fs ? { fs } : undefined);
  let last = stamp();
  const started = loaded !== undefined ? loaded : last;
  let fired = false;
  let timer = null;

  function tick() {
    if (fired) return;
    const now = stamp();
    const settled = now !== null && now === last;
    last = now;
    if (!settled || now === started || started === null) return;
    let active = true;
    try {
      active = busy() === true;
    } catch { /* unknown: wait */ }
    if (active) return;
    fired = true;
    close();
    onChanged({ reason: 'package_changed' });
  }

  function close() {
    if (timer !== null) ci(timer);
    timer = null;
  }

  timer = si(tick, everyMs);
  timer?.unref?.();
  return { tick, close };
}

/**
 * `hands serve`: watch this engine's install when shouldWatchInstall says so, and on an upgrade
 * stop the engine and exit with RESTART_EXIT_CODE. A profile that is no longer the desktop (the
 * kiosk flag appeared) counts as busy: nothing restarts. Returns the watch, or null.
 * @param {{engine: {busy: () => boolean, profile: () => string}, exit: (code: number) => void,
 *          packaged?: boolean, root?: string, started?: string|null, log?: {info: Function}, watch?: object}} o
 *   `started`: installStamp(root) taken before the engine code was imported (createInstallWatch).
 *   `watch`: extra createInstallWatch options (tests).
 */
export function startInstallWatch({ engine, exit, packaged = isPackagedInstall(), root = handsRoot(), started, log = null, watch = {} }) {
  const desktop = () => {
    try {
      return engine.profile() === 'desktop';
    } catch {
      return false;
    }
  };
  if (!shouldWatchInstall({ packaged, profile: desktop() ? 'desktop' : 'kiosk' })) return null;
  return createInstallWatch({
    root,
    ...(started !== undefined ? { started } : {}),
    busy: () => !desktop() || engine.busy() === true,
    onChanged: () => {
      try {
        log?.info?.('engine package changed: restarting on the new code');
      } catch { /* logging must not stop the restart */ }
      exit(RESTART_EXIT_CODE);
    },
    ...watch,
  });
}
