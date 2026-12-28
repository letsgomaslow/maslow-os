// The execFile the engine really hands the desktop route (engine.mjs desktopExecFile), run
// against a fake `grim` script on disk. perceive-capture.test.mjs always injects a
// promise-returning fake, so it never caught that the engine passed the callback form of
// child_process.execFile: every desktop screenshot failed with "grim returned nothing"
// (2026-12-25, first desktop Open Do run on 0.1.0-4: INTERNAL at the first observe).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { desktopExecFile, createEngine } from '../lib/engine.mjs';
import { captureWindow } from '../lib/perceive/capture.mjs';

/** A grim stand-in: prints a grey PPM of the -g size times -s, or a tiny JPEG for -t jpeg. */
function fakeGrimScript(dir) {
  const path = join(dir, 'grim');
  writeFileSync(path, `#!${process.execPath}
const a = process.argv.slice(2);
const g = a[a.indexOf('-g') + 1].match(/^(-?\\d+),(-?\\d+) (\\d+)x(\\d+)$/);
const s = Number(a[a.indexOf('-s') + 1]);
const w = Math.round(Number(g[3]) * s), h = Math.round(Number(g[4]) * s);
const head = Buffer.from('P6\\n' + w + ' ' + h + '\\n255\\n');
process.stdout.write(Buffer.concat([head, Buffer.alloc(w * h * 3, 200)]));
`);
  chmodSync(path, 0o755);
  return path;
}

const TARGET = { cls: 'org.gnome.TextEditor', title: 'notes.txt', rect: { x: 0, y: 0, w: 40, h: 30 } };

test('desktopExecFile is the promise form: awaiting it gives {stdout}', async () => {
  const res = await desktopExecFile(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'buffer' });
  assert.ok(Buffer.isBuffer(res?.stdout), 'resolves to {stdout: Buffer}');
  assert.equal(res.stdout.toString(), 'ok');
});

test('captureWindow with the engine execFile and a real grim process returns a screenshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hands-grim-'));
  try {
    const grim = fakeGrimScript(dir);
    const shot = await captureWindow(TARGET, { maxEdge: 1280, refuse: {}, execFile: desktopExecFile, grim });
    assert.equal(shot.mime, 'image/png');
    assert.deepEqual([shot.w, shot.h], [80, 60]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review 3dbddb7 #1: the tests above pass even if createEngine went back to handing the
// opener the callback execFile. This one checks the wiring itself: the execFile createEngine
// passes to the desktop opener (what grim gets) is the promise form.
test('createEngine hands the desktop opener the promise-form execFile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-wire-'));
  try {
    const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state'), HOME: root };
    let got = null;
    const s = { schemaVersion: 1, enabled: true, mode: 'do', allowedSites: [], provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
      confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null }, revision: 1, updatedAt: '', updatedBy: 'test' };
    createEngine({
      env,
      deps: {
        loadSettings: () => ({ settings: s, error: null, enabled: true, revision: 1 }),
        router: { start: async () => {}, close: async () => {}, touch() {}, state: () => ({ audience: 'public', operator: null, provider: null }) },
        createDesktopOpener: (o) => {
          got = o.deps;
          return async () => { throw new Error('not opened in this test'); };
        },
      },
    });
    assert.ok(got, 'createEngine built its desktop opener through the factory');
    assert.equal(got.execFile, desktopExecFile);
    const p = got.execFile(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'buffer' });
    assert.equal(typeof p?.then, 'function', 'execFile returns a promise');
    assert.equal((await p).stdout.toString(), 'ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
