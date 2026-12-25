// wtype and ydotool wrappers with a fake spawn/execFile. Nothing is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { wtypeText, checkText, MAX_WTYPE_CHARS } from '../lib/desktop/wtype.mjs';
import { detectYdotool, ydotoolSockets, createYdotoolPointer } from '../lib/desktop/ydotool.mjs';

function fakeSpawn({ code = 0, error = false, hang = false } = {}) {
  const calls = [];
  const spawn = (bin, argv, opts) => {
    const c = new EventEmitter();
    const rec = { bin, argv, opts, input: '', killed: null };
    c.stdin = { on() {}, end: (t) => { rec.input += t; if (!hang) setImmediate(() => (error ? c.emit('error', new Error('ENOENT')) : c.emit('close', code))); } };
    c.kill = (sig) => { rec.killed = sig; };
    calls.push(rec);
    return c;
  };
  return { spawn, calls };
}

test('wtypeText: `wtype -`, text on stdin, minimal env, no shell', async () => {
  const f = fakeSpawn();
  await wtypeText('Quote -> invoice', { spawn: f.spawn, env: { PATH: '/usr/bin', WAYLAND_DISPLAY: 'wayland-1', XDG_RUNTIME_DIR: '/run/user/1000', SECRET_TOKEN: 'x', HOME: '/h' } });
  assert.equal(f.calls.length, 1);
  const c = f.calls[0];
  assert.equal(c.bin, 'wtype');
  assert.deepEqual(c.argv, ['-']);
  assert.equal(c.input, 'Quote -> invoice');
  assert.equal(c.opts.shell, false);
  assert.deepEqual(Object.keys(c.opts.env).sort(), ['PATH', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']);
});

test('wtypeText: bad text never spawns; failures reject', async () => {
  const f = fakeSpawn();
  for (const t of ['', 'a\nb', 'a\rb', 'tab\there', 'x'.repeat(MAX_WTYPE_CHARS + 1), 'bidi' + String.fromCharCode(0x202e) + 'x', 'zw' + String.fromCharCode(0x200b), 42, null]) {
    await assert.rejects(wtypeText(t, { spawn: f.spawn }), (e) => e.code === 'INVALID_REQUEST', JSON.stringify(t));
  }
  assert.equal(f.calls.length, 0);
  assert.equal(checkText('x'.repeat(MAX_WTYPE_CHARS)), null);
  assert.equal(checkText('emoji ' + String.fromCodePoint(0x1f600)), null);
  await assert.rejects(wtypeText('hi', { spawn: fakeSpawn({ code: 1 }).spawn }), /exited 1/);
  await assert.rejects(wtypeText('hi', { spawn: fakeSpawn({ error: true }).spawn }), /could not start/);
  const h = fakeSpawn({ hang: true });
  await assert.rejects(wtypeText('hi', { spawn: h.spawn, timeoutMs: 20 }), /timed out/);
  assert.equal(h.calls[0].killed, 'SIGKILL');
});

test('ydotool: socket candidates in order', () => {
  assert.deepEqual(ydotoolSockets({ YDOTOOL_SOCKET: '/a', XDG_RUNTIME_DIR: '/run/user/1000' }), ['/a', '/run/user/1000/.ydotool_socket', '/tmp/.ydotool_socket']);
  assert.deepEqual(ydotoolSockets({}), ['/tmp/.ydotool_socket']);
});

test('detectYdotool: missing binary, no daemon, usable', async () => {
  const enoent = (b, a, o, cb) => cb(Object.assign(new Error('x'), { code: 'ENOENT' }));
  const ok = (b, a, o, cb) => cb(null, 'usage');
  const exit1 = (b, a, o, cb) => cb(Object.assign(new Error('x'), { code: 1 }));
  const sock = { isSocket: () => true };
  const file = { isSocket: () => false };
  assert.deepEqual(await detectYdotool({ execFile: enoent, env: {}, stat: async () => sock }), { ok: false, reason: 'ydotool not installed' });
  assert.deepEqual(await detectYdotool({ execFile: ok, env: {}, stat: async () => { throw new Error('ENOENT'); } }), { ok: false, reason: 'ydotoold is not running (no socket)' });
  assert.deepEqual(await detectYdotool({ execFile: ok, env: {}, stat: async () => file }), { ok: false, reason: 'ydotoold is not running (no socket)' });
  assert.deepEqual(await detectYdotool({ execFile: exit1, env: { XDG_RUNTIME_DIR: '/r' }, stat: async (p) => (p === '/r/.ydotool_socket' ? sock : file) }), { ok: true, socket: '/r/.ydotool_socket' });
});

test('createYdotoolPointer: argv, button codes, wheel, env carries only PATH and the socket', async () => {
  const calls = [];
  const execFile = (bin, argv, opts, cb) => { calls.push({ bin, argv, env: opts.env, shell: opts.shell }); cb(null, ''); };
  const y = createYdotoolPointer({ socket: '/s', execFile, env: { PATH: '/usr/bin', HOME: '/h' } });
  await y.moveAbs(10.4, 20.6);
  await y.button('left', true);
  await y.button('left', false);
  await y.button('right', true);
  await y.wheel(0, 2);
  assert.deepEqual(calls.map((c) => c.argv), [
    ['mousemove', '--absolute', '-x', '10', '-y', '21'],
    ['click', '0x40'],
    ['click', '0x80'],
    ['click', '0x41'],
    ['mousemove', '--wheel', '-x', '0', '-y', '-2'],
  ]);
  assert.deepEqual(calls[0].env, { PATH: '/usr/bin', YDOTOOL_SOCKET: '/s' });
  assert.equal(calls[0].shell, false);
  assert.throws(() => y.button('back', true), (e) => e.code === 'INVALID_REQUEST');
  assert.throws(() => y.moveAbs(NaN, 1), (e) => e.code === 'INVALID_REQUEST');
  const bad = createYdotoolPointer({ socket: '/s', execFile: (b, a, o, cb) => cb(new Error('x')) });
  await assert.rejects(bad.moveAbs(1, 1), /ydotool failed/);
  assert.throws(() => createYdotoolPointer({ socket: '' }));
});
