// Hands Live wiring (lib/speech/WIRING.md 1-5, 7): the `live` op and status.speech.live in
// protocol.mjs and status.mjs, the speech.live settings block, runs.mjs's LIVE_CONN, latestShot and
// lastRun taint, and the engine's controller (the overlay-only op, run events, busy, stop,
// sensitiveScreen, the day stores, Hands' own TTS with numbers as words). No network, no
// microphone, no speaker: the realtime voice itself is tested in speech-live.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validateRequest, OPS, LIVE_ACTIONS, LIVE_STATES } from '../lib/protocol.mjs';
import { liveOf, liveProblems, speechProblems, validate, defaults, LIVE_DEFAULTS } from '../lib/settings.mjs';
import { createStatus, pendingConfirm } from '../lib/server/status.mjs';
import { RunManager, LIVE_CONN, LISTEN_CONN } from '../lib/server/runs.mjs';
import * as live from '../lib/speech/live.mjs';
import { SPEECH_ERRORS } from '../lib/speech/index.mjs';
import { synthesize, espeak } from '../lib/speech/tts.mjs';
import { createEngine, liveStores, browserTabs, sensitiveScreenFrom } from '../lib/engine.mjs';
import { request, stream } from '../lib/server/socket.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import { EventEmitter } from 'node:events';

