// H14 engine wiring: socket ops end to end with fakes, the per-run Chrome
// link (no Chrome: every CDP piece faked), CLI argument parsing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createEngine, createBrowserOpener, isHubPeer, HUB_PROGRAMS, browserStateOf } from '../lib/engine.mjs';
import { request, stream, HandsError } from '../lib/server/socket.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import { parseArgs } from '../bin/hands.mjs';
import { CHECK_PROVIDER_MIN_S } from '../lib/protocol.mjs';

const MOCK = 'http://127.0.0.1:8765';
const settings = (over = {}) => ({
  schemaVersion: 1, enabled: true, mode: 'do',
  allowedSites: [{ origin: MOCK, label: 'mock' }],
  provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
  confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
  revision: 5, updatedAt: '', updatedBy: 'test', ...over,
});
const loadSettings = (s = settings()) => () => ({ settings: s, error: null, enabled: true, revision: s.revision });

function page() {
  const _index = new Map([[1, { backendNodeId: 11, rect: { x: 10, y: 50, w: 100, h: 40 }, attrs: { tag: 'button', type: 'object', name: 'action_confirm' } }],
    [2, { backendNodeId: 12, rect: { x: 10, y: 100, w: 100, h: 40 }, attrs: { tag: 'a', class: 'nav-link', href: '#' } }]]);
  return {
    url: `${MOCK}/odoo/sales/1`, origin: MOCK, title: 'S1', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false },
    canvas: false, login: false, elements: [[1, 'button', 'Confirm', {}], [2, 'tab', 'Other Info', {}]], _index,
    frame: { targetId: 'T', sessionId: 'S', metrics: { iw: 540, ih: 900, ow: 540, oh: 900, dpr: 2, vx: 0, vy: 0, vs: 1 } },
  };
}

function fakeBrowser(rec) {
  return {
    workspace: 4,
    observe: async () => page(),
    riskInfo: () => ({ appRules: { erp: true, denyPaths: [] }, cdpPort: 9333, backUrl: null }),
    targetRect: () => ({ x: 10, y: 50, w: 100, h: 40 }),
    act: async (a) => {
      rec.acts.push(a.kind);
      return { ok: true };
    },
    checkGate: async () => ({ ok: true }),
    close: async () => {},
  };
}

