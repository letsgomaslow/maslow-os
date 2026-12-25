// ORB-HORIZON §4.3 and §12.4 (lane G4): the engine's additions for the orb's result cards, and the
// typed start the orb sends through the overlay's connection (surface 'orb').
//   ui.result.outcome  done | failed | stopped   (which event ended the run)
//   ui.result.steps    run.step when it ended, 0..MAX_STEPS
//   ui.result.writes   never sent: the engine does not count allowed writes
// The engine runs over a real socket in a temp dir with a scripted brain and a fake browser,
// the same way engine.test.mjs does. Nothing real is started.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createEngine } from '../lib/engine.mjs';
import { request, stream } from '../lib/server/socket.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import { uiResultTail, UI_RESULT_OUTCOMES, MAX_STEPS, TYPED_SURFACES } from '../lib/protocol.mjs';

const MOCK = 'http://127.0.0.1:8765';
const settings = (over = {}) => ({
  schemaVersion: 1, enabled: true, mode: 'do',
  allowedSites: [{ origin: MOCK, label: 'mock' }],
  provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
  confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
  revision: 5, updatedAt: '', updatedBy: 'test', ...over,
});

function page() {
  const _index = new Map([[1, { backendNodeId: 11, rect: { x: 10, y: 50, w: 100, h: 40 }, attrs: { tag: 'button', type: 'object', name: 'action_confirm' } }],
    [2, { backendNodeId: 12, rect: { x: 10, y: 100, w: 100, h: 40 }, attrs: { tag: 'a', class: 'nav-link', href: '#' } }]]);
  return {
    url: `${MOCK}/odoo/sales/1`, origin: MOCK, title: 'S1', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false },
    canvas: false, login: false, elements: [[1, 'button', 'Confirm', {}], [2, 'tab', 'Other Info', {}]], _index,
    frame: { targetId: 'T', sessionId: 'S', metrics: { iw: 540, ih: 900, ow: 540, oh: 900, dpr: 2, vx: 0, vy: 0, vs: 1 } },
  };
}

function setup(calls) {
  const root = mkdtempSync(join(tmpdir(), 'hands-orbh-'));
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state'), HOME: root };
  const peer = { value: null };
  const s = settings();
  const engine = createEngine({
    env,
    deps: {
      loadSettings: () => ({ settings: s, error: null, enabled: true, revision: s.revision }),
      router: {
        start: async () => {}, close: async () => {}, touch() {}, state: () => ({ audience: 'public', operator: null, provider: null }),
        providerForRun: async () => createScriptedProvider({ calls }),
      },
      openBrowser: async () => ({
        workspace: 4,
        observe: async () => page(),
        riskInfo: () => ({ appRules: { erp: true, denyPaths: [] }, cdpPort: 9333, backUrl: null }),
        targetRect: () => ({ x: 10, y: 50, w: 100, h: 40 }),
        act: async () => ({ ok: true }),
        checkGate: async () => ({ ok: true }),
        close: async () => {},
      }),
      watchRun: () => ({ close() {} }),
      peerOf: async () => peer.value,
      appendActivity: () => {},
    },
  });
  const path = join(env.MASLOW_HANDS_RUNTIME_DIR, 'hands.sock');
  return { engine, path, peer, done: () => rmSync(root, { recursive: true, force: true }) };
}