const MOCK = 'http://127.0.0.1:8765';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, n = 400) {
  for (let k = 0; k < n; k++) {
    if (pred()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ------------------------------------------------------------ protocol and status

test('protocol: the live op takes start, pause, resume, end; the states and actions are shared with live.mjs', () => {
  assert.ok(OPS.includes('live'));
  for (const action of LIVE_ACTIONS) assert.deepEqual(validateRequest({ v: 1, op: 'live', action }).req, { op: 'live', action });
  assert.equal(validateRequest({ v: 1, op: 'live', action: 'talk' }).ok, false);
  assert.equal(validateRequest({ v: 1, op: 'live' }).ok, false);
  assert.equal(live.LIVE_ACTIONS, LIVE_ACTIONS);
  assert.equal(live.LIVE_STATES, LIVE_STATES);
  assert.equal(live.LIVE_CONN, LIVE_CONN, 'one connection object for live.mjs and runs.mjs');
  assert.notEqual(LIVE_CONN, LISTEN_CONN);
  assert.ok(SPEECH_ERRORS.includes('live_unavailable'));
});

test('status: speech.live and pending_confirm are kept, checked and capped; an old speech block is unchanged', () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-live-status-'));
  try {
    const st = createStatus({ path: join(root, 'status.json') });
    assert.deepEqual(st.view({ speech: { enabled: true, state: 'idle' } }).speech, { enabled: true, state: 'idle', heard: null, error: null });
    const v = st.view({ speech: { enabled: true, state: 'idle', live: 'live', pending_confirm: { summary: `Start: ${'x'.repeat(400)}`, expires_at: 5 } } }).speech;
    assert.equal(v.live, 'live');
    assert.equal(Array.from(v.pending_confirm.summary).length, 240);
    assert.equal(v.pending_confirm.expires_at, 5);
    assert.equal(st.view({ speech: { live: 'bogus' } }).speech.live, 'off');
    assert.equal(st.view({ speech: { live: 'off', pending_confirm: { summary: 'x' } } }).speech.pending_confirm, undefined);
    assert.equal(pendingConfirm({ summary: '', expires_at: 1 }), null);
    assert.equal(st.view({ speech: { error: 'live_unavailable' } }).speech.error, 'live_unavailable');
    st.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ settings

test('settings: speech.live is on by default on a desktop with speech on (GPT realtime, ask_brain), never on a kiosk', () => {
  const d = liveOf({ profile: 'desktop', speech: { enabled: true } });
  assert.equal(d.enabled, true);
  assert.equal(d.model, 'openai/gpt-realtime-2.1');
  assert.equal(d.screen, 'ask_brain');
  assert.equal(LIVE_DEFAULTS.enabled, true);
  assert.equal(liveOf({ profile: 'kiosk', speech: { enabled: true, live: { enabled: true } } }).enabled, false);
  assert.equal(liveOf({ speech: { enabled: true } }).enabled, false, 'no profile reads as a kiosk');
  assert.equal(liveOf({ profile: 'desktop', speech: { enabled: false } }).enabled, false, 'speech is the master switch');
  assert.equal(liveOf({ profile: 'desktop', speech: { enabled: true, live: { enabled: false } } }).enabled, false);
  assert.equal(liveOf({ profile: 'desktop', speech: { enabled: true, live: { screen: 'off' } } }).screen, 'off');
  assert.equal(live.liveSettings({ profile: 'desktop', speech: { enabled: true } }, { exists: () => true, env: { HOME: '/h' } }).enabled, false, 'the kiosk flag turns it off');
  assert.equal(live.liveOf, liveOf, 'live.mjs re-exports the settings reader');
});

test('settings: speech.live is checked key by key with its ranges; unknown keys are errors', () => {
  assert.deepEqual(liveProblems({}), []);
  assert.deepEqual(liveProblems({ enabled: true, verbatimNames: false, model: 'google/gemini-4-live', visionModel: 'anthropic/claude-haiku-5.5', voice: null,
    turn: 'push', bargeIn: 'off', screen: 'off', vadSilenceMs: 200, maxSessionMin: 28, idleMin: 1, dailyBudgetUsd: 0 }), []);
  assert.deepEqual(liveProblems('x'), ['speech.live: not an object']);
  const bad = liveProblems({ enabled: 'yes', model: 'bad model', visionModel: 'x:free', voice: 7, turn: 'auto', bargeIn: 'on', screen: 'look',
    vadSilenceMs: 199, maxSessionMin: 29, idleMin: 4.5, dailyBudgetUsd: 51, other: 1 });
  for (const k of ['enabled', 'model', 'visionModel', 'voice', 'turn', 'bargeIn', 'screen', 'vadSilenceMs', 'maxSessionMin', 'idleMin', 'dailyBudgetUsd', 'other']) {
    assert.ok(bad.some((e) => e.startsWith(`speech.live.${k}:`)), k);
  }
  assert.deepEqual(speechProblems({ enabled: true, live: { idleMin: 2 } }), []);
  assert.equal(speechProblems({ live: { idleMin: 9 } }).length, 1);
  const base = { ...defaults(), allowedSites: [] };
  assert.equal(validate({ ...base, profile: 'desktop', speech: { enabled: true, live: { enabled: true, maxSessionMin: 20 } } }).ok, true);
  assert.equal(validate({ ...base, profile: 'desktop', speech: { enabled: true, live: { maxSessionMin: 60 } } }).ok, false);
});

// ------------------------------------------------------------ runs.mjs

const settings = (over = {}) => ({
  schemaVersion: 1, enabled: true, mode: 'do', allowedSites: [{ origin: MOCK, label: 'mock' }],
  provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' }, confirmByVoice: ['recordWrite'],
  killSwitch: { engaged: false, at: null, reason: null }, revision: 3, updatedAt: '', updatedBy: 'test', ...over,
});
function snap(url = `${MOCK}/odoo/sales/46`, image = null) {
  const _index = new Map([
    [1, { backendNodeId: 1001, rect: { x: 10, y: 40, w: 96, h: 40 }, attrs: { tag: 'a', href: '/odoo/customers' } }],
    [2, { backendNodeId: 1002, rect: { x: 10, y: 80, w: 96, h: 40 }, attrs: { tag: 'button', type: 'object', name: 'action_confirm' } }],
  ]);
  return {
    url, origin: new URL(url).origin, title: 'S00046', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false }, canvas: false, login: false,
    elements: [[1, 'link', 'Customers', {}], [2, 'button', 'Confirm', {}]], breadcrumb: 'Quotations', _index, frame: { targetId: 'T', sessionId: 'S', metrics: {} },
    ...(image ? { wide: { image } } : {}),
  };
}
function harness({ calls, erp = true, page = snap() } = {}) {
  const sent = [];
  const browser = {
    workspace: 4, windowAddress: '0xabc', observe: async () => page,
    riskInfo: () => ({ appRules: { startUrl: `${MOCK}/odoo`, denyPaths: [], erp }, cdpPort: 9333, backUrl: null }),
    targetRect: () => ({ x: 10, y: 80, w: 96, h: 40 }), act: async () => ({ ok: true }), checkGate: async () => ({ ok: true }),
    mediaPlaying: async () => false, close: async () => {},
  };
  const m = new RunManager({
    loadSettings: () => ({ settings: settings(), error: null, enabled: true, revision: 3 }),
    router: { providerForRun: async () => createScriptedProvider({ calls }), touch() {}, state: () => ({ audience: 'public' }) },
    openBrowser: async () => browser, watchRun: () => ({ close() {} }),
    // no peer passes: LIVE_CONN must never need one
    peerOf: async () => null, peerIs: () => false,
    appendActivity: () => {}, status: { update() {}, runActive() {} },
    onEvent: (msg) => sent.push({ msg, run: m.run }),
  });
  return { m, sent, types: () => sent.map((s) => s.msg.type) };
}
const call = (name, args) => ({ name, args });

test('runs: LIVE_CONN answers a voice card with no peer, keeps every other check, and needs a whole word count', async () => {
  const h = harness({ calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })] });
  const { run } = h.m.start(LIVE_CONN, { goal: 'confirm it', mode: 'do', origin: { by: 'voice', turn: 'turn-1' } });
  await until(() => h.types().includes('confirm'), 'the card');
  const late = Date.now() + 60_000;
  const req = (o) => ({ run, confirm: 'c1', allow: true, by: 'voice', turn_id: 'turn-2', heard_at: late, ...o });
  for (const w of [null, undefined, 0, 1.5, '1']) await assert.rejects(h.m.answer(LIVE_CONN, req({ utterance_words: w })), { code: 'ANSWER_STALE' }, String(w));
  await assert.rejects(h.m.answer(LIVE_CONN, req({ utterance_words: 1, heard_at: Date.now() - 1 })), { code: 'ANSWER_STALE' }, 'heard before the card ended');
  await assert.rejects(h.m.answer(LIVE_CONN, req({ utterance_words: 1, turn_id: 'turn-1' })), { code: 'ANSWER_STALE' }, 'the same turn');
  await assert.rejects(h.m.answer(LIVE_CONN, req({ utterance_words: 9 })), { code: 'ANSWER_STALE' }, 'too long');
  // another process claiming voice still needs to be Voice
  await assert.rejects(h.m.answer({ peer: async () => null }, req({ utterance_words: 1 })), { code: 'NOT_ALLOWED' });
  const r = await h.m.answer(LIVE_CONN, req({ utterance_words: 1 }));
  assert.equal(r.by, 'voice');
  await until(() => h.types().includes('done'), 'the end');
});

test('runs: LIVE_CONN answers a question only with a word count; steer and resume need no peer', async () => {
  const h = harness({ erp: false, page: snap('http://127.0.0.1:8765/shop'), calls: [call('ask', { say: 'Which one?', options: ['Customers', 'Confirm'] }), call('done', { say: 'ok' })] });
  const { run } = h.m.start(LIVE_CONN, { goal: 'pick a colour', mode: 'do', origin: { by: 'voice' } });
  await until(() => h.types().includes('question'), 'the question');
  const q = h.sent.find((s) => s.msg.type === 'question').msg;
  await assert.rejects(h.m.answer(LIVE_CONN, { run, question: q.id, option: q.options[0].id, by: 'voice', utterance_words: null }), { code: 'ANSWER_STALE' });
  const steer = await h.m.steer(LIVE_CONN, { run, text: 'the blue one', by: 'voice' });
  assert.equal(steer.n, 1);
  assert.equal(h.sent.find((s) => s.msg.type === 'steered').msg.by, 'voice');
  await until(() => h.types().includes('done'), 'the end');
});

test('runs: resume from LIVE_CONN needs no peer; another voice claim still does', async () => {
  const h = harness({ erp: false, page: snap('http://127.0.0.1:8765/shop'), calls: [call('ask', { say: 'Which?', options: ['Customers', 'Confirm'] }), call('done', { say: 'ok' })] });
  const { run } = h.m.start(LIVE_CONN, { goal: 'x', mode: 'do', origin: { by: 'voice' } });
  await until(() => h.types().includes('question'), 'the question');
  h.m.run.pause = { by: 'voice' };
  await assert.rejects(h.m.resume({ peer: async () => null }, { run, by: 'voice' }), { code: 'NOT_ALLOWED' });
  h.m.run.pause = null;
  assert.deepEqual(await h.m.resume(LIVE_CONN, { run, by: 'voice' }), { state: 'waiting' });
  h.m.stop(null, { run, by: 'cli' });
  await until(() => h.types().includes('stopped') || h.types().includes('done'), 'the end');
});

test('runs: latestShot is null with no run or no pixels, {blocked} for a tainted run, the image otherwise; lastRun keeps the taint', async () => {
  const image = { mime: 'image/png', data: 'AAAA' };
  const clean = harness({ erp: false, page: snap('http://127.0.0.1:8765/shop', image), calls: [call('ask', { say: 'Which?', options: ['Customers', 'Confirm'] }), call('done', { say: 'ok' })] });
  assert.equal(clean.m.latestShot(), null);
  const { run } = clean.m.start(LIVE_CONN, { goal: 'x', mode: 'do', origin: { by: 'voice' } });
  await until(() => clean.types().includes('question'), 'the question');
  assert.deepEqual(clean.m.latestShot(), { dataUrl: 'data:image/png;base64,AAAA' });
  assert.ok(clean.m.run.urls.has('http://127.0.0.1:8765/shop'));
  clean.m.stop(null, { run, by: 'cli' });
  await until(() => clean.m.run === null, 'the end');
  assert.equal(clean.m.latestShot(), null);
  assert.equal(clean.m.lastRun.tainted, false);

  const erp = harness({ calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })] });
  erp.m.start(LIVE_CONN, { goal: 'confirm', mode: 'do', origin: { by: 'voice' } });
  await until(() => erp.types().includes('confirm'), 'the card');
  assert.deepEqual(erp.m.latestShot(), { blocked: true });
  erp.m.stop(null, { run: erp.m.run.id, by: 'cli' });
  await until(() => erp.m.run === null, 'the end');
  // the end event went out while runs.run was still the run (live reads its taint then)
  const end = erp.sent.find((s) => ['stopped', 'done', 'failed'].includes(s.msg.type));
  assert.ok(end.run && end.run.tainted === true);
  assert.equal(erp.m.lastRun.tainted, true);
  assert.ok(erp.m.lastRun.urls.has(`${MOCK}/odoo/sales/46`));
});

