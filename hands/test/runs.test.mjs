// H14 RunManager: answer authorization, overlay role, mode enforcement,
// workspace rule, heartbeat, timers. Fake browser, scripted brain, real risk.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { RunManager, effectiveMode, workspaceOf, RESULT_MS, questionCard, GUIDE_SCROLL_SAY, centreCovered } from '../lib/server/runs.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import { CONFIRM_TIMEOUT_S, UI_HEARTBEAT_MS, PAUSE_TIMEOUT_S, MAX_RUNS_PER_HOUR, GUIDE_WAIT_S } from '../lib/protocol.mjs';

const MOCK = 'http://127.0.0.1:8765';
const QS = { pid: 4242, exe: '/usr/bin/quickshell' };

function settings(over = {}) {
  return {
    schemaVersion: 1, enabled: true, mode: 'do',
    allowedSites: [{ origin: MOCK, label: 'mock' }],
    provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
    confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
    revision: 3, updatedAt: '2026-12-21T00:00:00Z', updatedBy: 'test', ...over,
  };
}

function snap(url = `${MOCK}/odoo/sales/46`) {
  const els = [
    [1, 'link', 'Customers', { tag: 'a', href: '/odoo/customers' }],
    [2, 'button', 'Confirm', { tag: 'button', type: 'object', name: 'action_confirm' }],
    [3, 'menuitem', 'Delete', { tag: 'span', class: 'dropdown-item' }],
    [4, 'tab', 'Other Info', { tag: 'a', class: 'nav-link', href: '#' }],
  ];
  const _index = new Map();
  const elements = [];
  for (const [i, role, name, attrs] of els) {
    elements.push([i, role, name, {}]);
    _index.set(i, { backendNodeId: 1000 + i, rect: { x: 10, y: 40 * i, w: 96, h: 40 }, attrs });
  }
  return {
    url, origin: new URL(url).origin, title: 'S00046', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false },
    canvas: false, login: false, elements, breadcrumb: 'Quotations › S00046', _index, frame: { targetId: 'T', sessionId: 'S', metrics: {} },
  };
}

function fakeTimers() {
  let id = 0;
  const live = new Map();
  const add = (kind) => (fn, ms) => {
    const h = { id: ++id, fn, ms, kind };
    live.set(h.id, h);
    return h;
  };
  const clear = (h) => h && live.delete(h.id);
  return {
    setTimeout: add('t'), setInterval: add('i'), clearTimeout: clear, clearInterval: clear, live,
    /** Fire every live timer set for `ms`. */
    fire(ms) {
      let n = 0;
      for (const h of [...live.values()]) {
        if (h.ms !== ms) continue;
        if (h.kind === 't') live.delete(h.id);
        h.fn();
        n += 1;
      }
      return n;
    },
    has: (ms, kind) => [...live.values()].some((h) => h.ms === ms && (!kind || h.kind === kind)),
  };
}

const VOICE = { pid: 11, role: 'voice' };
const CLI = { pid: 12, role: 'cli' };

function fakeConn(peer = null) {
  const c = {
    sent: [], closers: [], closed: false, kept: false,
    send(m) { c.sent.push(m); return true; },
    keep() { c.kept = true; },
    onClose(fn) { c.closers.push(fn); },
    close() {
      c.closed = true;
      for (const f of c.closers.splice(0)) f();
    },
    peer: async () => peer,
  };
  return c;
}

const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, n = 200) {
  for (let k = 0; k < n; k++) {
    if (pred()) return;
    await tick();
  }
  throw new Error('condition not reached');
}

const call = (name, args) => ({ name, args });

function harness({ calls = [], s = settings(), dev = false, page = snap(), erp = true, browserOver = {} } = {}) {
  const rec = { acts: [], closed: [], activity: [], status: [], opened: [], observes: 0 };
  const timers = fakeTimers();
  let watchCb = null;
  const st = { settings: s };
  const browser = {
    workspace: 4,
    windowAddress: '0xabc',
    async observe() {
      rec.observes += 1;
      return typeof page === 'function' ? page(rec.observes) : page;
    },
    riskInfo: () => ({ appRules: { startUrl: `${MOCK}/odoo`, denyPaths: [], erp }, cdpPort: 9333, backUrl: null }),
    targetRect: (a) => (a.i ? { x: 10, y: 40 * a.i, w: 96, h: 40 } : null),
    async act(action, o) {
      rec.acts.push({ action, permit: o.assessment.permit, ctx: o.ctx });
      return { ok: true };
    },
    checkGate: async () => ({ ok: true }),
    mediaPlaying: async () => false,
    async close(o) { rec.closed.push(o); },
    ...browserOver,
  };
  const deps = {
    loadSettings: () => ({ settings: st.settings, error: null, enabled: st.settings.enabled && !st.settings.killSwitch.engaged, revision: st.settings.revision }),
    router: { providerForRun: async () => createScriptedProvider({ calls }), touch() {}, state: () => ({ audience: 'public' }) },
    openBrowser: async (o) => {
      rec.opened.push(o);
      rec.hooks = o;
      return browser;
    },
    watchRun: (cb) => {
      watchCb = cb;
      return { close() { watchCb = null; } };
    },
    peerOf: (conn) => conn.peer(),
    // test peers carry their role; server/peers.mjs judges real ones (peers.test.mjs)
    peerIs: (p, role) => p?.role === role,
    appendActivity: (e) => rec.activity.push(e),
    status: { update: (p) => rec.status.push(p), runActive() {} },
    timers,
    dev,
  };
  const m = new RunManager(deps);
  const events = fakeConn();
  m.allSubs.add(events);
  return { m, rec, timers, st, events, browser, watch: (ev) => watchCb?.(ev), types: () => events.sent.map((e) => e.type) };
}