const call = (name, args) => ({ name, args });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what) {
  for (let k = 0; k < 600; k++) {
    if (pred()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The overlay's connection (the ui role), as the overlay opens it. */
async function overlay(t) {
  const msgs = [];
  t.peer.value = { pid: 1, exe: '/usr/bin/quickshell' };
  const conn = stream({ op: 'subscribe', run: '*', ui: true }, { path: t.path, onMessage: (m) => msgs.push(m) });
  await until(() => msgs.length > 0, 'the subscribe reply');
  assert.equal(msgs[0].ok, true, JSON.stringify(msgs[0]));
  t.peer.value = null;
  const lastUi = () => msgs.filter((m) => m.type === 'ui').at(-1);
  const reply = (id) => msgs.find((m) => m.id === id && typeof m.ok === 'boolean');
  return { conn, msgs, lastUi, reply };
}

/** What OrbBridge.typedStart sends (Protocol.js typedStart). */
const typedStart = (goal, id) => ({ v: 1, op: 'start', goal, mode: 'do', origin: { by: 'typed', surface: 'orb' }, id });

test('uiResultTail: outcome and steps only for the three ending events, steps clamped', () => {
  assert.deepEqual([...UI_RESULT_OUTCOMES], ['done', 'failed', 'stopped']);
  assert.deepEqual(uiResultTail('done', 3), { outcome: 'done', steps: 3 });
  assert.deepEqual(uiResultTail('failed', 0), { outcome: 'failed', steps: 0 });
  assert.deepEqual(uiResultTail('stopped', 2.4), { outcome: 'stopped', steps: 2 });
  assert.deepEqual(uiResultTail('done', MAX_STEPS + 9), { outcome: 'done', steps: MAX_STEPS });
  assert.deepEqual(uiResultTail('done', -1), { outcome: 'done', steps: 0 });
  assert.deepEqual(uiResultTail('done', NaN), { outcome: 'done', steps: 0 });
  assert.deepEqual(uiResultTail('blocked', 1), {}, 'a blocked run ends with a failed event; blocked itself is never an outcome here');
  assert.deepEqual(uiResultTail('step', 1), {});
  assert.ok(TYPED_SURFACES.includes('orb'), 'the orb is a typed surface');
});

test('a typed start from the overlay connection (surface orb) runs; ui.result says done and the step count', async () => {
  const t = setup([call('click', { i: 2, say: 'Opening Other Info' }), call('done', { say: 'Here it is' })]);
  await t.engine.start();
  try {
    const ui = await overlay(t);
    ui.conn.send(typedStart('open the other info tab', 41));
    await until(() => ui.reply(41), 'the start reply');
    assert.equal(ui.reply(41).ok, true, JSON.stringify(ui.reply(41)));
    assert.match(ui.reply(41).result.run, /^r-[0-9a-f]{8}$/);
    await until(() => ui.lastUi()?.phase === 'done', 'done');
    const r = ui.lastUi().result;
    assert.equal(r.ok, true);
    assert.equal(typeof r.say, 'string');
    assert.equal(r.outcome, 'done');
    assert.equal(r.steps, 1, 'one click, one step');
    assert.ok(!('writes' in r), 'writes is not counted by the engine, so it is absent');
    assert.ok(!JSON.stringify(ui.msgs).includes('open the other info tab'), 'the typed words are never echoed');
    ui.conn.close();
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('stopped: a Stop from the overlay ends the run with outcome stopped and the step it reached', async () => {
  // the confirm card holds the run so it can be stopped there
  const t = setup([call('click', { i: 2, say: 'Opening Other Info' }), call('click', { i: 1, say: 'Confirming' }), call('done', { say: 'ok' })]);
  await t.engine.start();
  try {
    const ui = await overlay(t);
    ui.conn.send(typedStart('confirm it', 7));
    await until(() => ui.reply(7), 'the start reply');
    const run = ui.reply(7).result.run;
    await until(() => ui.lastUi()?.card?.kind === 'confirm', 'the Allow card');
    ui.conn.send({ v: 1, op: 'stop', run, id: 8 });
    await until(() => ui.lastUi()?.phase === 'stopped', 'stopped');
    const r = ui.lastUi().result;
    assert.equal(r.ok, false);
    assert.equal(r.outcome, 'stopped');
    assert.equal(r.steps, 2, 'the second step was waiting on the card');
    ui.conn.close();
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('failed: a run the brain gives up on ends with outcome failed (not ok, not stopped)', async () => {
  // a brain with no calls left fails the run
  const t = setup([]);
  await t.engine.start();
  try {
    const ui = await overlay(t);
    ui.conn.send(typedStart('do something', 3));
    await until(() => ui.reply(3), 'the start reply');
    assert.equal(ui.reply(3).ok, true);
    await until(() => ['done', 'stopped'].includes(ui.lastUi()?.phase), 'the end');
    const r = ui.lastUi().result;
    assert.equal(ui.lastUi().phase, 'stopped', 'a failed run shows as stopped to the overlay (unchanged)');
    assert.equal(r.ok, false);
    assert.equal(r.outcome, 'failed');
    assert.equal(typeof r.steps, 'number');
    ui.conn.close();
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('a typed start with surface orb from any other connection is refused (existing rule, new surface)', async () => {
  const t = setup([call('done', { say: 'x' })]);
  await t.engine.start();
  try {
    await overlay(t);
    t.peer.value = { pid: 9, exe: '/usr/bin/node' };
    const r = await request({ op: 'start', goal: 'g', mode: 'do', origin: { by: 'typed', surface: 'orb' } }, { path: t.path });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'NOT_ALLOWED', JSON.stringify(r));
    t.peer.value = null;
    const anon = await request({ op: 'start', goal: 'g', mode: 'do', origin: { by: 'typed', surface: 'orb' } }, { path: t.path });
    assert.equal(anon.ok, false, 'an unknown peer is refused too');
    const s = await request({ op: 'status' }, { path: t.path });
    assert.equal(s.result.run, null, 'nothing started');
  } finally {
    await t.engine.stop();
    t.done();
  }
});
