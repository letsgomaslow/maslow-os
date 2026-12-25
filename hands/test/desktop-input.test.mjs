// Desktop input with fakes only: a fake Wayland connection, fake Hyprland
// reads and dispatches, a fake clock and a fake wtype. Nothing is injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  monitorRects, layoutBox, monitorAt, toMotion, toMonitorLocal, interpolatePath,
  createDesktopInput, calibrate, inInjectGuard, personMovedPointer,
  calibrationPath, saveCalibration, loadCalibration, DEFAULT_INJECT_GUARD_MS,
} from '../lib/desktop/input.mjs';
import { MANAGER_IFACE, BTN } from '../lib/desktop/vpointer.mjs';

const A = '0xabc123';

// eDP-1: the NYC panel (1920x1080, transform 3, scale 2 -> 540x960 logical)
// DP-1:  2560x1440 at scale 1.25 left of it, higher up (negative origin)
// HDMI-A-1: 1920x1080 at scale 1 to the right
const MONITORS = [
  { name: 'eDP-1', width: 1920, height: 1080, scale: 2, transform: 3, x: 0, y: 0 },
  { name: 'DP-1', width: 2560, height: 1440, scale: 1.25, transform: 0, x: -2048, y: -200 },
  { name: 'HDMI-A-1', width: 1920, height: 1080, scale: 1, transform: 0, x: 540, y: 0 },
  { name: 'OFF-1', width: 800, height: 600, scale: 1, transform: 0, x: 9000, y: 0, disabled: true },
];

function fakeClock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms) => { t += ms; }, advance: (ms) => { t += ms; } };
}

/** A fake Wayland connection that records requests per object id. */
function fakeWayland({ hasManager = true } = {}) {
  let next = 2;
  const sent = [];
  return {
    sent,
    has: (i) => (i === MANAGER_IFACE && hasManager ? 2 : 0),
    bind: () => next++,
    newId: () => next++,
    request: (id, opcode, args) => sent.push({ id, opcode, args }),
    roundtrip: async () => {},
    close() { this.closed = true; },
  };
}

/**
 * Fake Hyprland: records dispatches; `cursorpos` follows the last
 * motion_absolute using `mapping` ('layout' or 'output' semantics), or the
 * last cursor_move.
 */
function fakeHypr(wl, { mapping = 'layout', active = A, monitors = MONITORS } = {}) {
  const dispatched = [];
  let pos = { x: 270, y: 480 };
  const rects = monitorRects(monitors);
  const box = layoutBox(rects);
  const hypr = {
    dispatched,
    setPos: (p) => { pos = p; },
    async read(cmd) {
      if (cmd === 'cursorpos') {
        const mo = wl?.sent.filter((s) => s.opcode === 1 && s.args.length === 5).at(-1);
        const mv = dispatched.filter((d) => d.kind === 'cursor_move').at(-1);
        if (mv && (!mo || mv.seq > mo.seq)) return { x: mv.args.x, y: mv.args.y };
        if (!mo) return pos;
        const [, [, x], [, y], [, w], [, h]] = mo.args;
        if (mapping === 'layout') return { x: Math.round(box.x + (x / w) * box.w), y: Math.round(box.y + (y / h) * box.h) };
        // 'output': the compositor maps the extent onto the monitor the cursor is on now
        const m = monitorAt(rects, pos) ?? rects[0];
        return { x: Math.round(m.x + (x / w) * m.w), y: Math.round(m.y + (y / h) * m.h) };
      }
      if (cmd === 'activewindow') return { address: active };
      if (cmd === 'monitors') return monitors;
      throw new Error(`not allowed ${cmd}`);
    },
    async dispatch(kind, args) {
      dispatched.push({ kind, args, seq: (wl?.sent.length ?? 0) + dispatched.length * 0.001 });
    },
  };
  // give wl requests a seq too, so cursorpos knows which came last
  if (wl) {
    const orig = wl.request;
    wl.request = (id, opcode, args) => { orig(id, opcode, args); wl.sent.at(-1).seq = wl.sent.length; };
  }
  return hypr;
}