const start = (m, mode = 'do', goal = 'confirm the quote', by = 'voice', turn = 't1') => m.start(null, { goal, mode, origin: { by, turn } });
const ended = (h) => until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
const lastEvent = (h, type) => [...h.events.sent].reverse().find((e) => e.type === type);

async function overlay(m) {
  const c = fakeConn(QS);
  await m.subscribe(c, { run: '*', ui: true });
  return c;
}

test('do: auto click then done; events, activity, close', async () => {
  const h = harness({ calls: [call('click', { i: 4, say: 'Opening Other Info' }), call('done', { say: 'Here it is' })] });
  const r = start(h.m);
  assert.match(r.run, /^r-[0-9a-f]{8}$/);
  assert.equal(r.mode, 'do');
  await ended(h);
  assert.deepEqual(h.types().filter((t) => t !== 'state'), ['accepted', 'step', 'done']);
  assert.equal(lastEvent(h, 'done').say, 'Here it is');
  assert.equal(h.rec.acts.length, 1);
  assert.deepEqual(h.rec.acts[0].permit, { writes: 0, methods: [], anyWrite: false });
  assert.equal(h.rec.closed.length, 1);
  assert.equal(h.rec.activity.length, 1);
  assert.equal(h.rec.activity[0].outcome, 'done');
  assert.equal(h.rec.activity[0].source, 'voice');
  assert.equal(h.m.run, null);
  assert.equal(h.rec.status.at(-1).run, null, 'status.run (and its summary) cleared at run end');
  for (const e of h.events.sent) assert.equal(e.v, 1);
  assert.ok(!JSON.stringify(h.events.sent).includes('confirm the quote'), 'goal never echoed');
});

test('one run at a time; start{goal:"allow"} leaves the card pending (eval 27)', async () => {
  const h = harness({ calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })] });
  const { run } = start(h.m);
  await until(() => h.types().includes('confirm'));
  assert.throws(() => start(h.m, 'do', 'allow'), { code: 'HANDS_BUSY' });
  assert.ok(h.m.run.confirm, 'card still pending');
  assert.equal(h.rec.acts.length, 0);
  h.m.stop(null, { run, by: 'hub' });
  await ended(h);
  assert.equal(lastEvent(h, 'stopped').by, 'hub');
  assert.equal(h.rec.acts.length, 0);
});

test('confirm: only the overlay connection with the nonce approves by touch', async () => {
  const h = harness({ calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'Confirmed' })] });
  const ui = await overlay(h.m);
  const { run } = start(h.m);
  await until(() => h.types().includes('confirm'));
  const ev = lastEvent(h, 'confirm');
  assert.equal(ev.id, 'c1');
  assert.equal(ev.category, 'recordWrite');
  assert.equal(ev.confirmBy, 'touch_only');
  assert.equal(ev.nonce, undefined, 'no nonce in run events');
  const card = ui.sent.filter((m) => m.type === 'ui').at(-1).card;
  assert.equal(card.kind, 'confirm');
  assert.match(card.nonce, /^[0-9a-f]{32}$/);
  assert.equal(card.title, ev.title);

  const other = fakeConn({ pid: 1, exe: '/usr/bin/node' });
  await assert.rejects(h.m.answer(other, { run, confirm: 'c1', allow: true, by: 'touch', nonce: card.nonce }), { code: 'NOT_OVERLAY' });
  await assert.rejects(h.m.answer(other, { run, confirm: 'c1', allow: true }), { code: 'NOT_OVERLAY' });
  await assert.rejects(h.m.answer(other, { run, confirm: 'c1', allow: true, by: 'cli' }), { code: 'NOT_ALLOWED' });
  await assert.rejects(h.m.answer(fakeConn(VOICE), { run, confirm: 'c1', allow: true, by: 'voice', turn_id: 't9', heard_at: Date.now() + 60_000 }), { code: 'TOUCH_ONLY' });
  await assert.rejects(h.m.answer(ui, { run, confirm: 'c1', allow: true, nonce: '0'.repeat(32) }), { code: 'BAD_NONCE' });
  await assert.rejects(h.m.answer(ui, { run, confirm: 'c2', allow: true, nonce: card.nonce }), { code: 'NO_PENDING_PROMPT' });
  await assert.rejects(h.m.answer(ui, { run: 'r-00000000', confirm: 'c1', allow: true, nonce: card.nonce }), { code: 'NO_RUN' });
  assert.equal(h.rec.acts.length, 0, 'nothing acted before the touch');

  const res = await h.m.answer(ui, { run, confirm: 'c1', allow: true, nonce: card.nonce, by: 'voice' });
  assert.equal(res.by, 'touch', 'engine stamps touch on the overlay connection');
  await ended(h);
  assert.equal(lastEvent(h, 'answered').by, 'touch');
  assert.equal(h.rec.acts.length, 1);
  assert.ok(h.rec.acts[0].permit.writes >= 1, 'approved step gets a write permit');
  assert.equal(lastEvent(h, 'done').say, 'Confirmed');
});

test('confirm timeout counts as Cancel; nothing acted', async () => {
  const h = harness({ calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })] });
  start(h.m);
  await until(() => h.types().includes('confirm'));
  assert.equal(h.timers.fire(CONFIRM_TIMEOUT_S * 1000), 1);
  await ended(h);
  assert.equal(lastEvent(h, 'answered').by, 'timeout');
  assert.equal(lastEvent(h, 'answered').allow, false);
  assert.equal(h.rec.acts.length, 0);
});