// ------------------------------------------------------------ engine helpers

test('engine: sensitiveScreen is true for an ERP tab or window or a tainted run still showing, null when unknown, false otherwise', async () => {
  const erp = () => ({ origins: ['https://erp.example.com'], hosts: ['erp.example.com'], known: true });
  const base = { erp, clients: async () => [{ title: 'Notes', class: 'foot' }], tabs: async () => [{ url: 'https://example.org/' }], run: () => null };
  assert.equal(await sensitiveScreenFrom(base), false);
  assert.equal(await sensitiveScreenFrom({ ...base, tabs: async () => [{ url: 'https://erp.example.com/odoo/sales' }] }), true, 'any ERP tab');
  assert.equal(await sensitiveScreenFrom({ ...base, clients: async () => [{ title: 'x', class: 'chrome-erp.example.com__-Default' }] }), true, 'an ERP app window');
  assert.equal(await sensitiveScreenFrom({ ...base, erp: () => ({ origins: [], hosts: [], known: false }) }), null);
  assert.equal(await sensitiveScreenFrom({ ...base, clients: async () => { throw new Error('no hyprland'); } }), null);
  assert.equal(await sensitiveScreenFrom({ ...base, tabs: async () => 'nope' }), null);
  assert.equal(await sensitiveScreenFrom({ ...base, erp: () => { throw new Error('x'); } }), null);
  const shown = { tainted: true, urls: new Set(['https://example.org/']) };
  assert.equal(await sensitiveScreenFrom({ ...base, run: () => shown }), true, 'a tainted run\'s page is still open');
  assert.equal(await sensitiveScreenFrom({ ...base, run: () => ({ erpTouched: true, urls: new Set(['https://gone.example/']) }) }), false, 'its pages are closed');
  assert.equal(await sensitiveScreenFrom({ ...base, run: () => ({ tainted: true }) }), true, 'a run that kept no pages counts as showing');
  // voice-wire review #9: the same page with another hash or query is still that page
  const moved = { tainted: true, urls: new Set(['https://example.org/inbox?id=1#top']) };
  for (const url of ['https://example.org/inbox', 'https://example.org/inbox?id=2', 'https://example.org/inbox#msg-9']) {
    assert.equal(await sensitiveScreenFrom({ ...base, tabs: async () => [{ url }], run: () => moved }), true, url);
  }
  assert.equal(await sensitiveScreenFrom({ ...base, tabs: async () => [{ url: 'https://example.org/other' }], run: () => moved }), false, 'another page');
  assert.equal(await sensitiveScreenFrom({ ...base, tabs: async () => [{ url: 'not a url' }], run: () => ({ tainted: true, urls: new Set(['not a url']) }) }), true, 'an odd address still matches exactly');
});

