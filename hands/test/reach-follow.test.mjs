import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTabFollower, HANDS_START_PAGE } from '../lib/cdp/follow.mjs';

function rig({ allowList = ['https://www.canva.com'], tainted = false, previous = null, attachFails = false } = {}) {
  const listeners = new Map();
  const sent = [];
  const client = {
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev).delete(fn);
    },
    emit(ev, p) {
      for (const fn of listeners.get(ev) ?? []) fn(p);
    },
    send(method, params) {
      sent.push({ method, params });
      return Promise.resolve({});
    },
    listeners,
  };
  let now = 0;
  const clock = { now: () => now };
  const sleeps = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
    now += ms;
    await null;
  };
  const attached = [];
  const rebound = [];
  const follower = createTabFollower({
    client,
    allow: (url) => allowList.includes(new URL(url).origin),
    taint: () => tainted,
    attach: async (id) => {
      if (attachFails) throw new Error('attach failed');
      attached.push(id);
      return { id: `S-${id}` };
    },
    rebind: async (s) => rebound.push(s.id),
    previous,
    clock,
    sleep,
  });
  return { client, sent, follower, attached, rebound, sleeps, advance: (ms) => { now += ms; } };
}

test('follower: an allowed URL is followed: attach, rebind, bring to front, note', async () => {
  const r = rig();
  const v = await r.follower.onNewTarget({ targetId: 'T2', url: 'https://www.canva.com/design/1', openerId: 'T1' });
  assert.equal(v, 'follow');
  assert.deepEqual(r.attached, ['T2']);
  assert.deepEqual(r.rebound, ['S-T2']);
  assert.deepEqual(r.sent.map((c) => c.method), ['Target.activateTarget']);
  assert.deepEqual(r.follower.notes(), ['A new tab opened: https://www.canva.com. You are now on it.']);
  assert.deepEqual(r.follower.notes(), [], 'notes are given once');
});

test('follower: waits for the first URL from targetInfoChanged', async () => {
  const r = rig();
  const p = r.follower.onNewTarget({ targetId: 'T2', url: 'about:blank' });
  await null;
  r.client.emit('Target.targetInfoChanged', { targetInfo: { targetId: 'OTHER', url: 'https://www.canva.com/' } });
  r.client.emit('Target.targetInfoChanged', { targetInfo: { targetId: 'T2', url: 'about:blank' } });
  r.client.emit('Target.targetInfoChanged', { targetInfo: { targetId: 'T2', url: 'https://www.canva.com/x' } });
  assert.equal(await p, 'follow');
});

test('follower: an off-list URL is closed with a note, nothing attached', async () => {
  const r = rig();
  assert.equal(await r.follower.onNewTarget({ targetId: 'T2', url: 'https://tracker.example/x?id=secret' }), 'close');
  assert.deepEqual(r.attached, []);
  assert.deepEqual(r.follower.notes(), ['A new tab tried to open tracker.example; it was closed.']);
  assert.equal(await r.follower.onNewTarget({ targetId: 'T3', url: 'chrome://settings' }), 'close');
  assert.equal(await r.follower.onNewTarget({ targetId: 'T4', url: 'file:///etc/passwd' }), 'close');
  assert.deepEqual(r.attached, []);
});

test('follower: a slow tab times out after waitMs and is closed', async () => {
  const r = rig();
  assert.equal(await r.follower.onNewTarget({ targetId: 'T2', url: '' }), 'close');
  assert.equal(r.sleeps.reduce((a, b) => a + b, 0), 3000);
  assert.deepEqual(r.follower.notes(), ['A new tab opened but did not load in time; it was closed.']);
});

test('follower: taint blocks an allowed origin', async () => {
  const r = rig({ tainted: true });
  assert.equal(await r.follower.onNewTarget({ targetId: 'T2', url: 'https://www.canva.com/' }), 'close');
  assert.deepEqual(r.attached, []);
});

test('follower: the old tab is closed only when it was blank', async () => {
  const blank = rig({ previous: () => ({ targetId: 'T1', url: 'about:blank' }) });
  await blank.follower.onNewTarget({ targetId: 'T2', url: 'https://www.canva.com/' });
  assert.deepEqual(blank.sent.filter((c) => c.method === 'Target.closeTarget').map((c) => c.params.targetId), ['T1']);
  const busy = rig({ previous: () => ({ targetId: 'T1', url: 'https://www.canva.com/home' }) });
  await busy.follower.onNewTarget({ targetId: 'T2', url: 'https://www.canva.com/' });
  assert.equal(busy.sent.filter((c) => c.method === 'Target.closeTarget').length, 0);
  // the packaged Hands browser's own start page (cdp/launch.mjs) is blank too: it is not left behind
  for (const url of ['chrome://newtab/', 'chrome://new-tab-page/', HANDS_START_PAGE]) {
    const start = rig({ previous: () => ({ targetId: 'T1', url }) });
    await start.follower.onNewTarget({ targetId: 'T2', url: 'https://www.canva.com/' });
    assert.deepEqual(start.sent.filter((c) => c.method === 'Target.closeTarget').map((c) => c.params.targetId), ['T1'], url);
  }
});

test('follower: a failed attach rejects (act then ends the run with NEW_TARGET); one follow at a time', async () => {
  const r = rig({ attachFails: true });
  await assert.rejects(r.follower.onNewTarget({ targetId: 'T2', url: 'https://www.canva.com/' }), /attach failed/);
  const s = rig();
  const first = s.follower.onNewTarget({ targetId: 'T2', url: '' });
  assert.equal(await s.follower.onNewTarget({ targetId: 'T3', url: 'https://www.canva.com/' }), 'close');
  s.client.emit('Target.targetInfoChanged', { targetInfo: { targetId: 'T2', url: 'https://www.canva.com/' } });
  assert.equal(await first, 'follow');
  s.follower.close();
  assert.equal(s.client.listeners.get('Target.targetInfoChanged').size, 0);
  assert.throws(() => createTabFollower({ client: s.client }), /needs/);
});