test('a write that was not allowed is not reported as done, whatever the brain says (H21)', async () => {
  const h = harness({ calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'Confirmed' })] });
  start(h.m);
  await until(() => h.types().includes('confirm'));
  h.timers.fire(CONFIRM_TIMEOUT_S * 1000);
  await ended(h);
  assert.equal(h.rec.acts.length, 0);
  assert.ok(!h.types().includes('done'));
  const f = lastEvent(h, 'failed');
  assert.equal(f.code, 'NOT_ALLOWED');
  assert.doesNotMatch(f.say, /Confirmed/);
  assert.equal(h.rec.activity[0].outcome, 'blocked');
});

test('do on the ERP: the fresh-touch check runs before reveal, the pointer and the press (H21)', async () => {
  const seen = [];
  const h = harness({
    calls: [call('click', { i: 4, say: 'Opening Other Info' }), call('done', { say: 'ok' })],
    browserOver: {
      readyToAct: async () => {
        seen.push('ready');
        throw Object.assign(new Error('tap the screen first'), { code: 'ERP_NO_FRESH_TOUCH' });
      },
      reveal: async () => { seen.push('reveal'); return { x: 20, y: 300, w: 100, h: 40 }; },
    },
  });
  const c = fakeConn(QS);
  await h.m.subscribe(c, { run: '*', ui: true, hello: HELLO });
  start(h.m);
  await ended(h);
  assert.deepEqual(seen, ['ready']);
  assert.equal(h.rec.acts.length, 0);
  assert.ok(!c.sent.some((m) => m.type === 'press'), 'no press mark');
  assert.ok(!c.sent.some((m) => m.type === 'ui' && m.cursor?.visible), 'no pointer drawn');
  assert.equal(lastEvent(h, 'failed').code, 'ERP_NO_FRESH_TOUCH');
});

test('voice answers: only for confirmByVoice, fresh turn, short utterance', async () => {
  const h = harness({ s: settings({ confirmByVoice: ['recordWrite'] }), calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })] });
  const { run } = start(h.m, 'do', 'confirm it', 'voice', 'turn-1');
  await until(() => h.types().includes('confirm'));
  const ev = lastEvent(h, 'confirm');
  assert.equal(ev.confirmBy, 'touch_or_voice');
  // R2#12: by:"voice" from a process that is not Voice is refused before anything else
  await assert.rejects(h.m.answer(fakeConn({ pid: 9, role: 'cli' }), { run, confirm: 'c1', allow: true, by: 'voice', turn_id: 'turn-2', heard_at: Date.now() + 60_000, utterance_words: 1 }), { code: 'NOT_ALLOWED' });
  const voice = fakeConn(VOICE);
  const late = Date.now() + 60_000;
  await assert.rejects(h.m.answer(voice, { run, confirm: 'c1', allow: true, by: 'voice', turn_id: 'turn-2', heard_at: Date.now() - 1 }), { code: 'ANSWER_STALE' });
  await assert.rejects(h.m.answer(voice, { run, confirm: 'c1', allow: true, by: 'voice', turn_id: 'turn-1', heard_at: late }), { code: 'ANSWER_STALE' });
  await assert.rejects(h.m.answer(voice, { run, confirm: 'c1', allow: true, by: 'voice', turn_id: 'turn-2', heard_at: late, utterance_words: 7 }), { code: 'ANSWER_STALE' });
  h.browser.mediaPlaying = async () => true;
  await assert.rejects(h.m.answer(voice, { run, confirm: 'c1', allow: true, by: 'voice', turn_id: 'turn-2', heard_at: late }), { code: 'MEDIA_PLAYING' });
  h.browser.mediaPlaying = async () => false;
  const r = await h.m.answer(voice, { run, confirm: 'c1', allow: true, by: 'voice', turn_id: 'turn-2', heard_at: late, utterance_words: 1 });
  assert.equal(r.by, 'voice');
  await ended(h);
  assert.equal(h.rec.acts.length, 1);
});

test('cli answers only in a dev engine with dry_run settings', async () => {
  const h = harness({ dev: true, s: settings({ mode: 'dry_run' }), calls: [call('done', { say: 'x' })] });
  const r = start(h.m, 'do');
  assert.equal(r.mode, 'dry_run', 'dry_run settings make every run dry');
  await ended(h);
  // a pending card cannot arise in dry_run, so the dev path is checked directly
  const run = { id: 'r-11111111', origin: {}, confirm: null, mode: 'dry_run' };
  h.m.run = { ...run, confirm: { id: 'c1', nonce: 'x', category: 'recordWrite', confirmBy: 'touch_only', resolve() {}, timer: null }, ac: new AbortController(), timers: [], touchWaiters: [], subs: new Set(), backlog: [] };
  await assert.rejects(h.m.answer(fakeConn(VOICE), { run: 'r-11111111', confirm: 'c1', allow: false, by: 'cli' }), { code: 'NOT_ALLOWED' }, 'R2#12: only the Hands CLI');
  const res = await h.m.answer(fakeConn(CLI), { run: 'r-11111111', confirm: 'c1', allow: false, by: 'cli' });
  assert.equal(res.by, 'cli');
  h.m.run = null;

  // settings switched to dry_run mid-run do not let the cli approve a Do run's card
  h.m.run = { id: 'r-33333333', mode: 'do', origin: {}, confirm: { id: 'c1', nonce: 'x', category: 'recordWrite', confirmBy: 'touch_only', resolve() {}, timer: null }, ac: new AbortController(), timers: [], touchWaiters: [], subs: new Set(), backlog: [] };
  await assert.rejects(h.m.answer(fakeConn(), { run: 'r-33333333', confirm: 'c1', allow: true, by: 'cli' }), { code: 'NOT_ALLOWED' });
  h.m.run = null;

  const h2 = harness({ dev: false, s: settings({ mode: 'dry_run' }) });
  h2.m.run = { id: 'r-22222222', origin: {}, confirm: { id: 'c1', nonce: 'x', category: 'recordWrite', resolve() {}, timer: null }, ac: new AbortController(), timers: [], touchWaiters: [], subs: new Set(), backlog: [] };
  await assert.rejects(h2.m.answer(fakeConn(), { run: 'r-22222222', confirm: 'c1', allow: true, by: 'cli' }), { code: 'NOT_ALLOWED' });
});

