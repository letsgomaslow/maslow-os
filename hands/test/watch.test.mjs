import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { watchPointer, WATCH_SOURCE, WATCH_WORLD, BINDING } from '../lib/cdp/watch.mjs';
import { VISITOR_IDLE_S } from '../lib/protocol.mjs';

/**
 * A fake page: the isolated-world script runs in a vm context whose binding
 * forwards to the fake session as Runtime.bindingCalled, like Chrome does.
 * `pointerdown(isTrusted)` plays an event through the page's listeners.
 */
function harness(start = 1_000_000) {
  let now = start;
  const timers = [];
  const listeners = new Map();
  const sent = [];
  const session = {
    sent,
    send(method, params) {
      sent.push({ method, params });
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return Promise.resolve({ identifier: 'S1' });
      return Promise.resolve({});
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev).delete(fn);
    },
    emit(ev, p) {
      for (const fn of listeners.get(ev) ?? []) fn(p);
    },
  };
  const pageListeners = [];
  const page = {
    performance: { timeOrigin: start, now: () => now - start },
    addEventListener: (type, fn, o) => pageListeners.push({ type, fn, o }),
    [BINDING]: (payload) => session.emit('Runtime.bindingCalled', { name: BINDING, payload, executionContextId: 9 }),
  };
  page.globalThis = page;
  vm.createContext(page);
  return {
    session,
    page,
    pageListeners,
    clock: { now: () => now },
    setTimeout: (fn, ms) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => {
      if (t) t.live = false;
    },
    evaluate: async (expr) => vm.runInContext(expr, page),
    pointerdown(isTrusted) {
      for (const l of pageListeners) if (l.type === 'pointerdown') l.fn({ isTrusted, timeStamp: now - start, pointerType: 'touch' });
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = next.at;
        next.live = false;
        next.fn();
      }
      now = end;
    },
  };
}

async function watch(h, extra = {}) {
  const touches = [];
  let idle = 0;
  const w = await watchPointer(h.session, (t) => touches.push(t), {
    clock: h.clock, setTimeout: h.setTimeout, clearTimeout: h.clearTimeout, evaluate: h.evaluate,
    onIdle: () => { idle += 1; }, ...extra,
  });
  return { w, touches, idle: () => idle };
}

test('installs a binding only the Hands world can call, and the listener on new documents', async () => {
  const h = harness();
  await watch(h);
  assert.deepEqual(h.session.sent.find((m) => m.method === 'Runtime.addBinding').params, { name: BINDING, executionContextName: WATCH_WORLD });
  const add = h.session.sent.find((m) => m.method === 'Page.addScriptToEvaluateOnNewDocument').params;
  assert.equal(add.worldName, WATCH_WORLD);
  assert.equal(add.source, WATCH_SOURCE);
  assert.equal(h.pageListeners.filter((l) => l.type === 'pointerdown').length, 1);
  assert.equal(h.pageListeners[0].o.capture, true);
  // installing twice in one document adds no second listener
  await h.evaluate(WATCH_SOURCE);
  assert.equal(h.pageListeners.length, 1);
});

test('a trusted human pointerdown counts', async () => {
  const h = harness();
  const { w, touches } = await watch(h);
  h.advance(1000);
  h.pointerdown(true);
  assert.equal(touches.length, 1);
  assert.equal(touches[0].pointerType, 'touch');
  assert.equal(w.lastTouchAt(), h.clock.now());
  assert.equal(w.freshTouch(), true);
  h.advance(61_000);
  assert.equal(w.freshTouch(), false);
});

test('synthetic pointerdown every 5 s does not count; idle reset still fires at 90 s', async () => {
  const h = harness();
  const { w, touches, idle } = await watch(h);
  for (let s = 5; s < 90; s += 5) {
    h.advance(5000);
    h.pointerdown(false); // page script's dispatchEvent: isTrusted false
  }
  assert.equal(touches.length, 0);
  assert.equal(idle(), 0);
  h.advance(5000); // t = 90 s
  assert.equal(idle(), 1);
  assert.equal(w.count(), 0);
  assert.equal(w.freshTouch(), false);
});

test('Hands\' own CDP input (trusted, inside a dispatch window) does not count', async () => {
  const h = harness();
  const windows = [];
  const isOwnInput = (t) => windows.some(([a, b]) => t >= a - 250 && t <= b + 250);
  const { touches, idle } = await watch(h, { isOwnInput });
  for (let s = 10; s < 90; s += 10) {
    h.advance(10_000);
    windows.push([h.clock.now(), h.clock.now() + 50]);
    h.pointerdown(true);
  }
  assert.equal(touches.length, 0);
  h.advance(10_000);
  assert.equal(idle(), 1);
});

test('a human touch re-arms the idle reset', async () => {
  const h = harness();
  const { idle } = await watch(h);
  h.advance(80_000);
  h.pointerdown(true);
  h.advance(80_000);
  assert.equal(idle(), 0);
  h.advance(10_000);
  assert.equal(idle(), 1);
});

test('forged or malformed binding payloads are ignored', async () => {
  const h = harness();
  const { touches } = await watch(h);
  for (const payload of ['{', JSON.stringify({ trusted: false, t: 1 }), JSON.stringify({ trusted: true }), 'x'.repeat(600)]) {
    h.session.emit('Runtime.bindingCalled', { name: BINDING, payload });
  }
  h.session.emit('Runtime.bindingCalled', { name: 'other', payload: JSON.stringify({ trusted: true, t: 1 }) });
  assert.equal(touches.length, 0);
});

test('a flood of reports is capped per second', async () => {
  const h = harness();
  const { touches } = await watch(h);
  for (let k = 0; k < 100; k++) h.pointerdown(true);
  assert.ok(touches.length <= 20, String(touches.length));
});

test('close removes the binding, the script and the timer', async () => {
  const h = harness();
  const { w, touches, idle } = await watch(h);
  await w.close();
  assert.ok(h.session.sent.some((m) => m.method === 'Runtime.removeBinding'));
  assert.ok(h.session.sent.some((m) => m.method === 'Page.removeScriptToEvaluateOnNewDocument' && m.params.identifier === 'S1'));
  h.pointerdown(true);
  h.advance(VISITOR_IDLE_S * 1000 * 2);
  assert.equal(touches.length, 0);
  assert.equal(idle(), 0);
});

test('overlay and voice activity re-arm the idle reset; only an overlay tap counts as presence', async () => {
  const h = harness();
  const { w, idle } = await watch(h);
  h.advance(80_000);
  w.activity(); // a voice answer
  assert.equal(w.freshTouch(), false, 'voice proves no one is at the screen');
  h.advance(80_000);
  assert.equal(idle(), 0);
  w.activity({ presence: true }); // Allow tapped on the overlay
  assert.equal(w.freshTouch(), true);
  h.advance(89_000);
  assert.equal(idle(), 0);
  h.advance(1000);
  assert.equal(idle(), 1);
});

test('a failed setup leaves no listener behind', async () => {
  const h = harness();
  let n = 0;
  const on = h.session.on;
  h.session.on = (ev, fn) => {
    n += 1;
    const off = on(ev, fn);
    return () => { n -= 1; off(); };
  };
  const send = h.session.send;
  h.session.send = (m, p) => (m === 'Page.addScriptToEvaluateOnNewDocument' ? Promise.reject(new Error('gone')) : send(m, p));
  await assert.rejects(watch(h), /gone/);
  assert.equal(n, 0);
});
