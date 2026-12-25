// A packaged engine notices a package upgrade and restarts itself on the new code
// (2026-12-25 laptop: after `pacman -U` 0.1.0-1 -> 0.1.0-2 the service kept the old code in memory).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { installStamp, createInstallWatch, shouldWatchInstall, startInstallWatch, RESTART_EXIT_CODE, INSTALL_CHECK_MS } from '../lib/server/install-watch.mjs';

function tree(t) {
  const root = mkdtempSync(join(tmpdir(), 'hands-iw-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'package.json'), '{"version":"0.1.0"}\n');
  writeFileSync(join(root, 'bin', 'hands.mjs'), '// old\n');
  return root;
}
/** What pacman does: write a new file and rename it over the old one (a new inode). */
const upgrade = (root, rel, text) => {
  writeFileSync(join(root, `${rel}.new`), text);
  renameSync(join(root, `${rel}.new`), join(root, rel));
};
function rig(root, { busy = () => false } = {}) {
  const fired = [];
  const timers = [];
  const w = createInstallWatch({
    root, busy: () => busy(), onChanged: (o) => fired.push(o),
    setInterval: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; }, clearInterval: () => {},
  });
  return { w, fired, timers };
}

test('install watch: an upgrade is acted on once its files have settled, never mid-run', (t) => {
  const root = tree(t);
  let running = false;
  const { w, fired, timers } = rig(root, { busy: () => running });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, INSTALL_CHECK_MS);
  w.tick();
  assert.equal(fired.length, 0, 'nothing changed');
  upgrade(root, 'package.json', '{"version":"0.1.0"}\n'); // same text, new file: pkgrel 1 -> 2
  w.tick();
  assert.equal(fired.length, 0, 'first sight of a change: pacman may still be writing');
  running = true;
  w.tick();
  assert.equal(fired.length, 0, 'a run is active: wait');
  running = false;
  w.tick();
  assert.equal(fired.length, 1);
  assert.equal(fired[0].reason, 'package_changed');
  w.tick();
  assert.equal(fired.length, 1, 'once');
});

test('install watch: a tree still changing, or missing for a moment, waits', (t) => {
  const root = tree(t);
  const { w, fired } = rig(root);
  upgrade(root, 'package.json', '{}\n');
  w.tick();
  upgrade(root, 'bin/hands.mjs', '// new\n');
  w.tick();
  assert.equal(fired.length, 0, 'it changed again since the last look');
  rmSync(join(root, 'bin', 'hands.mjs'));
  w.tick();
  w.tick();
  assert.equal(fired.length, 0, 'a missing file is not an install to restart on');
  writeFileSync(join(root, 'bin', 'hands.mjs'), '// newer\n');
  w.tick();
  w.tick();
  assert.equal(fired.length, 1);
});

test('install watch: stamp and when it runs (packaged desktop engines only)', (t) => {
  const root = tree(t);
  const a = installStamp(root);
  assert.equal(typeof a, 'string');
  assert.equal(installStamp(root), a);
  upgrade(root, 'package.json', readFileSync(join(root, 'package.json'), 'utf8'));
  assert.notEqual(installStamp(root), a);
  assert.equal(installStamp(join(root, 'nope')), null);

  assert.equal(shouldWatchInstall({ packaged: true, profile: 'desktop' }), true);
  // a kiosk (or the laptop kit) runs from a checkout: a git pull never restarts it
  assert.equal(shouldWatchInstall({ packaged: false, profile: 'desktop' }), false);
  assert.equal(shouldWatchInstall({ packaged: true, profile: 'kiosk' }), false);
  assert.equal(shouldWatchInstall({ packaged: false, profile: 'kiosk' }), false);
  // non-zero, so the unit's Restart=on-failure brings the engine back
  assert.ok(Number.isInteger(RESTART_EXIT_CODE) && RESTART_EXIT_CODE > 0 && RESTART_EXIT_CODE < 128);
});

test('install watch: the packaged unit restarts an engine that exits with RESTART_EXIT_CODE', () => {
  // maslow-os hands/ ships the packaged unit as systemd/maslow-hands.service (release-tree.test.mjs)
  const unit = readFileSync(new URL('../systemd/maslow-hands.service', import.meta.url), 'utf8');
  const restart = /^Restart=(.+)$/m.exec(unit)?.[1];
  assert.ok(['on-failure', 'always', 'on-abnormal'].includes(restart) || new RegExp(`^RestartForceExitStatus=.*\\b${RESTART_EXIT_CODE}\\b`, 'm').test(unit), restart);
  assert.ok(!new RegExp(`^SuccessExitStatus=.*\\b${RESTART_EXIT_CODE}\\b`, 'm').test(unit) || /^RestartForceExitStatus=/m.test(unit));
});

test('install watch: serve wiring exits with RESTART_EXIT_CODE on a packaged desktop, not on a kiosk', (t) => {
  const root = tree(t);
  const state = { profile: 'desktop', busy: false };
  const engine = { busy: () => state.busy, profile: () => state.profile };
  const exits = [];
  const watch = { setInterval: () => ({ unref() {} }), clearInterval: () => {} };
  assert.equal(startInstallWatch({ engine, exit: (c) => exits.push(c), packaged: false, root, watch }), null, 'a checkout');
  state.profile = 'kiosk';
  assert.equal(startInstallWatch({ engine, exit: (c) => exits.push(c), packaged: true, root, watch }), null, 'a kiosk');
  state.profile = 'desktop';
  const w = startInstallWatch({ engine, exit: (c) => exits.push(c), packaged: true, root, watch });
  upgrade(root, 'package.json', '{}\n');
  w.tick();
  state.busy = true;
  w.tick();
  state.busy = false;
  state.profile = 'kiosk'; // the kiosk flag appeared: nothing restarts
  w.tick();
  assert.deepEqual(exits, []);
  state.profile = 'desktop';
  w.tick();
  assert.deepEqual(exits, [RESTART_EXIT_CODE]);
});

test('install watch: the baseline is the stamp taken when the code was loaded, not when the watch starts', (t) => {
  // review 2026-12-25: serve starts the watch only after engine.start(); a package replaced in
  // between must still count as a change (the baseline is taken at the top of serve)
  const root = tree(t);
  const started = installStamp(root);
  upgrade(root, 'package.json', '{"version":"0.1.1"}\n'); // pacman wrote while the engine was starting
  const fired = [];
  const w = createInstallWatch({ root, started, busy: () => false, onChanged: (o) => fired.push(o),
    setInterval: () => ({ unref() {} }), clearInterval: () => {} });
  w.tick();
  assert.equal(fired.length, 1, 'the tree differs from the one this engine loaded, and has settled');
  // the serve wiring passes it through
  const root2 = tree(t);
  const early = installStamp(root2);
  upgrade(root2, 'bin/hands.mjs', '// new\n');
  const exits = [];
  const engine = { busy: () => false, profile: () => 'desktop' };
  const w2 = startInstallWatch({ engine, exit: (c) => exits.push(c), packaged: true, root: root2, started: early,
    watch: { setInterval: () => ({ unref() {} }), clearInterval: () => {} } });
  w2.tick();
  assert.deepEqual(exits, [RESTART_EXIT_CODE]);
  // with no baseline given it is taken at the start, as before
  const root3 = tree(t);
  const r = rig(root3);
  r.w.tick();
  assert.equal(r.fired.length, 0);
});