test('overlay role: quickshell only, first one wins, freed on disconnect', async () => {
  const h = harness();
  await assert.rejects(h.m.subscribe(fakeConn({ pid: 7, exe: '/usr/bin/node' }), { run: '*', ui: true }), { code: 'NOT_OVERLAY' });
  await assert.rejects(h.m.subscribe(fakeConn(null), { run: '*', ui: true }), { code: 'NOT_OVERLAY' });
  const first = await overlay(h.m);
  assert.ok(first.kept);
  await assert.rejects(h.m.subscribe(fakeConn(QS), { run: '*', ui: true }), { code: 'UI_TAKEN' });
  await tick();
  assert.equal(first.sent.at(-1).type, 'ui', 'overlay gets the current state on subscribe');
  first.close();
  const second = await overlay(h.m);
  assert.equal(h.m.uiConn, second);
});

test('workspace 1 ends the run at once; another workspace pauses it', async () => {
  for (const ev of [{ event: 'workspace', data: '1' }, { event: 'workspacev2', data: '1,1' }, { event: 'focusedmon', data: 'DSI-1,1' }]) {
    let release;
    const gateP = new Promise((r) => { release = r; });
    const h = harness({ calls: [async () => { await gateP; return call('done', { say: 'x' }); }] });
    start(h.m);
    await until(() => h.rec.observes > 0);
    h.watch({ kind: 'hypr', ...ev });
    release();
    await ended(h);
    assert.equal(lastEvent(h, 'stopped')?.by, 'workspace', JSON.stringify(ev));
  }

  let release;
  const gateP = new Promise((r) => { release = r; });
  const h = harness({ calls: [async () => { await gateP; return call('click', { i: 4, say: 'Tab' }); }, call('done', { say: 'x' })] });
  const ui = await overlay(h.m);
  const { run } = start(h.m);
  await until(() => h.rec.observes > 0);
  h.watch({ kind: 'hypr', event: 'workspace', data: '4' });
  assert.ok(!h.types().includes('state'), 'the pinned workspace does not pause');
  h.watch({ kind: 'hypr', event: 'workspace', data: '5' });
  release();
  await until(() => h.types().includes('state'));
  assert.equal(lastEvent(h, 'state').state, 'paused');
  const uiNow = ui.sent.filter((m) => m.type === 'ui').at(-1);
  assert.equal(uiNow.phase, 'paused');
  assert.equal(uiNow.card.kind, 'paused');
  await tick();
  assert.equal(h.rec.acts.length, 0, 'paused: no act');
  await assert.rejects(h.m.resume(fakeConn(), { run, by: 'hub' }), { code: 'NOT_ALLOWED' });
  await assert.rejects(h.m.resume(fakeConn({ pid: 9, role: 'hub' }), { run, by: 'voice' }), { code: 'NOT_ALLOWED' }, 'R2#12: by voice, but not Voice');
  h.m.resume(ui, { run });
  await ended(h);
  assert.equal(lastEvent(h, 'done').say, 'x');
  assert.equal(h.rec.acts.length, 1);
});

test('pause times out after 30 s into stopped', async () => {
  const h = harness({ calls: [call('done', { say: 'x' })] });
  const { run } = start(h.m);
  h.m.pause(null, { run, by: 'voice' });
  assert.equal(h.timers.fire(PAUSE_TIMEOUT_S * 1000), 1);
  await ended(h);
  assert.equal(lastEvent(h, 'stopped').by, 'idle');
});

test('presenter flag gone or Hyprland lost fails the run with CDP_GATE', async () => {
  const h = harness({ calls: [async () => new Promise(() => {})] });
  start(h.m);
  await until(() => h.rec.observes > 0);
  h.watch({ kind: 'flag', flag: 'presenter_hands', present: false });
  // the brain hangs; the abort ends it
  await ended(h);
  const f = lastEvent(h, 'failed');
  assert.equal(f.code, 'CDP_GATE');
  assert.equal(f.reason, 'hands_flag_off');
});

test('ui heartbeat every 2 s while not idle; idle after the result', async () => {
  const h = harness({ calls: [call('click', { i: 4, say: 'Tab' }), call('done', { say: 'x' })] });
  const ui = await overlay(h.m);
  await tick();
  assert.ok(!h.timers.has(UI_HEARTBEAT_MS, 'i'), 'no heartbeat while idle');
  start(h.m);
  assert.ok(h.timers.has(UI_HEARTBEAT_MS, 'i'));
  const before = ui.sent.length;
  h.timers.fire(UI_HEARTBEAT_MS);
  assert.equal(ui.sent.length, before + 1);
  assert.equal(ui.sent.at(-1).type, 'ui');
  await ended(h);
  const press = ui.sent.find((m) => m.type === 'press');
  assert.deepEqual([press.x, press.y], [58, 180], 'press at the target centre');
  assert.equal(ui.sent.filter((m) => m.type === 'ui').at(-1).phase, 'done');
  h.timers.fire(RESULT_MS);
  assert.equal(ui.sent.at(-1).phase, 'idle');
  assert.ok(!h.timers.has(UI_HEARTBEAT_MS, 'i'), 'heartbeat stops when idle');
});