function setup({ calls = [], s = settings(), routerOver = {}, extraDeps = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hands-eng-'));
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state'), HOME: root };
  const rec = { acts: [], activity: [] };
  const peer = { value: null };
  let now = Date.now();
  const engine = createEngine({
    env,
    deps: {
      loadSettings: loadSettings(s),
      router: {
        start: async () => {}, close: async () => {}, touch() {}, state: () => ({ audience: 'public', operator: null, provider: null }),
        providerForRun: async () => createScriptedProvider({ calls }),
        setAudience: async () => { throw Object.assign(new Error('x'), { code: 'TERMS_NOT_ACCEPTED', error: 'claude_code' }); },
        ...routerOver,
      },
      openBrowser: async () => fakeBrowser(rec),
      watchRun: () => ({ close() {} }),
      peerOf: async () => peer.value,
      appendActivity: (e) => rec.activity.push(e),
      clock: { now: () => now },
      ...extraDeps,
    },
  });
  const path = join(env.MASLOW_HANDS_RUNTIME_DIR, 'hands.sock');
  return { engine, env, rec, path, root, peer, advance: (ms) => { now += ms; }, done: () => rmSync(root, { recursive: true, force: true }) };
}

const call = (name, args) => ({ name, args });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('engine: a run that cannot open its target writes the failure code to its activity line', async () => {
  const t = setup({ extraDeps: { openBrowser: async () => { throw new HandsError('NO_TARGET', 'no window this mode allows'); } } });
  await t.engine.start();
  try {
    const r = await request({ op: 'start', goal: 'confirm', mode: 'do', target: 'demo', origin: { by: 'cli' } }, { path: t.path });
    assert.equal(r.ok, true);
    for (let k = 0; k < 500 && !t.rec.activity.length; k++) await sleep(10);
    assert.equal(t.rec.activity[0].outcome, 'failed');
    assert.equal(t.rec.activity[0].code, 'NO_TARGET');
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('engine: status file, a Do run over the socket, Allow from the overlay', async () => {
  const t = setup({ calls: [call('click', { i: 1, say: 'Confirming' }), call('done', { say: 'Done' })] });
  await t.engine.start();
  try {
    const st = JSON.parse(readFileSync(join(t.env.MASLOW_HANDS_RUNTIME_DIR, 'status.json'), 'utf8'));
    assert.equal(st.state, 'idle');
    assert.equal(st.provider.name, 'scripted');

    // the overlay: the (fake) peer check sees quickshell only while it subscribes
    const uiMsgs = [];
    t.peer.value = { pid: 1, exe: '/usr/bin/quickshell' };
    const ui = stream({ op: 'subscribe', run: '*', ui: true }, { path: t.path, onMessage: (m) => uiMsgs.push(m) });
    // R1-F9: wait for the replies instead of fixed sleeps (the suite runs beside other work)
    for (let k = 0; k < 500 && !uiMsgs.length; k++) await sleep(10);
    assert.equal(uiMsgs[0].ok, true, JSON.stringify(uiMsgs[0]));
    t.peer.value = null;

    const ev = [];
    const watch = stream({ op: 'subscribe', run: '*' }, { path: t.path, onMessage: (m) => ev.push(m) });
    for (let k = 0; k < 500 && !ev.length; k++) await sleep(10);
    const r = await request({ op: 'start', goal: 'confirm', mode: 'do', target: 'demo', origin: { by: 'cli' } }, { path: t.path });
    assert.equal(r.ok, true);
    const run = r.result.run;
    for (let k = 0; k < 500 && !ev.some((e) => e.type === 'confirm'); k++) await sleep(10);
    for (let k = 0; k < 500 && uiMsgs.filter((m) => m.type === 'ui').at(-1)?.card?.kind !== 'confirm'; k++) await sleep(10);
    const card = uiMsgs.filter((m) => m.type === 'ui').at(-1).card;
    assert.equal(card.kind, 'confirm');

    // another socket cannot approve, whatever it claims
    const fake = await request({ op: 'answer', run, confirm: card.id, allow: true, by: 'touch', nonce: card.nonce }, { path: t.path });
    assert.equal(fake.error.code, 'NOT_OVERLAY');
    const notUi = await request({ op: 'ui' }, { path: t.path });
    assert.equal(notUi.error.code, 'NOT_OVERLAY');

    ui.send({ v: 1, op: 'answer', run, confirm: card.id, allow: true, nonce: card.nonce });
    for (let k = 0; k < 500 && !ev.some((e) => e.type === 'done'); k++) await sleep(10);
    assert.equal(ev.find((e) => e.type === 'answered').by, 'touch');
    assert.equal(ev.at(-1).type, 'done');
    assert.deepEqual(t.rec.acts, ['click']);
    assert.equal(t.rec.activity[0].outcome, 'done');

    const s2 = await request({ op: 'status' }, { path: t.path });
    assert.equal(s2.result.state, 'idle');
    assert.equal(s2.result.run, null);
    ui.close();
    watch.close();
  } finally {
    await t.engine.stop();
    assert.ok(!existsSync(t.path));
    t.done();
  }
});

test('browserStateOf: gate result to status.browser (H21)', () => {
  assert.deepEqual(browserStateOf({ ok: true, port: 1 }), { state: 'connected' });
  assert.deepEqual(browserStateOf({ ok: false, reason: 'presenter_off' }), { state: 'not_running', reason: 'presenter_off' });
  assert.deepEqual(browserStateOf({ ok: false, reason: 'no_port' }), { state: 'not_running', reason: 'no_port' });
  assert.deepEqual(browserStateOf({ ok: false, reason: 'hands_flag_off' }), { state: 'no_cdp', reason: 'hands_flag_off' });
  assert.deepEqual(browserStateOf({ ok: false, reason: 'not_loopback' }), { state: 'no_cdp', reason: 'not_loopback' });
  assert.deepEqual(browserStateOf(null), { state: 'no_cdp', reason: 'gate_error' });
});

test('engine: status.browser follows the gate at start, on polls (rate-limited) and on a run (H21)', async () => {
  let g = { ok: true, port: 9333 };
  let checks = 0;
  let opens = 0;
  const t = setup({
    calls: [call('done', { say: 'ok' })],
    extraDeps: {
      gateCheck: async () => { checks += 1; return g; },
      openBrowser: async () => {
        opens += 1;
        throw Object.assign(new Error('gate'), { code: 'CDP_GATE', reason: 'hands_flag_off' });
      },
    },
  });
  await t.engine.start();
  try {
    const file = join(t.env.MASLOW_HANDS_RUNTIME_DIR, 'status.json');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).browser, { state: 'connected' });
    assert.equal(checks, 1);
    g = { ok: false, reason: 'presenter_off' };
    await request({ op: 'status' }, { path: t.path });
    assert.equal(checks, 1, 'no second gate check inside 15 s');
    t.advance(16_000);
    await request({ op: 'status' }, { path: t.path });
    for (let k = 0; k < 50 && JSON.parse(readFileSync(file, 'utf8')).browser.state !== 'not_running'; k++) await sleep(10);
    assert.equal(checks, 2);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).browser, { state: 'not_running', reason: 'presenter_off' });
    const s = await request({ op: 'status' }, { path: t.path });
    assert.deepEqual(s.result.browser, { state: 'not_running', reason: 'presenter_off' });

    // a run whose gate fails records why
    await request({ op: 'start', goal: 'x', mode: 'do', target: 'demo', origin: { by: 'cli' } }, { path: t.path });
    for (let k = 0; k < 50 && JSON.parse(readFileSync(file, 'utf8')).browser.reason !== 'hands_flag_off'; k++) await sleep(10);
    assert.equal(opens, 1);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).browser, { state: 'no_cdp', reason: 'hands_flag_off' });
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('engine: check_provider is refused during a run; status polls do not rewrite status.json', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const t = setup({ calls: [async () => { await gate; return call('done', { say: 'ok' }); }] });
  await t.engine.start();
  try {
    const file = join(t.env.MASLOW_HANDS_RUNTIME_DIR, 'status.json');
    const r = await request({ op: 'start', goal: 'x', mode: 'do', target: 'demo', origin: { by: 'cli' } }, { path: t.path });
    assert.equal(r.ok, true);
    await sleep(20);
    const cp = await request({ op: 'check_provider' }, { path: t.path });
    assert.equal(cp.error.code, 'HANDS_BUSY');
    const before = readFileSync(file, 'utf8');
    t.advance(5000);
    const st = await request({ op: 'status' }, { path: t.path });
    assert.equal(st.result.state, 'working');
    assert.equal(readFileSync(file, 'utf8'), before, 'a poll is a read');
    release();
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('engine: check_provider once per 30 s; audience errors keep their code; reload', async () => {
  const t = setup({ extraDeps: { isHubPeer: (p) => p?.hub === true } });
  await t.engine.start();
  try {
    const a = await request({ op: 'check_provider' }, { path: t.path });
    assert.deepEqual(a.result, { state: 'ready' });
    const b = await request({ op: 'check_provider' }, { path: t.path });
    assert.equal(b.error.code, 'HANDS_RATE');
    t.advance(CHECK_PROVIDER_MIN_S * 1000);
    assert.equal((await request({ op: 'check_provider' }, { path: t.path })).ok, true);

    // R2#12: audience and reload are Hub only
    const notHub = await request({ op: 'audience', audience: 'staff', operator: 'Ana', provider: 'claude-code' }, { path: t.path });
    assert.equal(notHub.error.code, 'NOT_ALLOWED');
    t.peer.value = { pid: 2, hub: true };
    const au = await request({ op: 'audience', audience: 'staff', operator: 'Ana', provider: 'claude-code' }, { path: t.path });
    assert.equal(au.error.code, 'TERMS_NOT_ACCEPTED');

    const k = await request({ op: 'kill', reason: 'hub' }, { path: t.path });
    assert.equal(k.result.stopped, false);
    const refused = await request({ op: 'start', goal: 'x', mode: 'do', target: 'demo', origin: { by: 'cli' } }, { path: t.path });
    assert.equal(refused.error.code, 'HANDS_OFF');
    t.peer.value = { pid: 3 };
    assert.equal((await request({ op: 'reload' }, { path: t.path })).error.code, 'NOT_ALLOWED', 'only Hub clears a kill');
    assert.equal((await request({ op: 'start', goal: 'x', mode: 'do', target: 'demo', origin: { by: 'cli' } }, { path: t.path })).error.code, 'HANDS_OFF');
    t.peer.value = { pid: 2, hub: true };
    const rl = await request({ op: 'reload' }, { path: t.path });
    assert.deepEqual(rl.result, { revision: 5 });
  } finally {
    await t.engine.stop();
    t.done();
  }
});

// ------------------------------------------------------------ browser link

function cdpFakes(rec, over = {}) {
  const session = {
    sent: [],
    async send(method, params) {
      session.sent.push(method);
      if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [{ url: `${MOCK}/odoo` }, { url: `${MOCK}/odoo/sales/1` }] };
      return {};
    },
    detach: async () => { rec.push('detach'); },
  };
  const client = { attach: async () => session, on: () => () => rec.push('off'), close: () => rec.push('client.close') };
  const ng = {
    openWindow: (p) => rec.push(['open', p]), openResetWindow: () => rec.push('openReset'), closeWindow: () => rec.push('close'),
    detach: async () => rec.push('ng.detach'),
  };
  const actor = {
    press: async (i) => rec.push(['press', i]),
    type: async () => {}, key: async () => {}, scroll: async () => {}, follow: async () => {},
    endAct: () => rec.push('endAct'), isOwnInput: () => false, close: async () => rec.push('actor.close'),
  };
  const f = {
    session,
    touch: { fresh: true, session: { ok: true, info: { uid: 2, name: 'Ana' } } },
    deps: {
      gateCheck: async () => ({ ok: true, port: 9333, wsUrl: 'ws://127.0.0.1:9333/devtools/browser/x', pid: 77 }),
      connect: async () => client,
      hypr: async () => ({ id: 4 }),
      mapWindows: async () => ({ demoPid: 77, windows: [{ workspace: 4, targetId: 'T1', class: 'chrome-x', url: `${MOCK}/odoo`, at: [0, 30], size: [540, 930], address: '0xa' }] }),
      snapshot: async () => page(),
      setupActor: async () => {
        rec.push('setupActor');
        return actor;
      },
      attachNetgate: async () => ng,
      watchPointer: async () => ({
        lastTouchAt: () => null, freshTouch: () => f.touch.fresh, activity: (o) => rec.push(['activity', o]),
        close: async () => rec.push('watch.close'),
      }),
      trackNetwork: async () => {
        rec.push('track');
        return { close: () => rec.push('track.close') };
      },
      loadOdooConfig: () => ({ host: 'erp.example.com', devOrigin: MOCK }),
      createOdooConnector: () => ({ sessionInfo: async () => f.touch.session, read: async () => ({ ok: true, records: [] }) }),
      waitIdle: async () => {
        rec.push('waitIdle');
        return { idle: true };
      },
      loadApps: () => ({ [MOCK]: { erp: true, pointer: 'mouse', denyPaths: [] } }),
      loadAllowlist: () => ({ version: 1, models: {} }),
      ...over,
    },
  };
  return f;
}

const hooks = { onEnd() {}, onTouch() {}, onIdle() {}, taint: () => ({ tainted: false, origin: null }) };

test('browser link: Guide and dry_run never set up the actor or send input', async () => {
  for (const mode of ['guide', 'dry_run']) {
    const rec = [];
    const f = cdpFakes(rec);
    const open = createBrowserOpener({ loadSettings: loadSettings(), deps: f.deps });
    const b = await open({ mode, ...hooks });
    const snap = await b.observe();
    assert.equal(b.riskInfo(snap).backUrl, `${MOCK}/odoo`);
    await assert.rejects(b.act({ kind: 'click', i: 1 }, { snapshot: snap, assessment: { permit: null } }), { code: 'NOT_ALLOWED' });
    await b.close({ erpReset: true });
    assert.ok(!rec.includes('setupActor'), mode);
    assert.ok(!rec.includes('openReset'), `${mode}: no sign-out navigation`);
    assert.ok(!f.session.sent.some((m) => m.startsWith('Input.') || m === 'Page.navigate'), mode);
  }
});

// 2026-12-25 laptop: a desktop Open Guide run (runs.mjs passes guideNav) may open a site; it
// gets an actor for that one kind, inside the netgate window, and still never taps or types.
test('browser link: a Guide run with guideNav opens a site in the act window and nothing else', async () => {
  const rec = [];
  const f = cdpFakes(rec);
  f.deps.setupActor = async () => {
    rec.push('setupActor');
    return { press: async (i) => rec.push(['press', i]), type: async () => rec.push('type'), key: async () => rec.push('key'), scroll: async () => rec.push('scroll'),
      follow: async () => rec.push('follow'), openSite: async (url) => rec.push(['openSite', url]),
      endAct: () => rec.push('endAct'), isOwnInput: () => false, close: async () => rec.push('actor.close') };
  };
  const open = createBrowserOpener({ loadSettings: loadSettings(), deps: f.deps });
  const b = await open({ mode: 'guide', guideNav: true, ...hooks });
  const snap = await b.observe();
  const permit = { writes: 0, methods: [], anyWrite: false };
  const r = await b.act({ kind: 'open_site', url: 'https://en.wikipedia.org/' }, { snapshot: snap, assessment: { permit }, ctx: {} });
  assert.equal(r.ok, true);
  const i = rec.findIndex((x) => Array.isArray(x) && x[0] === 'open');
  assert.deepEqual(rec.slice(i, i + 3), [['open', permit], ['openSite', 'https://en.wikipedia.org/'], 'waitIdle']);
  for (const action of [{ kind: 'click', i: 1 }, { kind: 'type', i: 1, text: 'x' }, { kind: 'key', key: 'Enter' }, { kind: 'scroll', dir: 'down' }, { kind: 'navigate', link: 1 }]) {
    await assert.rejects(b.act(action, { snapshot: snap, assessment: { permit }, ctx: {} }), { code: 'NOT_ALLOWED' }, action.kind);
  }
  assert.ok(!rec.some((x) => (Array.isArray(x) && x[0] === 'press') || ['type', 'key', 'scroll', 'follow'].includes(x)), 'no input in Guide');
  await b.close();
});

test('browser link: a Do act runs inside one netgate window closed after settle', async () => {
  const rec = [];
  const f = cdpFakes(rec);
  const open = createBrowserOpener({ loadSettings: loadSettings(), deps: f.deps });
  const b = await open({ mode: 'do', ...hooks });
  const snap = await b.observe();
  const permit = { writes: 0, methods: [], anyWrite: false };
  const r = await b.act({ kind: 'click', i: 2 }, { snapshot: snap, assessment: { permit }, ctx: {} });
  assert.deepEqual(r, { ok: true });
  const i = rec.findIndex((x) => Array.isArray(x) && x[0] === 'open');
  assert.deepEqual(rec.slice(i, i + 5), [['open', permit], ['press', 2], 'waitIdle', 'endAct', 'close']);
  assert.deepEqual(b.targetRect({ kind: 'click', i: 2 }, snap), { x: 10, y: 130, w: 100, h: 40 });
  await b.close({ erpReset: true });
  assert.ok(rec.includes('openReset'), 'Do run on the ERP signs out on idle reset');
  assert.ok(f.session.sent.includes('Page.navigate'));
  assert.ok(rec.indexOf('actor.close') > rec.indexOf('openReset'));
  assert.equal(rec.at(-1), 'client.close');
  // requests are counted from attach, before the first act's RPC
  assert.ok(rec.indexOf('track') !== -1 && rec.indexOf('track') < i);
  assert.ok(rec.includes('track.close'));
});

test('browser link: a Do step on the ERP needs a fresh touch and a live ERP session', async () => {
  const rec = [];
  const f = cdpFakes(rec);
  const open = createBrowserOpener({ loadSettings: loadSettings(), deps: f.deps });
  const b = await open({ mode: 'do', ...hooks });
  const snap = await b.observe();
  f.touch.fresh = false;
  await assert.rejects(b.act({ kind: 'click', i: 2 }, { snapshot: snap, assessment: { permit: null }, ctx: {} }), { code: 'ERP_NO_FRESH_TOUCH' });
  f.touch.fresh = true;
  f.touch.session = { ok: false, error: 'signed_out' };
  await assert.rejects(b.act({ kind: 'click', i: 2 }, { snapshot: snap, assessment: { permit: null }, ctx: {} }), { code: 'ERP_NO_FRESH_TOUCH' });
  assert.ok(!rec.some((x) => Array.isArray(x) && (x[0] === 'open' || x[0] === 'press')), 'no window, no input');
  f.touch.session = { ok: true, info: { uid: 2 } };
  assert.deepEqual(await b.act({ kind: 'click', i: 2 }, { snapshot: snap, assessment: { permit: null }, ctx: {} }), { ok: true });
  b.activity({ presence: true });
  assert.deepEqual(rec.find((x) => Array.isArray(x) && x[0] === 'activity'), ['activity', { presence: true }]);
  await b.close();
});

test('browser link: the ERP connector audits into the engine env\'s state dir, not process.env\'s', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-eng-audit-'));
  const saved = { x: process.env.XDG_STATE_HOME, m: process.env.MASLOW_HANDS_STATE_DIR };
  process.env.XDG_STATE_HOME = join(root, 'real-state');
  delete process.env.MASLOW_HANDS_STATE_DIR;
  try {
    const rec = [];
    let audit = null;
    const f = cdpFakes(rec, {
      createOdooConnector: (o) => {
        audit = o.deps.appendAudit;
        return { sessionInfo: async () => f.touch.session, read: async () => ({ ok: true, records: [] }) };
      },
    });
    const env = { MASLOW_HANDS_STATE_DIR: join(root, 'private') };
    const open = createBrowserOpener({ env, loadSettings: loadSettings(), deps: f.deps });
    const b = await open({ mode: 'do', ...hooks });
    const snap = await b.observe();
    await b.act({ kind: 'click', i: 2 }, { snapshot: snap, assessment: { permit: null }, ctx: {} });
    await b.close();
    assert.equal(typeof audit, 'function', 'the connector is given an audit writer');
    audit({ run: 'r-0123abcd', transport: 'page', model: 'sale.order', method: 'search_read', ok: true, count: 1 });
    assert.equal(JSON.parse(readFileSync(join(root, 'private', 'odoo-audit.jsonl'), 'utf8')).model, 'sale.order');
    assert.equal(existsSync(join(root, 'real-state')), false);
  } finally {
    if (saved.x === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = saved.x;
    if (saved.m !== undefined) process.env.MASLOW_HANDS_STATE_DIR = saved.m;
    rmSync(root, { recursive: true, force: true });
  }
});

test('browser link: the act signal reaches settle', async () => {
  const rec = [];
  let got = null;
  const f = cdpFakes(rec, { waitIdle: async (_s, o) => { got = o.signal; return { idle: true }; } });
  const open = createBrowserOpener({ loadSettings: loadSettings(), deps: f.deps });
  const b = await open({ mode: 'do', ...hooks });
  const snap = await b.observe();
  const ac = new AbortController();
  await b.act({ kind: 'click', i: 2 }, { snapshot: snap, assessment: { permit: null }, ctx: {}, signal: ac.signal });
  assert.equal(got, ac.signal);
  await b.close();
});

test('browser link: soft act errors go to the brain, hard ones end the run', async () => {
  const rec = [];
  const f = cdpFakes(rec);
  const open = createBrowserOpener({ loadSettings: loadSettings(), deps: f.deps });
  const b = await open({ mode: 'do', ...hooks });
  const snap = await b.observe();
  const actor = await f.deps.setupActor();
  actor.press = async () => { throw Object.assign(new Error('covered'), { code: 'COVERED' }); };
  assert.equal((await b.act({ kind: 'click', i: 2 }, { snapshot: snap, assessment: { permit: null } })).ok, false);
  actor.press = async () => { throw Object.assign(new Error('x'), { code: 'NOT_ALLOWED' }); };
  await assert.rejects(b.act({ kind: 'click', i: 2 }, { snapshot: snap, assessment: { permit: null } }), { code: 'NOT_ALLOWED' });
  assert.equal(rec.filter((x) => x === 'close').length, 2, 'window closed both times');
});

test('browser link: gate and window refusals carry their codes; partial setup is undone', async () => {
  const rec = [];
  const gate = createBrowserOpener({ loadSettings: loadSettings(), deps: cdpFakes(rec, { gateCheck: async () => ({ ok: false, reason: 'not_loopback' }) }).deps });
  await assert.rejects(gate({ mode: 'do', ...hooks }), { code: 'CDP_GATE', reason: 'not_loopback' });

  const ws1 = createBrowserOpener({ loadSettings: loadSettings(), deps: cdpFakes(rec, { hypr: async () => ({ id: 1 }) }).deps });
  await assert.rejects(ws1({ mode: 'do', ...hooks }), { code: 'NOT_A_DEMO_WINDOW' });
  assert.ok(rec.includes('client.close'), 'connection closed after a refusal');

  const rec2 = [];
  const noAllow = createBrowserOpener({ loadSettings: loadSettings(), deps: cdpFakes(rec2, { loadAllowlist: () => { throw new Error('missing'); } }).deps });
  await assert.rejects(noAllow({ mode: 'do', ...hooks }), /missing/);
  assert.ok(rec2.includes('detach') && rec2.includes('client.close'));
});

test('browser link: the run opens through the launcher (HUB-PLAN Phase 2 item 7), unless the gate is brought in', async () => {
  const seen = [];
  const ok = { ok: true, port: 9333, wsUrl: 'ws://127.0.0.1:9333/devtools/browser/x', pid: 77 };
  const launcher = { launched: () => false, ensure: async ({ gate, profile }) => { seen.push({ profile, gate: typeof gate }); return ok; } };
  const rec = [];
  const { gateCheck: _g, ...noGate } = cdpFakes(rec).deps;
  const open = createBrowserOpener({ loadSettings: loadSettings(settings({ profile: 'desktop' })), launcher, deps: noGate });
  const b = await open({ mode: 'guide', ...hooks });
  assert.deepEqual(seen, [{ profile: 'desktop', gate: 'function' }]);
  await b.close();

  // a caller with its own gateCheck (tests, the eval driver) never launches anything
  seen.length = 0;
  const own = createBrowserOpener({ loadSettings: loadSettings(settings({ profile: 'desktop' })), launcher, deps: cdpFakes([]).deps });
  await (await own({ mode: 'guide', ...hooks })).close();
  assert.equal(seen.length, 0);
});

test('browser link: a Hands browser just launched is waited for until its window maps (first-run race)', async () => {
  // 2026-12-25 laptop: the launch returned with the port, but Hyprland had no window yet
  const win = { workspace: 4, targetId: 'T1', class: 'chrome-x', url: `${MOCK}/odoo`, at: [0, 30], size: [540, 930], address: '0xa' };
  const fresh = { ok: true, port: 9333, wsUrl: 'ws://127.0.0.1:9333/devtools/browser/x', pid: 77, fresh: true };
  let maps = 0;
  const slept = [];
  let clock = 0;
  const rec = [];
  const f = cdpFakes(rec, {
    ensureBrowser: async () => fresh,
    mapWindows: async () => {
      maps++;
      if (maps === 1) return { demoPid: 77, windows: [] }; // not in hyprctl clients yet
      if (maps === 2) return { demoPid: 77, windows: [{ ...win, targetId: null }] }; // mapped, title not settled
      return { demoPid: 77, windows: [win] };
    },
    sleep: async (ms) => { slept.push(ms); clock += ms; },
    now: () => clock,
  });
  const open = createBrowserOpener({ loadSettings: loadSettings(), deps: f.deps });
  const b = await open({ mode: 'guide', ...hooks });
  assert.equal(maps, 3);
  assert.equal(slept.length, 2);
  assert.equal(b.windowAddress, '0xa');
  await b.close();

  // bounded: a window that never comes still fails, after about 10 s, with the same code
  maps = 0;
  clock = 0;
  const never = cdpFakes([], {
    ensureBrowser: async () => fresh,
    mapWindows: async () => { maps++; return { demoPid: 77, windows: [] }; },
    sleep: async (ms) => { clock += ms; }, now: () => clock,
  });
  await assert.rejects(createBrowserOpener({ loadSettings: loadSettings(), deps: never.deps })({ mode: 'guide', ...hooks }), { code: 'NOT_A_DEMO_WINDOW', reason: 'no_demo_window' });
  assert.ok(clock >= 10_000 && clock <= 11_000, `waited ${clock} ms`);
  assert.ok(maps > 2);

  // a browser that was already up (every kiosk: ensure never launches there) is not waited for
  maps = 0;
  let waited = false;
  const up = cdpFakes([], {
    mapWindows: async () => { maps++; return { demoPid: 77, windows: [] }; },
    sleep: async () => { waited = true; },
  });
  await assert.rejects(createBrowserOpener({ loadSettings: loadSettings(), deps: up.deps })({ mode: 'guide', ...hooks }), { code: 'NOT_A_DEMO_WINDOW', reason: 'no_demo_window' });
  assert.equal(maps, 1);
  assert.equal(waited, false);
});

test('cli: parseArgs', () => {
  assert.deepEqual(parseArgs(['start', 'open quotes', '--mode', 'do', '--watch']), { cmd: 'start', goal: 'open quotes', mode: 'do', watch: true, typed: false });
  assert.deepEqual(parseArgs(['start', 'x']), { cmd: 'start', goal: 'x', mode: 'guide', watch: false, typed: false });
  // wave 3: a typed goal; steering the running task
  assert.equal(parseArgs(['start', 'x', '--typed']).typed, true);
  assert.deepEqual(parseArgs(['steer', ' also the email ']), { cmd: 'steer', text: 'also the email', run: undefined });
  assert.ok(parseArgs(['steer', 'x'.repeat(501)]).error);
  assert.ok(parseArgs(['steer', 'x', 'nope']).error);
  assert.ok(parseArgs(['steer']).error);
  assert.ok(parseArgs(['start', 'x', '--mode=fast']).error);
  assert.ok(parseArgs(['start']).error);
  assert.deepEqual(parseArgs(['stop']), { cmd: 'stop', run: undefined });
  assert.ok(parseArgs(['stop', 'nope']).error);
  assert.ok(parseArgs(['answer', 'r-12345678', 'c1', 'allow']).error, 'answer hidden without HANDS_DEV');
  assert.deepEqual(parseArgs(['answer', 'r-12345678', 'c1', 'allow'], { dev: true }), { cmd: 'answer', run: 'r-12345678', confirm: 'c1', allow: true });
  assert.deepEqual(parseArgs(['probe', '--workspace', '7']), { cmd: 'probe', rest: ['--workspace', '7'] });
  assert.ok(parseArgs(['status', 'x']).error);
  assert.ok(parseArgs([]).error);
});

// ------------------------------------------------------------ sign_in_env (R1#15)

test('engine: sign_in_env is Hub only and staff only, and returns {cwd, env, argv}', async () => {
  const staff = { audience: 'public' };
  const hub = { value: false };
  const signIn = { cwd: '/run/x/operator-ab/cwd', env: { HOME: '/run/x/operator-ab/home', CLAUDE_CONFIG_DIR: '/run/x/operator-ab/config' }, argv: ['/usr/bin/claude', 'auth', 'login', '--claudeai'] };
  const t = setup({
    routerOver: { state: () => ({ audience: staff.audience, operator: staff.audience === 'staff' ? 'Ana' : null, provider: null }), signInEnv: () => (staff.audience === 'staff' ? signIn : null) },
    extraDeps: { isHubPeer: () => hub.value },
  });
  await t.engine.start();
  try {
    let r = await request({ op: 'sign_in_env' }, { path: t.path });
    assert.equal(r.error.code, 'NOT_ALLOWED', 'not Hub');
    hub.value = true;
    r = await request({ op: 'sign_in_env' }, { path: t.path });
    assert.equal(r.error.code, 'NOT_ALLOWED', 'public audience');
    staff.audience = 'staff';
    r = await request({ op: 'sign_in_env' }, { path: t.path });
    assert.deepEqual(r.result, signIn);
    hub.value = false;
    r = await request({ op: 'sign_in_env' }, { path: t.path });
    assert.equal(r.error.code, 'NOT_ALLOWED', 'Voice, the CLI or a brain cannot ask');
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('isHubPeer: python3 running maslow-handsctl or maslow-hubctl as its script (R2#12, strict)', () => {
  const realpath = (p) => (p === '/usr/bin/python3' ? '/usr/bin/python3.14' : p);
  const handsctl = HUB_PROGRAMS[0];
  const cmd = (argv, exe = '/usr/bin/python3.14') => ({ readFile: () => argv.join('\0') + '\0', readlink: () => exe, realpath });
  assert.equal(isHubPeer({ pid: 7 }, cmd(['/usr/bin/python3', '-I', handsctl, '--json', 'hands', 'sign-in'])), true);
  assert.equal(isHubPeer({ pid: 7 }, cmd(['/usr/bin/python3', '-I', '/usr/bin/maslow-hubctl', '--json', 'hands'])), true);
  // R3#1: without -I, PYTHONPATH or a user-site usercustomize could run first; upstream hubctl needs `-I` in its shebang
  assert.equal(isHubPeer({ pid: 7 }, cmd(['/usr/bin/python3', '/usr/bin/maslow-hubctl', '--json', 'hands'])), false);
  assert.equal(isHubPeer({ pid: 7 }, cmd(['/usr/lib/maslow-voice/venv/bin/python', '-m', 'maslow_voice.daemon'])), false);
  assert.equal(isHubPeer({ pid: 7 }, cmd(['/usr/bin/node', '/x/bin/hands.mjs', handsctl], '/usr/bin/node')), false, 'the script must be the first word after the interpreter');
  assert.equal(isHubPeer({ pid: 7 }, cmd(['/usr/bin/python3', '-c', 'evil', handsctl])), false, 'no -c');
  assert.equal(isHubPeer({ pid: 7 }, cmd(['/usr/bin/python3', '-I', handsctl], '/usr/bin/sleep')), false, 'exec -a disguise');
  assert.equal(isHubPeer(null, cmd([handsctl])), false);
  assert.equal(isHubPeer({ pid: 7 }, { readFile: () => { throw new Error('gone'); }, readlink: () => '/usr/bin/python3.14', realpath }), false);
});

test('engine: a desktop starts a knowledge index build after start (2026-12-26); a kiosk never does', async () => {
  for (const [profile, want] of [['desktop', 1], ['kiosk', 0]]) {
    let built = 0;
    const t = setup({ s: settings({ profile }), extraDeps: { kbBuild: () => { built += 1; }, kbBuildDelayMs: 0 } });
    await t.engine.start();
    try {
      for (let k = 0; k < 50 && built < want; k++) await sleep(10);
      await sleep(20);
      assert.equal(built, want, profile);
    } finally {
      await t.engine.stop();
      t.done();
    }
  }
});
