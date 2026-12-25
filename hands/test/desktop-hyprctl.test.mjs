import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { dispatchExpr, dispatchRequest, hyprDispatch, DISPATCH_KINDS } from '../lib/desktop/hyprctl.mjs';

const A = '0x5556482c10b0';

/** A fake Hyprland request socket: records what is written, answers `reply`. */
function fakeConnect(reply = 'ok', { error = false, silent = false } = {}) {
  const writes = [];
  const paths = [];
  const connect = (path) => {
    paths.push(path);
    const s = new EventEmitter();
    s.write = (d) => {
      writes.push(String(d));
      if (!silent) setImmediate(() => { s.emit('data', Buffer.from(reply)); s.emit('end'); });
    };
    s.destroy = () => {};
    setImmediate(() => (error ? s.emit('error', new Error('x')) : s.emit('connect')));
    return s;
  };
  return { connect, writes, paths };
}

test('dispatchExpr: the four allowlisted dispatches, Lua forms', () => {
  assert.equal(dispatchExpr('focus_window', { address: A }), `hl.dsp.focus({ window = "address:${A}" })`);
  assert.equal(dispatchExpr('send_key_state', { address: A, combo: 'ctrl+shift+z', state: 'down' }),
    `hl.dsp.send_key_state({ mods = "CTRL SHIFT", key = "z", state = "down", window = "address:${A}" })`);
  assert.equal(dispatchExpr('send_key_state', { address: A, mods: [], key: 'Enter', state: 'up' }),
    `hl.dsp.send_key_state({ mods = "", key = "Return", state = "up", window = "address:${A}" })`);
  assert.equal(dispatchExpr('send_shortcut', { address: A, combo: 'ctrl+s' }), `hl.dsp.send_shortcut({ mods = "CTRL", key = "s", window = "address:${A}" })`);
  assert.equal(dispatchExpr('cursor_move', { x: -100.4, y: 960.6 }), 'hl.dsp.cursor.move({ x = -100, y = 961 })');
  assert.equal(dispatchRequest('focus_window', { address: A.toUpperCase().replace('0X', '0x') }), `/dispatch hl.dsp.focus({ window = "address:${A}" })`);
  assert.deepEqual([...DISPATCH_KINDS], ['focus_window', 'send_key_state', 'send_shortcut', 'cursor_move']);
});

test('dispatchExpr: anything else, and anything that could inject Lua, is refused', () => {
  for (const k of ['exec_cmd', 'exit', 'workspace', 'window.close', 'eval', 'dpms', undefined]) {
    assert.throws(() => dispatchExpr(k, {}), (e) => e.code === 'NOT_ALLOWED');
  }
  const bad = [
    ['focus_window', { address: '0x1" }) hl.dsp.exec_cmd("rm -rf ~") --' }],
    ['focus_window', { address: 'address:0x12' }],
    ['focus_window', {}],
    ['send_key_state', { address: A, combo: 'super+l', state: 'down' }],
    ['send_key_state', { address: A, combo: 'a', state: 'click' }],
    ['send_key_state', { address: A, mods: [], key: '"); os.exit(', state: 'down' }],
    ['send_key_state', { address: A, mods: ['ctrl', 'ctrl'], key: 'a', state: 'down' }],
    ['send_shortcut', { address: A, mods: ['SUPER'], key: 'a' }],
    ['cursor_move', { x: 'NaN', y: 1 }],
    ['cursor_move', { x: 1, y: Infinity }],
    ['cursor_move', { x: 1e9, y: 0 }],
  ];
  for (const [k, a] of bad) assert.throws(() => dispatchExpr(k, a), (e) => e.code === 'INVALID_REQUEST', JSON.stringify(a));
});

test('hyprDispatch: writes one request line to the socket and resolves on ok', async () => {
  const f = fakeConnect('ok');
  await hyprDispatch('cursor_move', { x: 10, y: 20 }, { connect: f.connect, socketPath: '/run/x/.socket.sock' });
  assert.deepEqual(f.writes, ['/dispatch hl.dsp.cursor.move({ x = 10, y = 20 })']);
  assert.deepEqual(f.paths, ['/run/x/.socket.sock']);
});

test('hyprDispatch: an error reply, a socket error, a timeout and no socket all reject', async () => {
  await assert.rejects(hyprDispatch('focus_window', { address: A }, { connect: fakeConnect('send_key_state: window not found').connect, socketPath: '/s' }),
    (e) => e.code === 'INTERNAL' && /window not found/.test(e.message));
  await assert.rejects(hyprDispatch('focus_window', { address: A }, { connect: fakeConnect('ok', { error: true }).connect, socketPath: '/s' }), /socket error/);
  await assert.rejects(hyprDispatch('focus_window', { address: A }, { connect: fakeConnect('ok', { silent: true }).connect, socketPath: '/s', timeoutMs: 30 }), /timeout/);
  await assert.rejects(hyprDispatch('focus_window', { address: A }, { socketPath: null }), /no Hyprland socket/);
});

test('hyprDispatch: a refused dispatch never opens the socket', async () => {
  const f = fakeConnect('ok');
  await assert.rejects(hyprDispatch('exec_cmd', { cmd: 'x' }, { connect: f.connect, socketPath: '/s' }), (e) => e.code === 'NOT_ALLOWED');
  assert.equal(f.paths.length, 0);
});
