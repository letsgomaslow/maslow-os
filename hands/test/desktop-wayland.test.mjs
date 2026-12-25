// The Wayland wire client and the virtual pointer against a fake compositor
// on a Unix socket in a temp dir. Nothing talks to the real compositor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { connectWayland, encodeMessage, readString, waylandSocketPath } from '../lib/desktop/wayland.mjs';
import { createVirtualPointer, BTN, MANAGER_IFACE } from '../lib/desktop/vpointer.mjs';

/** Parse every request in `buf` -> [{id, opcode, body}]. */
function parseAll(buf) {
  const out = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    const id = buf.readUInt32LE(off);
    const word = buf.readUInt32LE(off + 4);
    const size = word >>> 16;
    out.push({ id, opcode: word & 0xffff, body: buf.subarray(off + 8, off + size) });
    off += size;
  }
  return out;
}

/**
 * A fake compositor: answers get_registry with `globals` and every sync with
 * done. With `errorAfterCreate` it answers the sync after a create with wl_display.error.
 */
async function fakeCompositor({ globals = [[7, MANAGER_IFACE, 2], [3, 'wl_seat', 9]], errorAfterCreate = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hands-wl-'));
  const path = join(dir, 'wayland-test');
  const received = [];
  let registryId = null;
  const server = createServer((c) => {
    let pending = Buffer.alloc(0);
    c.on('data', (d) => {
      pending = Buffer.concat([pending, d]);
      const msgs = [];
      let off = 0;
      while (off + 8 <= pending.length) {
        const size = pending.readUInt32LE(off + 4) >>> 16;
        if (off + size > pending.length) break;
        msgs.push(...parseAll(pending.subarray(off, off + size)));
        off += size;
      }
      pending = pending.subarray(off);
      for (const m of msgs) {
        received.push(m);
        if (m.id === 1 && m.opcode === 1) {
          registryId = m.body.readUInt32LE(0);
          for (const [name, iface, ver] of globals) c.write(encodeMessage(registryId, 0, [['u', name], ['s', iface], ['u', ver]]));
        } else if (m.id === 1 && m.opcode === 0) {
          const cb = m.body.readUInt32LE(0);
          const created = errorAfterCreate && received.find((r) => r.id > 2 && r.opcode === 0);
          if (created) {
            c.write(encodeMessage(1, 0, [['o', created.id], ['u', 1], ['s', 'permission denied']]));
          } else {
            c.write(encodeMessage(cb, 0, [['u', 0]]));
            c.write(encodeMessage(1, 1, [['u', cb]])); // delete_id
          }
        }
      }
    });
  });
  await new Promise((r) => server.listen(path, r));
  return {
    path,
    received,
    close: () => new Promise((r) => server.close(() => { rmSync(dir, { recursive: true, force: true }); r(); })),
  };
}

test('encodeMessage: header, uint, fixed, string padding, null string', () => {
  const b = encodeMessage(5, 3, [['u', 0x110], ['f', 1.5], ['s', 'abc'], ['s', null], ['i', -2]]);
  assert.equal(b.readUInt32LE(0), 5);
  assert.equal(b.readUInt32LE(4) & 0xffff, 3);
  assert.equal(b.readUInt32LE(4) >>> 16, b.length);
  assert.equal(b.readUInt32LE(8), 0x110);
  assert.equal(b.readInt32LE(12), 384);            // 1.5 * 256
  assert.equal(b.readUInt32LE(16), 4);              // "abc\0"
  assert.equal(b.toString('utf8', 20, 23), 'abc');
  assert.equal(b[23], 0);
  assert.equal(b.readUInt32LE(24), 0);              // null string
  assert.equal(b.readInt32LE(28), -2);
  assert.equal(b.length, 32);
  assert.deepEqual(readString(encodeMessage(1, 0, [['s', 'hello']]), 8), ['hello', 20]);
  assert.throws(() => encodeMessage(1, 0, [['u', -1]]));
  assert.throws(() => encodeMessage(1, 0, [['s', 'a\0b']]));
  assert.throws(() => encodeMessage(1, 0, [['x', 1]]));
  assert.throws(() => encodeMessage(1, 0, [['s', 'x'.repeat(5000)]]));
});

test('waylandSocketPath', () => {
  assert.equal(waylandSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000', WAYLAND_DISPLAY: 'wayland-1' }), '/run/user/1000/wayland-1');
  assert.equal(waylandSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000' }), '/run/user/1000/wayland-0');
  assert.equal(waylandSocketPath({ WAYLAND_DISPLAY: '/tmp/w' }), '/tmp/w');
  assert.equal(waylandSocketPath({ WAYLAND_DISPLAY: '../x', XDG_RUNTIME_DIR: '/run' }), null);
  assert.equal(waylandSocketPath({ WAYLAND_DISPLAY: 'wayland-1' }), null);
});

test('connectWayland: registry, has, globals, bind with the version capped', async () => {
  const fc = await fakeCompositor();
  const wl = await connectWayland({ path: fc.path });
  try {
    assert.equal(wl.has(MANAGER_IFACE), 2);
    assert.equal(wl.has('zwp_nothing'), 0);
    assert.equal(wl.globals().length, 2);
    // get_registry(new_id 2), then sync
    assert.deepEqual(fc.received.slice(0, 2).map((m) => [m.id, m.opcode]), [[1, 1], [1, 0]]);
    const id = wl.bind('wl_seat', 5);
    await wl.roundtrip();
    const bind = fc.received.find((m) => m.id === 2 && m.opcode === 0);
    assert.equal(bind.body.readUInt32LE(0), 3);                       // global name
    assert.deepEqual(readString(bind.body, 4)[0], 'wl_seat');
    const [, off] = readString(bind.body, 4);
    assert.equal(bind.body.readUInt32LE(off), 5);                     // min(5, 9)
    assert.equal(bind.body.readUInt32LE(off + 4), id);
    assert.equal(wl.versionOf(id), 5);
    assert.throws(() => wl.bind('zwp_nothing', 1), (e) => e.code === 'NOT_ALLOWED');
  } finally {
    wl.close();
    await fc.close();
  }
});

test('virtual pointer: create, then motion_absolute, button, axis_discrete and frame bytes', async () => {
  const fc = await fakeCompositor();
  const wl = await connectWayland({ path: fc.path });
  try {
    const vp = await createVirtualPointer({ wayland: wl });
    const create = fc.received.find((m) => m.opcode === 0 && m.id !== 1 && m.id !== 2);
    assert.ok(create, 'create_virtual_pointer sent on the manager');
    assert.equal(create.body.readUInt32LE(0), 0, 'seat is null');
    const ptr = create.body.readUInt32LE(4);
    vp.motionAbsolute(2160, 3840, 4320, 7680, 1234);
    vp.frame();
    vp.button(BTN.left, true, 1235);
    vp.frame();
    vp.button(BTN.left, false, 1236);
    vp.axisSource(0);
    vp.axisDiscrete(0, 30, 2, 1237);
    vp.frame();
    await wl.roundtrip();
    const mine = fc.received.filter((m) => m.id === ptr);
    assert.deepEqual(mine.map((m) => m.opcode), [1, 4, 2, 4, 2, 5, 7, 4]);
    const mo = mine[0].body;
    assert.deepEqual([0, 4, 8, 12, 16].map((o) => mo.readUInt32LE(o)), [1234, 2160, 3840, 4320, 7680]);
    assert.deepEqual([0, 4, 8].map((o) => mine[2].body.readUInt32LE(o)), [1235, 0x110, 1]);
    assert.equal(mine[4].body.readUInt32LE(8), 0);
    assert.equal(mine[6].body.readInt32LE(8), 30 * 256);
    assert.equal(mine[6].body.readInt32LE(12), 2);
    assert.throws(() => vp.motionAbsolute(10, 10, 5, 5, 0), (e) => e.code === 'INVALID_REQUEST');
    assert.throws(() => vp.button(0x113, true, 0), (e) => e.code === 'INVALID_REQUEST');
    vp.close();
    assert.throws(() => vp.frame());
  } finally {
    wl.close();
    await fc.close();
  }
});

test('virtual pointer: a compositor without the manager is refused; a protocol error rejects', async () => {
  const none = await fakeCompositor({ globals: [[3, 'wl_seat', 9]] });
  const wl1 = await connectWayland({ path: none.path });
  await assert.rejects(createVirtualPointer({ wayland: wl1 }), (e) => e.code === 'NOT_ALLOWED');
  wl1.close();
  await none.close();

  // The compositor answers the create with wl_display.error (e.g. a permission rule).
  const fc = await fakeCompositor({ errorAfterCreate: true });
  const wl = await connectWayland({ path: fc.path });
  await assert.rejects(createVirtualPointer({ wayland: wl }), /protocol error.*permission denied/);
  assert.ok(wl.error());
  assert.throws(() => wl.request(3, 4, []), /protocol error/);
  wl.close();
  await fc.close();
});

test('connectWayland: no socket fails cleanly', async () => {
  await assert.rejects(connectWayland({ path: join(tmpdir(), 'hands-no-such-wayland-socket') }), /cannot connect/);
  await assert.rejects(connectWayland({ env: { WAYLAND_DISPLAY: 'x' } }), /no compositor socket/);
});