function fakeSpawn(code = 0) {
  const calls = [];
  const spawn = (bin, argv, opts) => {
    const c = new EventEmitter();
    let input = '';
    c.stdin = { on() {}, end: (t) => { input += t; setImmediate(() => c.emit('close', code)); } };
    c.kill = () => {};
    calls.push({ bin, argv, opts, get input() { return input; } });
    return c;
  };
  return { spawn, calls };
}

async function make(over = {}) {
  const wl = over.wl ?? fakeWayland();
  const hypr = over.hypr ?? fakeHypr(wl);
  const clock = over.clock ?? fakeClock();
  const sp = over.sp ?? fakeSpawn();
  const input = await createDesktopInput({ backend: 'auto', hypr, layout: MONITORS, clock, spawn: sp.spawn, wayland: wl, env: {}, ...over.opts });
  return { input, wl, hypr, clock, sp };
}

const ptrOps = (wl) => wl.sent.filter((s) => s.id === 3).map((s) => s.opcode);

// ---------------------------------------------------------------- coordinates

test('monitorRects: rotation swaps axes, scale divides, disabled dropped', () => {
  const r = monitorRects(MONITORS);
  assert.deepEqual(r.map(({ name, x, y, w, h }) => [name, x, y, w, h]), [
    ['eDP-1', 0, 0, 540, 960],
    ['DP-1', -2048, -200, 2048, 1152],
    ['HDMI-A-1', 540, 0, 1920, 1080],
  ]);
  assert.deepEqual(layoutBox(r), { x: -2048, y: -200, w: 4508, h: 1280 });
  assert.equal(monitorAt(r, { x: -1, y: -150 }).name, 'DP-1');
  assert.equal(monitorAt(r, { x: 539, y: 959 }).name, 'eDP-1');
  assert.equal(monitorAt(r, { x: 540, y: 959 }).name, 'HDMI-A-1');
  assert.equal(monitorAt(r, { x: 100, y: 1000 }), null, 'below the panel, left of HDMI: no monitor');
  assert.equal(layoutBox([]), null);
});

test('toMotion: layout and output extents, sub-pixel, negative origin', () => {
  const r = monitorRects(MONITORS);
  // layout: relative to the union box, x8
  assert.deepEqual(toMotion({ x: 0, y: 0 }, r, 'layout'), { x: 2048 * 8, y: 200 * 8, w: 4508 * 8, h: 1280 * 8, monitor: 'eDP-1' });
  assert.deepEqual(toMotion({ x: -2048, y: -200 }, r, 'layout'), { x: 0, y: 0, w: 4508 * 8, h: 1280 * 8, monitor: 'DP-1' });
  // output: relative to the monitor under the point
  assert.deepEqual(toMotion({ x: 600, y: 10 }, r, 'output'), { x: 60 * 8, y: 80, w: 1920 * 8, h: 1080 * 8, monitor: 'HDMI-A-1' });
  assert.deepEqual(toMotion({ x: -1024, y: 376 }, r, 'output'), { x: 1024 * 8, y: 576 * 8, w: 2048 * 8, h: 1152 * 8, monitor: 'DP-1' });
  assert.throws(() => toMotion({ x: 100, y: 1000 }, r), (e) => e.code === 'NO_TARGET');
  assert.deepEqual(toMonitorLocal({ x: 600, y: 10 }, r), { monitor: 'HDMI-A-1', x: 60, y: 10 });
  assert.equal(toMonitorLocal({ x: 100, y: 5000 }, r), null);
});

test('interpolatePath: steps of at most 12 px, ends exactly on each point', () => {
  const p = interpolatePath([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 5 }]);
  assert.equal(p.length, 9 + 1);
  assert.deepEqual(p.at(-1), { x: 100, y: 5 });
  assert.deepEqual(p[8], { x: 100, y: 0 });
  for (let i = 1; i < p.length; i++) assert.ok(Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y) <= 12.5);
});

// ---------------------------------------------------------------- backends

