// H14 hands-uninstall: tested with --dry-run only. It must print the five
// §12 steps in order and change nothing (no command run, no file removed).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hands-uninstall');

test('uninstall --dry-run prints the 5 steps in order and touches nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-uninst-'));
  try {
    const state = join(root, 'state');
    mkdirSync(join(state, 'maslow-hands'), { recursive: true });
    mkdirSync(join(state, 'kiosk'), { recursive: true });
    writeFileSync(join(state, 'maslow-hands', 'enabled'), '');
    writeFileSync(join(state, 'kiosk', 'presenter-hands'), '');
    // Every command the real run would call is a trap that records it was run.
    const bin = join(root, 'bin');
    const marks = join(root, 'marks');
    mkdirSync(bin);
    mkdirSync(marks);
    for (const name of ['systemctl', 'omarchy-shell', 'rm', 'git']) {
      writeFileSync(join(bin, name), `#!/bin/sh\ntouch "${marks}/${name}"\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const out = execFileSync('/bin/sh', [SCRIPT, '--dry-run'], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: join(root, 'run') },
      encoding: 'utf8',
    });
    const steps = out.split('\n').filter((l) => /^\d\. /.test(l)).map((l) => Number(l[0]));
    assert.deepEqual(steps, [1, 2, 3, 4, 5]);
    const order = ['/maslow-hands/enabled', 'systemctl --user stop maslow-hands.service',
      'setPluginEnabled kiosk.hands-overlay false', 'setPluginEnabled kiosk.hands false',
      'voice-patch/revert', '/kiosk/presenter-hands', 'kiosk-presenter off', 'git -C'];
    let at = -1;
    for (const s of order) {
      const i = out.indexOf(s);
      assert.ok(i > at, `"${s}" in order`);
      at = i;
    }
    assert.match(out, /Dry run: nothing is changed/);
    assert.deepEqual(readdirSync(marks), [], 'no command was run');
    assert.ok(existsSync(join(state, 'maslow-hands', 'enabled')));
    assert.ok(existsSync(join(state, 'kiosk', 'presenter-hands')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('uninstall refuses unknown arguments', () => {
  assert.throws(() => execFileSync('/bin/sh', [SCRIPT, '--now'], { stdio: 'pipe' }), (e) => e.status === 2);
});