test('engine: browserTabs reads the Hands browser\'s pages; none when no browser; throws when the list is unreadable', async () => {
  const readPort = () => ({ port: 9333, browserPath: '/devtools/browser/x' });
  const reply = (body, ok = true) => async (url) => {
    assert.equal(url, 'http://127.0.0.1:9333/json/list');
    return { ok, text: async () => JSON.stringify(body) };
  };
  assert.deepEqual(await browserTabs({ env: {}, readPort: () => null }), []);
  assert.deepEqual(await browserTabs({ env: {}, readPort, fetch: reply([{ type: 'page', url: 'https://a/', title: 'A' }, { type: 'service_worker', url: 'https://b/' }]) }), [{ url: 'https://a/', title: 'A' }]);
  assert.deepEqual(await browserTabs({ env: {}, readPort, fetch: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } }), [], 'a port file left behind');
  await assert.rejects(browserTabs({ env: {}, readPort, fetch: async () => { throw new Error('timeout'); } }));
  await assert.rejects(browserTabs({ env: {}, readPort, fetch: reply({ not: 'a list' }) }));
  await assert.rejects(browserTabs({ env: {}, readPort, fetch: reply([], false) }));
});

test('engine: the live day stores live under the state dir (0600), one for the spend and one for the estimate', () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-live-stores-'));
  try {
    const env = { MASLOW_HANDS_STATE_DIR: join(root, 'state') };
    const clock = { now: () => new Date(2026, 11, 26, 12).getTime() };
    const a = liveStores({ env, clock });
    assert.equal(a.budget.spent(), 0);
    a.budget.charge(0.25);
    a.estimates.add(0.1);
    const f = join(root, 'state', 'live-spend.json');
    assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), { day: '2026-12-26', usd: 0.25 });
    assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'state', 'live-estimate.json'), 'utf8')).usd, 0.1);
    const b = liveStores({ env, clock });
    assert.equal(b.budget.spent(), 0.25, 'survives an engine restart');
    assert.equal(b.estimates.get(), 0.1);
    const tomorrow = liveStores({ env, clock: { now: () => new Date(2026, 11, 27, 0, 1).getTime() } });
    assert.equal(tomorrow.budget.spent(), 0, 'a new day starts at 0');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('tts: numbers are spoken as words, by the TTS voice and by espeak-ng', async () => {
  const bodies = [];
  const fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: false, status: 500, headers: new Headers(), body: null, text: async () => '' };
  };
  await assert.rejects(synthesize({ text: 'The total is $1,078.97.', model: 'google/gemini-3.8-flash-tts', key: 'k', fetch }));
  assert.equal(bodies[0].input, 'The total is one thousand seventy-eight dollars and ninety-seven cents.');
  const written = [];
  const spawn = () => {
    const c = new EventEmitter();
    c.stdin = Object.assign(new EventEmitter(), { write(b) { written.push(String(b)); return true; }, end(b) { if (b) written.push(String(b)); queueMicrotask(() => c.emit('close', 0, null)); } });
    c.kill = () => {};
    return c;
  };
  await espeak({ text: 'Pay 14 now', spawn }).done;
  assert.match(written.join(''), /Pay fourteen now/);
});