test('auto picks vpointer when the compositor offers it; keys-only when nothing does', async () => {
  const { input } = await make();
  assert.equal(input.backend, 'vpointer');
  assert.deepEqual(input.caps, { pointer: true, keys: true, text: true });

  const wl = fakeWayland({ hasManager: false });
  const k = await make({ wl });
  assert.equal(k.input.backend, 'keys-only');
  assert.equal(k.input.caps.pointer, false);
  assert.ok(k.input.notes().some((n) => /vpointer/.test(n)));
  assert.ok(k.input.notes().some((n) => /desktop profile only/.test(n)), 'ydotool is never tried on a kiosk');
  await assert.rejects(k.input.clickAt({ x: 10, y: 10 }), (e) => e.code === 'NOT_ALLOWED');
  assert.ok(wl.closed, 'the unused connection is closed');
});

test('auto falls back to ydotool on the desktop profile when it is usable', async () => {
  const execs = [];
  const execFile = (bin, argv, opts, cb) => { execs.push([bin, ...argv, opts.env.YDOTOOL_SOCKET]); cb(null, ''); };
  const none = await make({ wl: fakeWayland({ hasManager: false }), opts: { profile: 'desktop', execFile, detectYdotool: async () => ({ ok: false, reason: 'ydotoold is not running (no socket)' }) } });
  assert.equal(none.input.backend, 'keys-only');
  assert.ok(none.input.notes().some((n) => /ydotoold is not running/.test(n)));

  const k = await make({ wl: fakeWayland({ hasManager: false }), opts: { profile: 'desktop', execFile, detectYdotool: async () => ({ ok: true, socket: '/run/user/1000/.ydotool_socket' }) } });
  assert.equal(k.input.backend, 'ydotool');
  k.hypr.setPos({ x: 100, y: 200 }); // the fake does not model ydotool's motion: where it lands
  await k.input.clickAt({ x: 100, y: 200 });
  assert.deepEqual(execs, [
    ['ydotool', 'mousemove', '--absolute', '-x', '2148', '-y', '400', '/run/user/1000/.ydotool_socket'],
    ['ydotool', 'click', '0x40', '/run/user/1000/.ydotool_socket'],
    ['ydotool', 'click', '0x80', '/run/user/1000/.ydotool_socket'],
  ]);
  // never on a kiosk, even when it is there
  const kiosk = await make({ wl: fakeWayland({ hasManager: false }), opts: { profile: 'kiosk', execFile, detectYdotool: async () => ({ ok: true, socket: '/s' }) } });
  assert.equal(kiosk.input.backend, 'keys-only');
});