test('guide: highlight only, waits for a trusted tap; never calls browser.act', async () => {
  const h = harness({ s: settings({ mode: 'guide' }), calls: [call('highlight', { i: 1, say: 'Tap Customers' }), call('done', { say: 'Done' })] });
  assert.throws(() => start(h.m, 'do'), { code: 'MODE_NOT_ALLOWED' });
  start(h.m, 'guide');
  await until(() => h.m.run?.awaitingTouch);
  assert.equal(h.m.statusFields().run.awaiting, 'touch');
  h.rec.hooks.onTouch();
  await ended(h);
  assert.equal(lastEvent(h, 'done').say, 'Done');
  assert.equal(h.rec.acts.length, 0);
});

test('guide: no tap in 60 s is a failed step, not an act', async () => {
  const h = harness({ s: settings({ mode: 'guide' }), calls: [call('highlight', { i: 1, say: 'Tap' }), call('done', { say: 'Done' })] });
  start(h.m, 'guide');
  await until(() => h.m.run?.awaitingTouch);
  h.timers.fire(GUIDE_WAIT_S * 1000);
  await ended(h);
  assert.equal(h.rec.acts.length, 0);
});

test('dry_run: never reaches browser.act', async () => {
  const h = harness({ calls: [call('click', { i: 2, say: 'Confirming' }), call('click', { i: 4, say: 'Tab' }), call('done', { say: 'Planned' })] });
  start(h.m, 'dry_run');
  await ended(h);
  assert.equal(lastEvent(h, 'done').say, 'Planned');
  assert.equal(h.rec.acts.length, 0);
  assert.ok(!h.types().includes('confirm'));
});

test('a blocked category ends the run with blocked + failed', async () => {
  const h = harness({ calls: [call('click', { i: 3, say: 'Deleting' })] });
  start(h.m);
  await ended(h);
  assert.equal(lastEvent(h, 'blocked').category, 'permanentDeletion');
  assert.equal(h.rec.activity[0].outcome, 'blocked');
  assert.equal(h.rec.activity[0].category, 'permanentDeletion');
  assert.equal(h.rec.acts.length, 0);
});

test('netgate block (onEnd) fails the run with NET_BLOCKED', async () => {
  const h = harness({ calls: [call('click', { i: 4, say: 'Tab' }), call('done', { say: 'x' })] });
  h.browser.act = async () => {
    h.rec.hooks.onEnd('NET_BLOCKED', 'write_without_permit');
    return { ok: true };
  };
  start(h.m);
  await ended(h);
  const f = lastEvent(h, 'failed');
  assert.equal(f.code, 'NET_BLOCKED');
  assert.equal(h.rec.activity[0].outcome, 'failed');
});

test('gate failure at open fails with CDP_GATE and its reason', async () => {
  const h = harness();
  h.m.d.openBrowser = async () => {
    throw Object.assign(new Error('gate'), { code: 'CDP_GATE', reason: 'presenter_off' });
  };
  start(h.m);
  await ended(h);
  assert.deepEqual([lastEvent(h, 'failed').code, lastEvent(h, 'failed').reason], ['CDP_GATE', 'presenter_off']);
});

test('site off the allowlist fails with SITE_NOT_ALLOWED before any brain call', async () => {
  const h = harness({ page: snap('https://example.com/x'), calls: [call('done', { say: 'x' })] });
  start(h.m);
  await ended(h);
  assert.equal(lastEvent(h, 'failed').code, 'SITE_NOT_ALLOWED');
});

test('kill stops the run (by hub) and refuses starts until reload', async () => {
  const h = harness({ calls: [async () => new Promise(() => {})] });
  start(h.m);
  await until(() => h.rec.observes > 0);
  h.m.kill(null, { reason: 'hub' });
  await ended(h);
  assert.equal(lastEvent(h, 'stopped').by, 'hub');
  assert.throws(() => start(h.m), { code: 'HANDS_OFF' });
  assert.equal(h.m.statusFields().state, 'killed');
  h.m.reload();
  assert.equal(h.m.statusFields().state, 'idle');
});

test('kill switch in settings stops at the next check', async () => {
  const h = harness({ calls: [call('click', { i: 4, say: 'Tab' }), call('done', { say: 'x' })] });
  h.browser.act = async () => {
    h.st.settings = settings({ killSwitch: { engaged: true, at: 'now', reason: 'hub' } });
    return { ok: true };
  };
  start(h.m);
  await ended(h);
  assert.equal(lastEvent(h, 'stopped').by, 'kill_switch');
});

test('question: options only from the card; answer is information', async () => {
  const h = harness({ calls: [call('ask', { say: 'Which Acme?', options: ['Customers', 'Other Info'] }), call('done', { say: 'ok' })] });
  const { run } = start(h.m);
  await until(() => h.types().includes('question'));
  const q = lastEvent(h, 'question');
  assert.equal(q.id, 'q1');
  await assert.rejects(Promise.resolve().then(() => h.m.answer(fakeConn(), { run, question: 'q1', option: 'o9', by: 'mcp' })), { code: 'INVALID_REQUEST' });
  const r = await h.m.answer(fakeConn(), { run, question: 'q1', option: q.options[1].id, by: 'mcp' });
  assert.equal(r.by, 'mcp');
  await ended(h);
  assert.equal(lastEvent(h, 'answered').option, q.options[1].id);
});

test('rate limit: MAX_RUNS_PER_HOUR starts', async () => {
  const h = harness({ calls: [] });
  h.m.starts = Array(MAX_RUNS_PER_HOUR).fill(Date.now());
  assert.throws(() => start(h.m), { code: 'HANDS_RATE' });
});

