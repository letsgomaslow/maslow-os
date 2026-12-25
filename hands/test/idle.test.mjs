import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { waitIdle, trackNetwork, domProbeExpression, waitFor, textOnPage } from '../lib/cdp/idle.mjs';

function fakeSession() {
  const listeners = new Map();
  const sent = [];
  return {
    sent,
    send(method, params) {
      sent.push({ method, params });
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
}

/** Fake time: `sleep` advances the clock and runs any scheduled page events that fall due. */
function fakeTime(start = 10_000) {
  let now = start;
  const due = [];
  return {
    clock: { now: () => now },
    at(t, fn) {
      due.push({ t, fn });
    },
    async sleep(ms) {
      now += ms;
      for (const d of due.filter((x) => x.t <= now)) {
        due.splice(due.indexOf(d), 1);
        d.fn();
      }
    },
  };
}

const quietDom = async () => ({ since: 10_000, busy: false });

test('a quiet page settles after quietMs', async () => {
  const s = fakeSession();
  const t = fakeTime();
  const r = await waitIdle(s, { clock: t.clock, sleep: t.sleep, evaluate: quietDom });
  assert.equal(r.idle, true);
  assert.ok(r.waitedMs >= 500 && r.waitedMs <= 600, String(r.waitedMs));
  assert.ok(s.sent.some((m) => m.method === 'Network.enable' && m.params.maxTotalBufferSize === 1048576));
});

test('an in-flight XHR holds idle until it finishes, then quietMs more', async () => {
  const s = fakeSession();
  const t = fakeTime();
  await trackNetwork(s, { clock: t.clock });
  s.emit('Network.requestWillBeSent', { requestId: 'a', type: 'XHR', request: { url: 'http://127.0.0.1:8765/web/dataset/call_kw' } });
  t.at(12_000, () => s.emit('Network.loadingFinished', { requestId: 'a' }));
  const r = await waitIdle(s, { clock: t.clock, sleep: t.sleep, evaluate: quietDom });
  assert.equal(r.idle, true);
  assert.ok(t.clock.now() >= 12_500, String(t.clock.now()));
});

test('long-poll and WebSocket traffic is not counted', async () => {
  const s = fakeSession();
  const t = fakeTime();
  await trackNetwork(s, { clock: t.clock });
  s.emit('Network.requestWillBeSent', { requestId: 'ws', type: 'WebSocket', request: { url: 'ws://h/websocket' } });
  s.emit('Network.requestWillBeSent', { requestId: 'lp', type: 'XHR', request: { url: 'http://h/longpolling/poll' } });
  t.clock.now(); // tracker started at 10_000
  const r = await waitIdle(s, { clock: t.clock, sleep: t.sleep, evaluate: quietDom });
  assert.equal(r.idle, true);
  assert.ok(r.waitedMs < 1000);
});

test('a busy marker or DOM churn runs to the cap and reports not idle', async () => {
  for (const evaluate of [async () => ({ since: 10_000, busy: true }), async () => ({ since: 0, busy: false }), async () => { throw new Error('no context'); }]) {
    const s = fakeSession();
    const t = fakeTime();
    const r = await waitIdle(s, { clock: t.clock, sleep: t.sleep, evaluate, capMs: 8000 });
    assert.deepEqual([r.idle, r.reason], [false, 'cap']);
    assert.ok(r.waitedMs >= 8000 && r.waitedMs < 8200, String(r.waitedMs));
  }
});

test('a failed request also ends in-flight', async () => {
  const s = fakeSession();
  const t = fakeTime();
  const net = await trackNetwork(s, { clock: t.clock });
  s.emit('Network.requestWillBeSent', { requestId: 'b', type: 'Fetch', request: { url: 'https://x/y' } });
  assert.equal(net.inflight(), 1);
  s.emit('Network.loadingFailed', { requestId: 'b' });
  assert.equal(net.inflight(), 0);
  net.close();
});

test('the DOM probe installs one observer and finds busy selectors', () => {
  let observers = 0;
  let found = false;
  const ctx = {
    Date,
    document: { querySelector: (s) => (s === '.o_blockUI' && found ? {} : s === 'bad[' ? (() => { throw new Error('syntax'); })() : null) },
    MutationObserver: class { constructor() { observers += 1; } observe() {} },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const expr = domProbeExpression(['bad[', '.o_blockUI', 42]);
  let r = vm.runInContext(expr, ctx);
  assert.equal(r.busy, false);
  found = true;
  r = vm.runInContext(expr, ctx);
  assert.equal(r.busy, true);
  assert.equal(observers, 1);
});

test('an aborted run stops waiting at once instead of at the cap', async () => {
  const s = fakeSession();
  const t = fakeTime();
  const ac = new AbortController();
  t.at(10_300, () => ac.abort());
  const r = await waitIdle(s, { clock: t.clock, sleep: t.sleep, evaluate: async () => ({ since: 0, busy: true }), signal: ac.signal });
  assert.equal(r.reason, 'aborted');
  assert.ok(r.waitedMs < 1000, String(r.waitedMs));
});

// ---------------------------------------------------------------- wait (WAVE3 §1.5)

test('waitFor: until text re-reads every 500 ms and stops when the words show; no input is sent', async () => {
  const t = fakeTime();
  const s = fakeSession();
  let reads = 0;
  const read = async () => {
    reads++;
    return reads < 4 ? { text: 'Loading…', elements: [] } : { text: 'Your export is READY to download', elements: [] };
  };
  const r = await waitFor(s, { seconds: 10, until: 'text', text: 'ready  to download' }, { read, clock: t.clock, sleep: t.sleep });
  assert.deepEqual(r, { met: true, waitedMs: 1500 });
  assert.equal(reads, 4);
  assert.equal(s.sent.filter((c) => c.method.startsWith('Input.')).length, 0);
});

test('waitFor: until text times out at the seconds; element names count too', async () => {
  const t = fakeTime();
  const r = await waitFor(null, { seconds: 2, until: 'text', text: 'never' }, { read: async () => ({ text: '', elements: [] }), clock: t.clock, sleep: t.sleep });
  assert.deepEqual(r, { met: false, waitedMs: 2000, reason: 'timeout' });
  assert.equal(textOnPage({ text: '', elements: [[1, 'button', 'Download PDF', {}]] }, 'download pdf'), true);
  assert.equal(textOnPage(null, 'x'), false);
  assert.equal(textOnPage({ text: 'x' }, ''), false);
  await assert.rejects(waitFor(null, { seconds: 1, until: 'text', text: 'x' }, { clock: t.clock, sleep: t.sleep }), /needs read/);
});

test('waitFor: until idle uses waitIdle capped at the seconds; plain wait sleeps the seconds out', async () => {
  const t = fakeTime();
  const caps = [];
  const r = await waitFor(null, { seconds: 7, until: 'idle' }, { idle: async (o) => (caps.push(o.capMs), { idle: false, reason: 'cap' }), clock: t.clock, sleep: t.sleep });
  assert.deepEqual(caps, [7000]);
  assert.equal(r.met, false);
  assert.equal(r.reason, 'timeout');
  const plain = await waitFor(null, { seconds: 3 }, { clock: t.clock, sleep: t.sleep });
  assert.deepEqual(plain, { met: true, waitedMs: 3000 });
  const ac = new AbortController();
  ac.abort();
  assert.equal((await waitFor(null, { seconds: 3 }, { clock: t.clock, sleep: t.sleep, signal: ac.signal })).reason, 'aborted');
});