test('explicit backend that is not available throws', async () => {
  await assert.rejects(make({ wl: fakeWayland({ hasManager: false }), opts: { backend: 'vpointer' } }), (e) => e.code === 'NOT_ALLOWED');
  await assert.rejects(make({ opts: { backend: 'ydotool' } }), (e) => e.code === 'NOT_ALLOWED');
  await assert.rejects(make({ opts: { backend: 'portal' } }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(createDesktopInput({ hypr: {} }), /needs hypr/);
});

test('a failed vpointer calibration this boot skips it', async () => {
  const k = await make({ opts: { calibration: { ok: false, mode: 'layout', backend: 'vpointer' } } });
  assert.equal(k.input.backend, 'keys-only');
});

// ---------------------------------------------------------------- pointer

test('clickAt: move, frame, then press/release with frames; expectedCursor set', async () => {
  const { input, wl } = await make();
  const p = await input.clickAt({ x: 100, y: 200 });
  assert.deepEqual(p, { x: 100, y: 200 });
  assert.deepEqual(ptrOps(wl), [1, 4, 2, 4, 2, 4]);
  const btn = wl.sent.filter((s) => s.id === 3 && s.opcode === 2).map((s) => [s.args[1][1], s.args[2][1]]);
  assert.deepEqual(btn, [[BTN.left, 1], [BTN.left, 0]]);
  assert.deepEqual(input.expectedCursor(), { x: 100, y: 200 });
  const mo = wl.sent.find((s) => s.opcode === 1).args.map((a) => a[1]);
  assert.deepEqual(mo.slice(1), [(100 + 2048) * 8, (200 + 200) * 8, 4508 * 8, 1280 * 8]);
});

test('clickAt: right and double click; bad args refused before any input', async () => {
  const { input, wl } = await make();
  await input.clickAt({ x: 10, y: 10 }, { button: 'right', count: 2 });
  const btn = wl.sent.filter((s) => s.opcode === 2).map((s) => [s.args[1][1], s.args[2][1]]);
  assert.deepEqual(btn, [[BTN.right, 1], [BTN.right, 0], [BTN.right, 1], [BTN.right, 0]]);
  const before = wl.sent.length;
  await assert.rejects(input.clickAt({ x: 10, y: 10 }, { button: 'back' }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.clickAt({ x: 10, y: 10 }, { count: 3 }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.clickAt({ x: NaN, y: 10 }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.clickAt({ x: 100, y: 5000 }), (e) => e.code === 'NO_TARGET');
  assert.equal(wl.sent.length, before);
});

test('checkPoint runs after the move and before the press; a refusal sends no button', async () => {
  const seen = [];
  let allow = true;
  const { input, wl } = await make({ opts: { checkPoint: async (pt, o) => { seen.push([pt, o.kind]); return allow ? { ok: true } : { ok: false, reason: 'layer' }; } } });
  await input.clickAt({ x: 50, y: 60 });
  assert.deepEqual(seen, [[{ x: 50, y: 60 }, 'click']]);
  allow = false;
  const before = wl.sent.filter((s) => s.opcode === 2).length;
  await assert.rejects(input.clickAt({ x: 50, y: 60 }), (e) => e.code === 'COVERED' && /layer/.test(e.message));
  assert.equal(wl.sent.filter((s) => s.opcode === 2).length, before, 'no button event');
});

test('no injection at all while a card is open', async () => {
  let open = true;
  const { input, wl, hypr, sp } = await make({ opts: { isBlocked: () => open } });
  await assert.rejects(input.clickAt({ x: 1, y: 1 }), /card is open/);
  await assert.rejects(input.key('ctrl+z', { window: A }), /card is open/);
  await assert.rejects(input.type('hi', { window: A }), /card is open/);
  await assert.rejects(input.drag([{ x: 1, y: 1 }, { x: 5, y: 5 }]), /card is open/);
  assert.equal(wl.sent.filter((s) => s.id === 3).length, 0);
  assert.equal(hypr.dispatched.length, 0);
  assert.equal(sp.calls.length, 0);
  open = false;
  await input.clickAt({ x: 1, y: 1 });
});

test('drag: press at the first point, interpolated moves, release at the last; release even on failure', async () => {
  const { input, wl } = await make();
  const end = await input.drag([[10, 10], [100, 10], [100, 50]]);
  assert.deepEqual(end, { x: 100, y: 50 });
  const ops = ptrOps(wl);
  assert.equal(ops.filter((o) => o === 2).length, 2);
  const firstPress = ops.indexOf(2);
  const lastRelease = ops.lastIndexOf(2);
  const movesBetween = ops.slice(firstPress, lastRelease).filter((o) => o === 1).length;
  assert.equal(movesBetween, interpolatePath([{ x: 10, y: 10 }, { x: 100, y: 10 }, { x: 100, y: 50 }]).length);
  assert.deepEqual(input.expectedCursor(), { x: 100, y: 50 });

  // a refused end point still releases the button
  let n = 0;
  const f = await make({ opts: { checkPoint: () => (++n === 1 ? { ok: true } : { ok: false, reason: 'covered' }) } });
  await assert.rejects(f.input.drag([[10, 10], [30, 10]]), (e) => e.code === 'COVERED');
  const b = f.wl.sent.filter((s) => s.opcode === 2).map((s) => s.args[2][1]);
  assert.deepEqual(b, [1, 0]);
  await assert.rejects(input.drag([[1, 1]]), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.drag(Array.from({ length: 51 }, (_, i) => [i, i])), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.drag([[10, 10], [10, 5000]]), (e) => e.code === 'NO_TARGET');
});

test('scrollAt: wheel source, discrete clicks, frame; limits', async () => {
  const { input, wl } = await make();
  await input.scrollAt({ x: 20, y: 30 }, { dy: 3 });
  const ops = ptrOps(wl);
  assert.deepEqual(ops, [1, 4, 5, 7, 4]);
  const disc = wl.sent.find((s) => s.opcode === 7).args.map((a) => a[1]);
  assert.deepEqual(disc.slice(1), [0, 45, 3]);
  await assert.rejects(input.scrollAt({ x: 20, y: 30 }, { dy: 11 }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.scrollAt({ x: 20, y: 30 }, {}), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.scrollAt({ x: 20, y: 30 }, { dx: 1.5 }), (e) => e.code === 'INVALID_REQUEST');
});

// ---------------------------------------------------------------- keys and text

test('key: send_key_state down then up to the window address; super refused', async () => {
  const { input, hypr } = await make();
  await input.key('ctrl+z', { window: '0xABC123' });
  assert.deepEqual(hypr.dispatched.map((d) => [d.kind, d.args]), [
    ['send_key_state', { address: A, mods: ['ctrl'], key: 'z', state: 'down' }],
    ['send_key_state', { address: A, mods: ['ctrl'], key: 'z', state: 'up' }],
  ]);
  await assert.rejects(input.key('super+l', { window: A }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.key('ctrl+z', {}), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.key('ctrl+z', { window: 'address:0x1' }), (e) => e.code === 'INVALID_REQUEST');
  assert.equal(hypr.dispatched.length, 2);
});

test('key works on the keys-only backend too', async () => {
  const wl = fakeWayland({ hasManager: false });
  const k = await make({ wl, hypr: fakeHypr(null) });
  await k.input.key('F2', { window: A });
  assert.equal(k.hypr.dispatched.length, 2);
});

test('type: focus, check activewindow, then wtype with the text on stdin only', async () => {
  const { input, hypr, sp } = await make();
  await input.type('Hello, world', { window: A });
  assert.deepEqual(hypr.dispatched.map((d) => d.kind), ['focus_window']);
  assert.equal(sp.calls.length, 1);
  assert.equal(sp.calls[0].bin, 'wtype');
  assert.deepEqual(sp.calls[0].argv, ['-']);
  assert.equal(sp.calls[0].input, 'Hello, world');
  assert.ok(!JSON.stringify(sp.calls[0].argv).includes('Hello'));
});

test('type: refused when the window does not take focus, or the text is bad', async () => {
  const wl = fakeWayland();
  const hypr = fakeHypr(wl, { active: '0xdead' });
  const { input, sp } = await make({ wl, hypr });
  await assert.rejects(input.type('hi', { window: A }), (e) => e.code === 'TARGET_CHANGED');
  assert.equal(sp.calls.length, 0);
  await assert.rejects(input.type('line\nbreak', { window: A }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.type('x'.repeat(501), { window: A }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(input.type('', { window: A }), (e) => e.code === 'INVALID_REQUEST');
});

// ---------------------------------------------------------------- guards

test('inject guard: injecting() during an act, presses within 300 ms after are ignored', async () => {
  const clock = fakeClock();
  let release;
  const gate = new Promise((r) => { release = r; });
  const { input } = await make({ clock, opts: { checkPoint: async () => { await gate; return { ok: true }; } } });
  assert.equal(input.injecting(), false);
  assert.equal(inInjectGuard(input, clock.now()), false, 'nothing injected yet');
  const p = input.clickAt({ x: 5, y: 5 });
  await new Promise((r) => setImmediate(r));
  assert.equal(input.injecting(), true);
  assert.equal(inInjectGuard(input, clock.now()), true, 'in flight');
  release();
  await p;
  assert.equal(input.injecting(), false);
  const end = input.lastInjectAt();
  assert.equal(end, clock.now());
  assert.equal(inInjectGuard(input, end + 1), true);
  assert.equal(inInjectGuard(input, end + DEFAULT_INJECT_GUARD_MS - 1), true);
  assert.equal(inInjectGuard(input, end + DEFAULT_INJECT_GUARD_MS), false);
  assert.equal(inInjectGuard(input, end + 5000), false);
  assert.equal(inInjectGuard(input, end + 400, 500), true, 'guard length is a parameter');
  assert.equal(inInjectGuard(null, end), false);
});

test('injections are serialised: a second act waits for the first', async () => {
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  const { input } = await make({ opts: { checkPoint: async (pt) => { order.push(`check ${pt.x}`); if (first) { first = false; await gate; } return { ok: true }; } } });
  const a = input.clickAt({ x: 1, y: 1 }).then(() => order.push('a done'));
  const b = input.clickAt({ x: 2, y: 2 }).then(() => order.push('b done'));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['check 1']);
  release();
  await Promise.all([a, b]);
  assert.deepEqual(order, ['check 1', 'a done', 'check 2', 'b done']);
});

test('personMovedPointer: more than 2 px from where Hands put it, only when idle', async () => {
  const { input } = await make();
  assert.equal(personMovedPointer(input, { x: 0, y: 0 }), false, 'Hands has not moved it yet');
  await input.clickAt({ x: 100, y: 100 });
  assert.equal(personMovedPointer(input, { x: 101, y: 101 }), false);
  assert.equal(personMovedPointer(input, { x: 103, y: 100 }), true);
  assert.equal(personMovedPointer(input, null), false);
});

// ---------------------------------------------------------------- calibration

test('calibrate: layout semantics pass at 0 px on every monitor, cursor put back', async () => {
  const wl = fakeWayland();
  const hypr = fakeHypr(wl, { mapping: 'layout' });
  const { input } = await make({ wl, hypr });
  let saved = null;
  const r = await calibrate(input, { hypr, monitors: MONITORS, sleep: async () => {}, save: (x) => { saved = x; } });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'layout');
  assert.equal(r.errorPx, 0);
  assert.deepEqual(r.monitors.map((m) => m.name), ['eDP-1', 'DP-1', 'HDMI-A-1']);
  assert.equal(saved, r);
  assert.deepEqual(input.expectedCursor(), { x: 270, y: 480 }, 'moved back to where it was');
  assert.equal(input.mode(), 'layout');
});

test('calibrate: per-output motion on several monitors fails without warp; the pointer is disabled', async () => {
  const wl = fakeWayland();
  const hypr = fakeHypr(wl, { mapping: 'output', monitors: [MONITORS[0]] });
  const { input } = await make({ wl, hypr, opts: { layout: [MONITORS[0]] } });
  // one monitor: layout and output are the same box, so layout passes
  const one = await calibrate(input, { hypr, monitors: [MONITORS[0]], sleep: async () => {} });
  assert.equal(one.ok, true);

  const wl2 = fakeWayland();
  const hypr2 = fakeHypr(wl2, { mapping: 'output' });
  hypr2.setPos({ x: 600, y: 10 }); // the cursor sits on HDMI-A-1
  const k = await make({ wl: wl2, hypr: hypr2 });
  const r = await calibrate(k.input, { hypr: hypr2, monitors: MONITORS, modes: ['layout', 'output'], sleep: async () => {} });
  // per-output mapping onto the monitor under the cursor cannot reach the others
  assert.equal(r.ok, false);
  assert.ok(r.errorPx > 2);
  assert.equal(k.input.caps.pointer, false, 'pointer disabled after a failed calibration');
  await assert.rejects(k.input.clickAt({ x: 600, y: 10 }), (e) => e.code === 'NOT_ALLOWED');
});

test('calibrate: falls through to warp (Hyprland cursor move) when motion is off', async () => {
  const wl = fakeWayland();
  const hypr = fakeHypr(wl, { mapping: 'output' });
  hypr.setPos({ x: 600, y: 10 });
  const { input } = await make({ wl, hypr });
  const r = await calibrate(input, { hypr, monitors: MONITORS, sleep: async () => {} });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'warp');
  await input.clickAt({ x: -500, y: 100 });
  const mv = hypr.dispatched.filter((d) => d.kind === 'cursor_move').at(-1);
  assert.deepEqual(mv.args, { x: -500, y: 100 });
});

test('calibration file: runtime dir, 0600, round trip', () => {
  const files = new Map();
  const fs = {
    mkdirSync: (p, o) => files.set(`dir:${p}`, o),
    writeFileSync: (p, d, o) => files.set(p, { d, o }),
    renameSync: (a, b) => { files.set(b, files.get(a)); files.delete(a); },
    readFileSync: (p) => { const f = files.get(p); if (!f) throw new Error('ENOENT'); return f.d; },
  };
  const env = { XDG_RUNTIME_DIR: '/run/user/1000' };
  assert.equal(calibrationPath(env), '/run/user/1000/maslow-hands/desktop-calibration.json');
  assert.equal(loadCalibration({ env, fs }), null);
  saveCalibration({ ok: true, mode: 'output', errorPx: 1, backend: 'vpointer', monitors: [] }, { env, fs });
  assert.equal(files.get(calibrationPath(env)).o.mode, 0o600);
  assert.deepEqual(loadCalibration({ env, fs }), { ok: true, mode: 'output', errorPx: 1, backend: 'vpointer', monitors: [] });
});

test('close: the pointer and connection are released', async () => {
  const { input, wl } = await make();
  await input.close();
  assert.ok(wl.closed);
  assert.ok(wl.sent.some((s) => s.id === 3 && s.opcode === 8), 'pointer destroy');
  await assert.rejects(input.clickAt({ x: 1, y: 1 }), (e) => e.code === 'NOT_ALLOWED');
});

// ---------------------------------------------------------------- review 2026-12-21 #8, #18

test('review #8: the pointer is read back before a press; a press where it did not land is refused', async () => {
  // 'output' semantics while the input maps to the layout box: the pointer lands elsewhere
  const wl = fakeWayland();
  const hypr = fakeHypr(wl, { mapping: 'output' });
  const seen = [];
  const { input } = await make({ wl, hypr, opts: { checkPoint: async (pt) => { seen.push(pt); return { ok: true }; } } });
  await assert.rejects(input.clickAt({ x: 100, y: 200 }), (e) => e.code === 'COVERED' && /landed/.test(e.message));
  assert.deepEqual(wl.sent.filter((s) => s.id === 3 && s.opcode === 2), [], 'no button was pressed');
  assert.ok(input.notes().some((n) => /landed/.test(n)));
  await assert.rejects(input.scrollAt({ x: 100, y: 200 }, { dy: 1 }), (e) => e.code === 'COVERED');
  await assert.rejects(input.drag([{ x: 100, y: 200 }, { x: 150, y: 250 }]), (e) => e.code === 'COVERED');
  assert.deepEqual(wl.sent.filter((s) => s.id === 3 && s.opcode === 2), [], 'no drag started either');
  // an unreadable position is refused too (fail closed)
  const h2 = fakeHypr(null);
  const blind = await make({ hypr: { ...h2, read: async (cmd) => (cmd === 'cursorpos' ? null : h2.read(cmd)) } });
  await assert.rejects(blind.input.clickAt({ x: 100, y: 200 }), (e) => e.code === 'COVERED' && /unknown/.test(e.message));
});

test('review #18: a focus warp before typing becomes the expected cursor, not the person\'s move', async () => {
  const wl = fakeWayland();
  const hypr = fakeHypr(wl);
  const { input } = await make({ wl, hypr });
  await input.clickAt({ x: 100, y: 200 });
  assert.deepEqual(input.expectedCursor(), { x: 100, y: 200 });
  // the focus dispatch warps the pointer to the window's middle
  const read = hypr.read;
  hypr.read = async (cmd) => (cmd === 'cursorpos' && hypr.dispatched.at(-1)?.kind === 'focus_window' ? { x: 640, y: 400 } : read(cmd));
  await input.type('hello', { window: A });
  assert.deepEqual(input.expectedCursor(), { x: 640, y: 400 });
});