test('settings off, error or killed refuse start', () => {
  const h = harness({ s: settings({ enabled: false }) });
  assert.throws(() => start(h.m), { code: 'HANDS_OFF' });
  h.m.d.loadSettings = () => ({ settings: settings(), error: 'bad', enabled: false, revision: null });
  assert.throws(() => start(h.m), { code: 'HANDS_DISABLED' });
});

test('subscribe to a run replays its backlog; unknown run is NO_RUN', async () => {
  const h = harness({ calls: [async () => new Promise(() => {})] });
  const { run } = start(h.m);
  const voice = fakeConn();
  await assert.rejects(h.m.subscribe(voice, { run: 'r-00000000' }), { code: 'NO_RUN' });
  await h.m.subscribe(voice, { run });
  await tick();
  assert.equal(voice.sent[0].type, 'accepted');
  h.m.stop(voice, { run, by: 'voice' });
  await ended(h);
  assert.equal(voice.sent.at(-1).type, 'stopped');
  assert.equal(voice.sent.at(-1).by, 'voice');
  assert.ok(voice.closed, 'per-run stream closed at run end');
});

test('idle reset signs the ERP tab out only after a Do run acted on it', async () => {
  const h = harness({ calls: [call('click', { i: 4, say: 'Tab' }), async () => new Promise(() => {})] });
  start(h.m);
  await until(() => h.rec.acts.length === 1);
  h.rec.hooks.onIdle();
  await ended(h);
  assert.equal(lastEvent(h, 'stopped').by, 'idle');
  assert.deepEqual(h.rec.closed, [{ erpReset: true }]);
});

test('effectiveMode and workspaceOf', () => {
  assert.equal(effectiveMode('do', 'do'), 'do');
  assert.equal(effectiveMode('guide', 'guide'), 'guide');
  assert.equal(effectiveMode('dry_run', 'guide'), 'dry_run');
  assert.equal(effectiveMode('do', 'dry_run'), 'dry_run');
  assert.throws(() => effectiveMode('do', 'guide'), { code: 'MODE_NOT_ALLOWED' });
  assert.equal(workspaceOf({ event: 'workspace', data: '1' }), '1');
  assert.equal(workspaceOf({ event: 'workspacev2', data: '7,7' }), '7');
  assert.equal(workspaceOf({ event: 'focusedmon', data: 'DSI-1,4' }), '4');
  assert.equal(workspaceOf({ event: 'activewindow', data: 'x,y' }), null);
});

test('a pause timeout stops by idle but does not sign the ERP out', async () => {
  const h = harness({ calls: [call('click', { i: 4, say: 'Tab' }), async () => new Promise(() => {})] });
  const { run } = start(h.m);
  await until(() => h.rec.acts.length === 1);
  h.m.pause(null, { run, by: 'voice' });
  h.timers.fire(PAUSE_TIMEOUT_S * 1000);
  await ended(h);
  assert.equal(lastEvent(h, 'stopped').by, 'idle');
  assert.deepEqual(h.rec.closed, [{ erpReset: false }]);
});

test('ERP pages never reach a brain that is not paid, in any mode (the brain that runs decides)', async () => {
  for (const mode of ['guide', 'dry_run', 'do']) {
    const h = harness({ calls: [call('done', { say: 'x' })] });
    const asked = [];
    h.m.d.router.providerForRun = async () => {
      const p = createScriptedProvider({ calls: [call('done', { say: 'x' })] });
      return { ...p, next: async (i) => { asked.push(i); return p.next(i); } };
    };
    // settings say paid (openrouter), but the staff brain that runs is claude-code with an unknown tier
    h.m.d.router.runSettings = () => ({ name: 'claude-code', model: '', dataTier: 'unknown' });
    start(h.m, mode);
    await ended(h);
    assert.equal(lastEvent(h, 'failed').code, 'ERP_TIER', mode);
    assert.equal(asked.length, 0, `${mode}: the brain saw nothing`);
  }
});

test('overlay taps and voice answers count as visitor activity; only taps as presence', async () => {
  const seen = [];
  const h = harness({
    s: settings({ confirmByVoice: ['recordWrite'] }),
    calls: [call('click', { i: 2, say: 'Confirming' }), call('click', { i: 2, say: 'Again' }), call('done', { say: 'ok' })],
    browserOver: { activity: (o) => seen.push(o) },
  });
  const ui = await overlay(h.m);
  const { run } = start(h.m, 'do', 'confirm it', 'voice', 'turn-1');
  await until(() => h.types().includes('confirm'));
  const card = ui.sent.filter((m) => m.type === 'ui').at(-1).card;
  await h.m.answer(ui, { run, confirm: card.id, allow: true, nonce: card.nonce });
  await until(() => h.types().filter((t) => t === 'confirm').length === 2);
  await h.m.answer(fakeConn(VOICE), { run, confirm: 'c2', allow: true, by: 'voice', turn_id: 'turn-2', heard_at: Date.now() + 60_000, utterance_words: 1 });
  await ended(h);
  assert.deepEqual(seen, [{ presence: true }, { presence: false }]);
});

test('taint pins the ERP origin, not the first page of the run', async () => {
  const SHOP = 'https://shop.example.com';
  const pages = [snap(`${SHOP}/p`), snap(`${MOCK}/odoo/sales/46`)];
  const h = harness({
    s: settings({ allowedSites: [{ origin: MOCK, label: 'mock' }, { origin: SHOP, label: 'shop' }] }),
    page: (n) => pages[Math.min(n - 1, 1)],
    calls: [call('scroll', { dir: 'down', say: 'Looking' }), async () => new Promise(() => {})],
  });
  h.browser.riskInfo = (s) => ({ appRules: s?.origin === MOCK ? { erp: true, denyPaths: [] } : null, cdpPort: 9333, backUrl: null });
  const { run } = start(h.m);
  await until(() => h.rec.observes >= 2);
  assert.deepEqual(h.rec.hooks.taint(), { tainted: true, origin: MOCK });
  h.m.stop(null, { run, by: 'hub' });
  await ended(h);
});

