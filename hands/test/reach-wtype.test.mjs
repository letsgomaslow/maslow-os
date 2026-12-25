// Multi-line typing on the desktop route (WAVE3 §1.4): fakes only, nothing is typed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { wtypeLines, wtypeText, checkText, normalizeLines, SHIFT_RETURN_ARGS } from '../lib/desktop/wtype.mjs';
import { createDesktopInput } from '../lib/desktop/input.mjs';

const A = '0xabc123';

function fakeSpawn(code = 0) {
  const calls = [];
  const spawn = (bin, argv) => {
    const c = new EventEmitter();
    const call = { bin, argv, input: null };
    c.stdin = { on() {}, end: (t) => { call.input = t ?? null; setImmediate(() => c.emit('close', code)); } };
    c.kill = () => {};
    calls.push(call);
    return c;
  };
  return { spawn, calls };
}

test('wtypeLines: one `wtype -` per line (text on stdin only), Shift+Return between, nothing typed in argv', async () => {
  const sp = fakeSpawn();
  await wtypeLines('Hi Sam,\n\nThanks.\nBest', { spawn: sp.spawn, env: {} });
  assert.deepEqual(sp.calls.map((c) => [c.argv.join(' '), c.input]), [
    ['-', 'Hi Sam,'],
    [SHIFT_RETURN_ARGS.join(' '), null],
    [SHIFT_RETURN_ARGS.join(' '), null],
    ['-', 'Thanks.'],
    [SHIFT_RETURN_ARGS.join(' '), null],
    ['-', 'Best'],
  ]);
  assert.deepEqual([...SHIFT_RETURN_ARGS], ['-M', 'shift', '-k', 'Return', '-m', 'shift']);
  for (const c of sp.calls) for (const w of ['Sam', 'Thanks', 'Best']) assert.ok(!c.argv.join(' ').includes(w));
});

test('wtypeLines: bad text spawns nothing; a failing call stops the rest', async () => {
  const sp = fakeSpawn();
  await assert.rejects(wtypeLines('a\u0007b', { spawn: sp.spawn }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(wtypeLines('\n\n', { spawn: sp.spawn }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(wtypeLines('x'.repeat(4001), { spawn: sp.spawn }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(wtypeLines('a‮b', { spawn: sp.spawn }), (e) => e.code === 'INVALID_REQUEST');
  assert.equal(sp.calls.length, 0);
  const bad = fakeSpawn(1);
  await assert.rejects(wtypeLines('a\nb', { spawn: bad.spawn }), (e) => e.code === 'INTERNAL');
  assert.equal(bad.calls.length, 1);
  // single-line typing is unchanged
  assert.equal(checkText('a\nb'), 'line breaks and control characters are not allowed');
  assert.equal(checkText('a\nb', { multiline: true }), null);
  await assert.rejects(wtypeText('a\nb', { spawn: sp.spawn }), (e) => e.code === 'INVALID_REQUEST');
});

test('desktop input.type: multiline only when the caller says the field is multi-line', async () => {
  const sp = fakeSpawn();
  const dispatched = [];
  const hypr = {
    async read(cmd) {
      if (cmd === 'activewindow') return { address: A };
      if (cmd === 'cursorpos') return { x: 1, y: 1 };
      if (cmd === 'monitors') return [];
      throw new Error(cmd);
    },
    async dispatch(kind, args) { dispatched.push({ kind, args }); },
  };
  let t = 0;
  const clock = { now: () => t, sleep: async (ms) => { t += ms; } };
  const input = await createDesktopInput({ backend: 'keys-only', hypr, layout: [], clock, spawn: sp.spawn, env: {} });
  await assert.rejects(input.type('a\nb', { window: A }), (e) => e.code === 'INVALID_REQUEST');
  assert.equal(sp.calls.length, 0);
  await input.type('a\nb', { window: A, multiline: true });
  assert.deepEqual(sp.calls.map((c) => c.argv[0]), ['-', '-M', '-']);
  assert.deepEqual(dispatched.map((d) => d.kind), ['focus_window']);
  // R1-F8: Windows line endings into a multi-line field are line breaks, not "control characters".
  await input.type('c\r\nd', { window: A, multiline: true });
  assert.deepEqual(sp.calls.slice(3).map((c) => c.input), ['c', null, 'd']);
  await assert.rejects(input.type('c\r\nd', { window: A }), (e) => e.code === 'INVALID_REQUEST');
});

test('wtypeLines and input.type: R1-F8 CRLF and CR line endings are typed as line breaks', async () => {
  const sp = fakeSpawn();
  await wtypeLines('a\r\nb\rc', { spawn: sp.spawn, env: {} });
  assert.deepEqual(sp.calls.map((c) => [c.argv.join(' '), c.input]), [
    ['-', 'a'], [SHIFT_RETURN_ARGS.join(' '), null], ['-', 'b'], [SHIFT_RETURN_ARGS.join(' '), null], ['-', 'c'],
  ]);
  assert.equal(normalizeLines('x\r\ny\rz\n'), 'x\ny\nz\n');
  // Single-line typing still refuses any line break, CR included.
  await assert.rejects(wtypeText('a\r\nb', { spawn: sp.spawn }), (e) => e.code === 'INVALID_REQUEST');
});