// ------------------------------------------------------------ the engine

const DESKTOP = { profile: 'desktop', access: { bootMode: 'browser' }, speech: { enabled: true } };
/** A push-to-talk stand-in: no recorder, no player (it records what it was asked to say). */
function fakeSpeech() {
  const f = {
    said: [], listens: [],
    view: () => ({ enabled: true, state: 'idle', heard: null, error: null }),
    listen(a) { f.listens.push(a); return { state: 'idle' }; },
    async speak(say) { f.said.push(say); },
    close() {},
  };
  return f;
}
function engineRig({ over = DESKTOP, live: liveFake = undefined, liveDeps = undefined, speech = fakeSpeech() } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hands-live-'));
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state'), HOME: root, XDG_STATE_HOME: join(root, 'xdg') };
  const peer = { value: null };
  const s = { ...settings({ confirmByVoice: [] }), ...over };
  const engine = createEngine({
    env,
    deps: {
      loadSettings: () => ({ settings: s, error: null, enabled: true, revision: s.revision }),
      router: { start: async () => {}, close: async () => {}, touch() {}, state: () => ({ audience: 'public', operator: null, provider: null }),
        providerForRun: async () => createScriptedProvider({ calls: [] }) },
      gateCheck: async () => ({ ok: false, reason: 'presenter_off' }),
      watchRun: () => ({ close() {} }),
      peerOf: async () => peer.value,
      peerIs: (p, role) => p?.role === role,
      appendActivity: () => {},
      speech,
      ...(liveFake ? { live: liveFake } : {}),
      ...(liveDeps ? { liveDeps } : {}),
      log: { info() {} },
    },
  });
  const path = join(env.MASLOW_HANDS_RUNTIME_DIR, 'hands.sock');
  return { engine, path, peer, speech, req: (r) => request({ v: 1, ...r }, { path }), done: () => rmSync(root, { recursive: true, force: true }) };
}
async function overlay(t) {
  const msgs = [];
  t.peer.value = { pid: 1, exe: '/usr/bin/quickshell' };
  const conn = stream({ v: 1, op: 'subscribe', run: '*', ui: true }, { path: t.path, onMessage: (m) => msgs.push(m) });
  await until(() => msgs.length > 0, 'the subscribe reply');
  assert.equal(msgs[0].ok, true, JSON.stringify(msgs[0]));
  t.peer.value = null;
  let id = 100;
  const ask = async (body) => {
    const n = (id += 1);
    conn.send({ v: 1, ...body, id: n });
    await until(() => msgs.some((m) => m.id === n && typeof m.ok === 'boolean'), `reply ${n}`);
    return msgs.find((m) => m.id === n && typeof m.ok === 'boolean');
  };
  return { conn, msgs, ask };
}
function fakeLive() {
  const f = {
    state: 'off', actions: [], events: [], pushes: [], shut: 0, gone: 0, rechecks: 0,
    settingsChanged() { f.rechecks += 1; },
    view: () => ({ live: f.state, error: null }),
    action(name, from) { f.actions.push({ name, from }); return { live: f.state }; },
    push(a) { f.pushes.push(a); return f.state === 'live'; },
    onRunEvent(msg) { f.events.push(msg.type); },
    active: () => ['live', 'paused', 'rotating', 'connecting'].includes(f.state),
    overlayGone() { f.gone += 1; },
    async shutdown() { f.shut += 1; },
  };
  return f;
}