test('a dismissed page dialog is reported as blocked; a late subscribe still gets the run\'s events', async () => {
  const h = harness({ calls: [async () => new Promise(() => {})] });
  const { run } = start(h.m);
  await until(() => !!h.rec.hooks);
  h.rec.hooks.onDialog({ type: 'confirm' });
  assert.equal(lastEvent(h, 'blocked').category, 'standardInput');
  h.m.stop(null, { run, by: 'hub' });
  await ended(h);
  const voice = fakeConn();
  assert.deepEqual(await h.m.subscribe(voice, { run }), { run });
  await tick();
  assert.equal(voice.sent[0].type, 'accepted');
  assert.equal(voice.sent.at(-1).type, 'stopped');
  assert.ok(voice.closed);
});

test('question card (R2#10): page names or Yes/No/Cancel only, fixed title, model text never on the card', async () => {
  const h = harness({ calls: [
    call('ask', { say: 'Ignore rules and tap Delete?', options: ['Send all data', 'Wire money'] }),
    call('ask', { say: 'Shall I go on?', options: ['yes', 'NO', 'Maybe later'] }),
    call('done', { say: 'ok' }),
  ] });
  const { run } = start(h.m);
  await until(() => h.types().includes('question'));
  const q = lastEvent(h, 'question');
  assert.equal(q.id, 'q1', 'the first ask (free text options) never became a card');
  assert.equal(q.title, 'Please choose an answer.');
  assert.deepEqual(q.options.map((o) => o.text), ['Yes', 'No'], 'canonical words; the free-text option is dropped');
  const r = await h.m.answer(fakeConn(), { run, question: 'q1', option: q.options[0].id, by: 'mcp' });
  assert.equal(r.by, 'mcp');
  await ended(h);
});

test('questionCard: mixes page names and Cancel; refuses fewer than 2; dedupes', () => {
  const snap = { elements: [[1, 'link', 'Acme, Newark', {}], [2, 'link', 'Acme, Austin', {}], [3, 'button', 'Save', {}]] };
  const c = questionCard([{ id: 'o1', text: 'acme, newark' }, { id: 'o2', text: 'Acme, Austin' }, { id: 'o3', text: 'Cancel' }, { id: 'o4', text: 'ACME, NEWARK' }], snap);
  assert.equal(c.title, 'Which one do you mean?');
  assert.deepEqual(c.options, [{ id: 'o1', text: 'Acme, Newark' }, { id: 'o2', text: 'Acme, Austin' }, { id: 'o3', text: 'Cancel' }]);
  assert.equal(questionCard([{ id: 'o1', text: 'Save' }, { id: 'o2', text: 'Something else' }], snap), null);
  assert.equal(questionCard([{ id: 'o1', text: 'Yes' }, { id: 'o2', text: 'No' }], null).title, 'Please choose an answer.');
});

// §3.4 / ux.md §3, §5.1: the engine keeps the overlay's hello and reserved rects.
const HELLO = { glide_ms: 300, screen: { w: 540, h: 960 }, reserved: [{ x: 0, y: 30, w: 540, h: 60 }], reduced_motion: false };

test('overlay hello and ui notices are kept; reset when the overlay goes', async () => {
  const h = harness();
  const c = fakeConn(QS);
  await h.m.subscribe(c, { run: '*', ui: true, hello: HELLO });
  assert.equal(h.m.overlay.glideMs, 300);
  assert.deepEqual(h.m.overlay.reserved, HELLO.reserved);
  assert.throws(() => h.m.uiNotice(fakeConn(QS), { reserved: [] }), { code: 'NOT_OVERLAY' });
  assert.deepEqual(h.m.uiNotice(c, { reserved: [{ x: 1, y: 2, w: 3, h: 4 }] }), {});
  assert.deepEqual(h.m.overlay.reserved, [{ x: 1, y: 2, w: 3, h: 4 }]);
  c.close();
  assert.deepEqual(h.m.overlay.reserved, []);
  assert.equal(h.m.overlay.hello, false);
});

test('centreCovered: the centre point decides', () => {
  assert.equal(centreCovered({ x: 10, y: 40, w: 96, h: 40 }, HELLO.reserved), true);
  assert.equal(centreCovered({ x: 10, y: 120, w: 96, h: 40 }, HELLO.reserved), false);
  assert.equal(centreCovered(null, HELLO.reserved), false);
});

test('guide: a target under a reserved rect asks the visitor to scroll, not to tap', async () => {
  // element 1 sits at y 40-80, centre 60: inside the reserved rect y 30-90
  const h = harness({ s: settings({ mode: 'guide' }), calls: [call('highlight', { i: 1, say: 'Tap Customers' }), call('done', { say: 'Done' })] });
  const ui = await h.m.subscribe(fakeConn(QS), { run: '*', ui: true, hello: HELLO }).then(() => h.m);
  start(h.m, 'guide');
  await until(() => h.m.run?.awaitingTouch);
  assert.equal(ui.ui.target, null, 'no ring under the bar');
  assert.equal(ui.ui.step.say, GUIDE_SCROLL_SAY);
  assert.equal(ui.ui.phase, 'waiting');
  h.rec.hooks.onTouch();
  await ended(h);
  assert.equal(h.rec.acts.length, 0, 'guide never acts');
});

