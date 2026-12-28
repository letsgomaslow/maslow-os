// bin/hands-desktop-probe: only its guards are exercised here. It is never
// run for real on a kiosk (it refuses), and these tests strip the Hyprland and
// Wayland variables so it cannot reach the session either.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { kioskGuard } from '../bin/hands-desktop-probe';

const PROBE = fileURLToPath(new URL('../bin/hands-desktop-probe', import.meta.url));

function tempHome({ kiosk = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hands-probe-'));
  if (kiosk) {
    mkdirSync(join(home, '.config', 'kiosk', 'bin'), { recursive: true });
    writeFileSync(join(home, '.config', 'kiosk', 'bin', 'kiosk-mode'), '#!/bin/sh\n');
  }
  return home;
}

function runProbe(home, args = [], extra = {}) {
  return spawnSync(process.execPath, [PROBE, ...args], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...extra },
    timeout: 10000,
  });
}

test('kioskGuard: refuses a kiosk and a copy inside ~/.config; allows a laptop clone', () => {
  const k = tempHome({ kiosk: true });
  const l = tempHome();
  try {
    assert.match(kioskGuard({ HOME: k }, '/src/clone/kiosk/hands/bin/hands-desktop-probe'), /Maslow kiosk/);
    assert.match(kioskGuard({ HOME: l, XDG_CONFIG_HOME: k + '/.config' }, '/src/x'), /Maslow kiosk/);
    assert.match(kioskGuard({ HOME: l }, join(l, '.config', 'kiosk', 'hands', 'bin', 'hands-desktop-probe')), /inside ~\/\.config/);
    assert.equal(kioskGuard({ HOME: l }, '/src/clone/kiosk/hands/bin/hands-desktop-probe'), null);
  } finally {
    rmSync(k, { recursive: true, force: true });
    rmSync(l, { recursive: true, force: true });
  }
});

test('the probe exits 3 on a kiosk before doing anything', () => {
  const k = tempHome({ kiosk: true });
  try {
    const r = runProbe(k, ['--calibrate']);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /Maslow kiosk/);
    assert.equal(r.stdout, '');
  } finally {
    rmSync(k, { recursive: true, force: true });
  }
});

test('the probe: --help; unknown flags; outside a Hyprland session it stops', () => {
  const l = tempHome();
  try {
    const h = runProbe(l, ['--help']);
    assert.equal(h.status, 0);
    assert.match(h.stdout, /usage: hands-desktop-probe/);
    assert.equal(runProbe(l, ['--frobnicate']).status, 2);
    const s = runProbe(l, []);
    assert.equal(s.status, 2);
    assert.match(s.stderr, /inside your Hyprland session/);
  } finally {
    rmSync(l, { recursive: true, force: true });
  }
});