test('engine: live is the overlay\'s only; listen feeds it while it is on; busy while live or rotating; stop shuts it first', async () => {
  const L = fakeLive();
  const t = engineRig({ live: L });
  await t.engine.start();
  try {
    for (const role of [null, 'hub', 'cli', 'voice']) {
      t.peer.value = role ? { pid: 9, role } : null;
      const r = await t.req({ op: 'live', action: 'start' });
      assert.equal(r.error?.code, 'NOT_OVERLAY', String(role));
    }
    t.peer.value = null;
    const ui = await overlay(t);
    assert.equal((await ui.ask({ op: 'live', action: 'start' })).ok, true);
    assert.equal(L.actions[0].name, 'start');
    assert.equal((await ui.ask({ op: 'live', action: 'jump' })).error.code, 'INVALID_REQUEST');
    L.state = 'live';
    const held = await ui.ask({ op: 'listen', action: 'start' });
    assert.deepEqual(held.result, { state: 'idle', live: 'live' }, 'push-to-talk went into the live buffer');
    assert.deepEqual(L.pushes, ['start']);
    // voice-wire review #3: a cancelled hold closes the session's gate too
    assert.deepEqual((await ui.ask({ op: 'listen', action: 'cancel' })).result, { state: 'idle', live: 'live' });
    assert.deepEqual(L.pushes, ['start', 'cancel']);
    assert.equal(t.engine.busy(), true);
    L.state = 'paused';
    assert.equal(t.engine.busy(), false);
    L.state = 'rotating';
    assert.equal(t.engine.busy(), true);
    L.state = 'off';
    assert.equal(t.engine.busy(), false);
    assert.equal((await t.req({ op: 'status' })).result.speech.live, 'off', 'on in settings here: the overlay takes taps');
    // voice-wire review #6: status, reload and listen re-check the live setting (a fallback clears)
    const before = L.rechecks;
    await t.req({ op: 'status' });
    assert.equal(L.rechecks, before + 1, 'status re-checks');
    t.peer.value = { pid: 9, role: 'hub' };
    await t.req({ op: 'reload' });
    t.peer.value = null;
    assert.equal(L.rechecks, before + 2, 'reload re-checks');
    await ui.ask({ op: 'listen', action: 'stop' });
    assert.equal(L.rechecks, before + 3, 'listen re-checks');
    ui.conn.close();
    await until(() => L.gone === 1, 'the overlay gone');
  } finally {
    await t.engine.stop();
    t.done();
  }
  assert.equal(L.shut, 1);
});