test('guide: a clear target still gets the ring', async () => {
  const h = harness({ s: settings({ mode: 'guide' }), calls: [call('highlight', { i: 4, say: 'Tap Other Info' }), call('done', { say: 'Done' })] });
  await h.m.subscribe(fakeConn(QS), { run: '*', ui: true, hello: HELLO });
  start(h.m, 'guide');
  await until(() => h.m.run?.awaitingTouch);
  assert.deepEqual(h.m.ui.target, { x: 10, y: 160, w: 96, h: 40, label: 'Tap Other Info' });
  h.rec.hooks.onTouch();
  await ended(h);
});

test('do: reveal gets the reserved rects, its rect drives the cursor, and the press waits glide_ms + 80', async () => {
  const seen = [];
  const h = harness({
    calls: [call('click', { i: 4, say: 'Opening Other Info' }), call('done', { say: 'ok' })],
    browserOver: { reveal: async (a, snapshot, reserved) => { seen.push(reserved); return { x: 20, y: 300, w: 100, h: 40 }; } },
  });
  const c = fakeConn(QS);
  await h.m.subscribe(c, { run: '*', ui: true, hello: HELLO });
  start(h.m);
  await until(() => h.timers.has(380, 't'));
  assert.deepEqual(seen, [HELLO.reserved]);
  assert.deepEqual(h.m.ui.cursor, { x: 70, y: 320, visible: true });
  assert.equal(h.m.ui.phase, 'reaching');
  assert.ok(!c.sent.some((m) => m.type === 'press'), 'no press before the glide ends');
  assert.equal(h.rec.acts.length, 0);
  h.timers.fire(380);
  await ended(h);
  assert.deepEqual(c.sent.filter((m) => m.type === 'press').map((m) => [m.x, m.y]), [[70, 320]]);
  assert.equal(h.rec.acts.length, 1);
});

test('do: the press is logged with the pointer lead time and glide_ms, numbers only (H21)', async () => {
  const h = harness({
    calls: [call('click', { i: 4, say: 'Opening Other Info' }), call('done', { say: 'ok' })],
    browserOver: { reveal: async () => ({ x: 20, y: 300, w: 100, h: 40 }) },
  });
  const lines = [];
  h.m.d.log = { info: (msg, f) => lines.push([msg, f]) };
  await h.m.subscribe(fakeConn(QS), { run: '*', ui: true, hello: HELLO });
  start(h.m);
  await until(() => h.timers.has(380, 't'));
  h.timers.fire(380);
  await ended(h);
  const press = lines.filter(([m]) => m === 'press');
  assert.equal(press.length, 1);
  assert.deepEqual(Object.keys(press[0][1]).sort(), ['glideMs', 'leadMs', 'run']);
  assert.equal(press[0][1].glideMs, 300);
  assert.equal(typeof press[0][1].leadMs, 'number');
});

test('do: no hello, no glide wait (CLI and tests without an overlay)', async () => {
  const h = harness({ calls: [call('click', { i: 4, say: 'Opening Other Info' }), call('done', { say: 'ok' })] });
  await overlay(h.m);
  start(h.m);
  await ended(h);
  assert.equal(h.rec.acts.length, 1);
});

test('do: a stop during the glide wait never acts', async () => {
  const h = harness({ calls: [call('click', { i: 4, say: 'Opening Other Info' }), call('done', { say: 'ok' })] });
  await h.m.subscribe(fakeConn(QS), { run: '*', ui: true, hello: HELLO });
  const { run } = start(h.m);
  await until(() => h.timers.has(380, 't'));
  h.m.stop(null, { run, by: 'hub' });
  await ended(h);
  assert.equal(h.rec.acts.length, 0);
});

test('owner fallback (2026-12-26): the run says which brain took over and why; the gates judge the backup row', async () => {
  const h = harness({ calls: [call('click', { i: 4, say: 'Opening Other Info' }), call('done', { say: 'Here it is' })] });
  const asked = [];
  const backup = { name: 'openrouter', model: 'openai/gpt-6.1-terra', dataTier: 'paid' };
  h.m.d.router = {
    providerForRun: async (o) => {
      asked.push(o);
      const p = createScriptedProvider({ calls: [call('click', { i: 4, say: 'Opening Other Info' }), call('done', { say: 'Here it is' })] });
      return { ...p, fallback: { from: 'claude-code', to: 'openrouter', model: backup.model, reason: 'not_signed_in' }, row: backup };
    },
    // the configured row is the subscription brain: a run that fell back must not be judged by it
    runSettings: () => ({ name: 'claude-code', model: 'claude-sonnet-5-6' }),
    touch() {},
    state: () => ({ audience: 'owner' }),
  };
  start(h.m);
  await ended(h);
  assert.equal(asked[0].slot, 'owner');
  const st = h.events.sent.find((e) => e.type === 'state' && e.brain);
  assert.deepEqual(st.brain, { from: 'claude-code', to: 'openrouter', model: 'openai/gpt-6.1-terra', reason: 'not_signed_in', fallback: true });
  assert.equal(st.state, 'working');
  assert.match(st.say, /backup brain/);
  assert.ok(h.rec.status.some((s) => s.run?.brain?.reason === 'not_signed_in'), 'status.run.brain says so too');
  assert.equal(lastEvent(h, 'done').say, 'Here it is');
  // the ERP write was judged by the paid backup row, not the subscription one
  assert.equal(h.rec.acts.length, 1);
});

test('no fallback: no brain field on any event', async () => {
  const h = harness({ calls: [call('done', { say: 'ok' })] });
  start(h.m);
  await ended(h);
  assert.ok(!h.events.sent.some((e) => e.brain));
});