test('voice-wire review2 N1: while live holds the session a hold never starts a plain push-to-talk recording', async () => {
  const L = fakeLive();
  const t = engineRig({ live: L });
  await t.engine.start();
  try {
    const ui = await overlay(t);
    // live.push refuses these states (fakeLive accepts only live); the plain recorder must not run either
    for (const st of ['rotating', 'connecting', 'paused']) {
      L.state = st;
      for (const action of ['start', 'stop']) {
        const r = await ui.ask({ op: 'listen', action });
        assert.equal(r.ok, true, `${st} ${action}`);
        assert.deepEqual(r.result, { state: 'idle', live: st }, `${st} ${action}`);
      }
    }
    assert.deepEqual(t.speech.listens, [], 'no plain recording while live is active');
    L.state = 'off';
    await ui.ask({ op: 'listen', action: 'start' });
    assert.deepEqual(t.speech.listens, ['start'], 'live off: plain push-to-talk as before');
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('engine: every run event reaches live, and nothing is spoken by push-to-talk while live holds the session', async () => {
  const L = fakeLive();
  const t = engineRig({ live: L });
  t.engine.runs.d.onEvent({ v: 1, type: 'done', run: 'r-1', say: 'Done.' });
  assert.deepEqual(L.events, ['done']);
  await sleep(10);
  assert.deepEqual(t.speech.said, ['Done.'], 'live off: push-to-talk speaks the result as before');
  L.state = 'live';
  t.engine.runs.d.onEvent({ v: 1, type: 'question', run: 'r-1', say: 'Which one?' });
  L.state = 'paused';
  t.engine.runs.d.onEvent({ v: 1, type: 'failed', run: 'r-1', say: 'No.' });
  assert.deepEqual(L.events, ['done', 'question', 'failed']);
  await sleep(10);
  assert.deepEqual(t.speech.said, ['Done.'], 'nothing spoken twice while live holds the session');
  await t.engine.stop();
  t.done();
});

test('engine: status.speech.live is missing where live is off in settings, and a failed open reports live_unavailable', async () => {
  const off = engineRig({ over: { profile: 'desktop', access: { bootMode: 'browser' }, speech: { enabled: true, live: { enabled: false } } } });
  await off.engine.start();
  try {
    const sp = (await off.req({ op: 'status' })).result.speech;
    assert.equal(sp.live, undefined);
  } finally {
    await off.engine.stop();
    off.done();
  }
  const t = engineRig({ liveDeps: { readKey: async () => ({ state: 'no_key' }), aec: async () => false } });
  await t.engine.start();
  try {
    const ui = await overlay(t);
    const r = await ui.ask({ op: 'live', action: 'start' });
    assert.equal(r.ok, true, JSON.stringify(r));
    await until(() => t.engine.status.get().speech.live === 'fallback', 'the fallback');
    assert.equal(t.engine.status.get().speech.error, 'live_unavailable');
    ui.conn.close();
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('voice-wire review2 N2: status.json says this engine reads speech.live, whether live is on or off', () => {
  const fs = { mkdirSync() {}, writeFileSync() {}, renameSync() {} };
  const st = createStatus({ path: '/x/status.json', fs, timers: { setInterval: () => 0, clearInterval() {} } });
  try {
    assert.equal(st.get().speechLive, true);
    st.update({ speech: { enabled: false, state: 'idle', heard: null, error: null } });
    assert.equal(st.get().speechLive, true, 'kept when speech changes');
    // Hub's check: lib/speech/live.mjs is there and settings.mjs knows the key
    // hub/hands.py is in img-kiosk-nyc-config only (maslow-hub helper/hands.py is its copy), not in maslow-os hands/
    const hubPy = new URL('../hub/hands.py', import.meta.url);
    if (existsSync(hubPy)) assert.ok(readFileSync(hubPy, 'utf8').includes('value.get("speechLive") is True'));
    assert.ok(statSync(new URL('../lib/speech/live.mjs', import.meta.url)).isFile());
    assert.match(readFileSync(new URL('../lib/settings.mjs', import.meta.url), 'utf8'), /case\s+['"]live['"]\s*:/);
  } finally {
    st.close();
  }
});
