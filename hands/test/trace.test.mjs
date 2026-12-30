// trace.v1 (Experiment A, maslowd r8 §7): the writer (lib/trace.mjs), its privacy rules per
// profile, pruning, that it never throws into a caller, the run and engine hooks (observe only:
// the same events with a broken tracer), the `trace` op, and bin/maslow-trace list/show/mark.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, utimesSync, existsSync, readdirSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createTracer, cleanFields, runStateOf, traceProfile, buildInfo, readTrace, summarize, listTraces, markTrace,
  showTrace, resolveTraceId, parseSince, TRACE_V, TRACE_KEEP_DAYS, TRACE_TEXT_MAX, MAX_RUN_EVENTS,
} from '../lib/trace.mjs';
import { traceDir } from '../lib/paths.mjs';
import { validateRequest, OPS, TRACE_HEAD_EVENTS } from '../lib/protocol.mjs';
import { RunManager } from '../lib/server/runs.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import { createEngine } from '../lib/engine.mjs';
import { request } from '../lib/server/socket.mjs';

const BIN = fileURLToPath(new URL('../bin/maslow-trace', import.meta.url));
const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'hands-trace-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const clockAt = (start = 1_767_000_000_000) => {
  const c = { t: start, now: () => c.t, add: (ms) => { c.t += ms; } };
  return c;
};
const lines = (file) => readTrace(file);
const RUN = 'r-0000abcd';

test('writer: header, events, end summary; dir 0700, files 0600', async (t) => {
  const d = tmp(t);
  const dir = join(d, 'trace');
  const clock = clockAt();
  const tr = createTracer({ dir, clock, profile: () => 'desktop', build: { engine: '0.1.0', packaged: false }, models: () => ({ brain: 'scripted' }),
    flags: () => ({ dev: false }), mem: () => ({ rss: 50e6, free: 3e9 }), pid: 77 });
  tr.begin(RUN, 'run', { profile: 'desktop', source: 'voice', mode: 'do', turn: 'turn-123', goal: 'never stored' });
  tr.runEvent(RUN, { type: 'accepted', mode: 'do' });
  clock.add(1200);
  tr.runEvent(RUN, { type: 'step', n: 1, phase: 'act', say: 'Opening the quote', action: { kind: 'click', label: 'Confirm' }, risk: 'auto' });
  clock.add(300);
  tr.event(RUN, 'said', { head: 'voice', chars: 12 });
  clock.add(500);
  tr.runEvent(RUN, { type: 'done', say: 'It is done', answer: 'Total is 42' });
  tr.end(RUN, { outcome: 'done', n_steps: 1 });
  await tr.flush();

  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const file = join(dir, `${RUN}.jsonl`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const r = lines(file);
  assert.equal(r[0].v, TRACE_V);
  assert.equal(r[0].trace_id, RUN);
  assert.equal(r[0].kind, 'run');
  assert.equal(r[0].profile, 'laptop');
  assert.deepEqual(r[0].build, { engine: '0.1.0', packaged: false });
  assert.deepEqual(r[0].models, { brain: 'scripted' });
  assert.deepEqual(r[0].mem, { rss: 50e6, free: 3e9 });
  assert.equal(r[0].turn, 'turn-123');
  assert.equal(r[0].goal, undefined, 'the goal is never in a trace');
  assert.deepEqual(r.slice(1).map((x) => x.ev), ['intent.accepted', 'step', 'said', 'run.done', 'end']);
  const step = r[2];
  assert.equal(step.kind, 'click');
  assert.equal(step.first, true);
  assert.equal(step.say, undefined);
  assert.equal(step.label, undefined);
  assert.equal(r[4].answer_chars, 11);
  assert.ok(!JSON.stringify(r).includes('Total is 42') && !JSON.stringify(r).includes('Opening'), 'no page or model text');
  const end = r.at(-1);
  assert.equal(end.ms_total, 2000);
  assert.equal(end.ms_accepted, 0);
  assert.equal(end.ms_first_step, 1200);
  assert.equal(end.ms_first_said, 1500);
  assert.equal(end.outcome, 'done');
  assert.deepEqual(tr.openIds(), []);
});

test('privacy: the person\'s words only on the laptop profile; never page text, secrets or URL paths', async (t) => {
  const d = tmp(t);
  const say = 'please open https://shop.example.com/cart?id=42 for me';
  const write = async (profile, { flip, name = String(profile) } = {}) => {
    const dir = join(d, name);
    let p = profile;
    const tr = createTracer({ dir, profile: () => (typeof p === 'function' ? p() : p), pid: 1 });
    tr.begin(RUN, 'run', {});
    if (flip) p = flip;
    tr.event(RUN, 'turn.final', { head: 'voice', text: say, turn: 't1' });
    tr.event(RUN, 'said', { head: 'voice', text: 'the answer quoted from the page' });
    tr.event(RUN, 'brain', { model: 'anthropic/claude', url: 'https://x.example/a/b', host: 'https://erp.example.com/odoo/sales/4?x=1', reason: 'see https://a.example/p/q', token: 'sk-123', say: 'model text' });
    await tr.flush();
    return lines(join(dir, `${RUN}.jsonl`));
  };
  const lap = await write('desktop');
  assert.equal(lap[0].profile, 'laptop');
  assert.equal(lap[1].text, 'please open shop.example.com for me', 'kept, with the URL reduced to its host');
  assert.equal(lap[1].chars, Array.from(say).length);
  assert.equal(lap[1].words, 5);
  assert.equal(lap[2].text, undefined, 'what the voice said is length only, even on the laptop');
  assert.equal(lap[2].chars, 31);
  assert.equal(lap[3].host, 'erp.example.com');
  assert.equal(lap[3].reason, 'see a.example');
  assert.equal(lap[3].model, 'anthropic/claude');
  for (const k of ['url', 'token', 'say']) assert.equal(lap[3][k], undefined, k);

  for (const [name, prof, opts] of [['kiosk', 'kiosk', {}], ['unknown', 'nonsense', {}], ['throws', () => { throw new Error('settings'); }, {}],
    ['flipped', 'desktop', { flip: 'kiosk' }]]) {
    const r = await write(prof, { ...opts, name });
    assert.equal(r[1].text, undefined, `${name}: no words`);
    assert.equal(r[1].chars, Array.from(say).length, `${name}: length kept`);
    assert.ok(!JSON.stringify(r).includes('please open'), name);
  }
  const long = 'word '.repeat(400);
  const dir = join(d, 'long');
  const tr = createTracer({ dir, profile: () => 'desktop', pid: 1 });
  tr.begin(RUN, 'run', {});
  tr.event(RUN, 'turn.final', { text: long });
  await tr.flush();
  assert.ok(Array.from(lines(join(dir, `${RUN}.jsonl`))[1].text).length <= TRACE_TEXT_MAX);
});

test('cleanFields: keys, nesting, lists, numbers; traceProfile and runStateOf', () => {
  assert.deepEqual(cleanFields({ ok: true, n: 1.23456, bad: NaN, Upper: 1, nested: { a: 1, deep: { b: 2 } }, list: [1, 'x', { o: 1 }], t: 5, ev: 'x', note: 'n' }),
    { ok: true, n: 1.235, nested: { a: 1 }, list: [1, 'x'] });
  assert.equal(cleanFields({ s: 'x'.repeat(200) }).s.length, 64);
  assert.equal(cleanFields({ turn: 't'.repeat(128) }).turn.length, 128);
  assert.equal(traceProfile('desktop'), 'laptop');
  for (const p of ['kiosk', undefined, 'laptop', null]) assert.equal(traceProfile(p), 'kiosk');
  assert.equal(runStateOf(null), 'idle');
  assert.equal(runStateOf({ finished: true }), 'idle');
  assert.equal(runStateOf({}), 'busy');
  assert.equal(runStateOf({ confirm: {} }), 'card');
  assert.equal(runStateOf({ question: {} }), 'question');
  assert.equal(runStateOf({ pause: {}, confirm: {} }), 'paused');
  assert.equal(runStateOf({ awaitingTouch: true }), 'waiting_touch');
});

test('cards withdrawn and offered again, steer delivery, utterances while busy', async (t) => {
  const d = tmp(t);
  const clock = clockAt();
  let state = 'card';
  const tr = createTracer({ dir: d, clock, profile: () => 'kiosk', current: () => ({ id: RUN, state }), pid: 1 });
  tr.begin(RUN, 'run', {});
  tr.runEvent(RUN, { type: 'confirm', id: 'c1', category: 'recordWrite', confirmBy: 'touch_only', title: 'Confirm S00046?' });
  clock.add(2000);
  tr.ambient('turn.final', { head: 'voice', chars: 20 });
  tr.runEvent(RUN, { type: 'answered', id: 'c1', allow: false, by: 'steer' });
  tr.runEvent(RUN, { type: 'steered', by: 'voice', n: 1, text: 'use the other customer' });
  state = 'busy';
  clock.add(700);
  tr.steersDelivered(RUN, 1);
  tr.event(RUN, 'brain.turn', { ms: 900, steered: true, ok: true, tool: 'click' });
  clock.add(3000);
  tr.runEvent(RUN, { type: 'confirm', id: 'c2', category: 'recordWrite', confirmBy: 'touch_only' });
  clock.add(1000);
  tr.runEvent(RUN, { type: 'answered', id: 'c2', allow: true, by: 'touch' });
  tr.runEvent(RUN, { type: 'question', id: 'q1', options: [{ id: 'o1', label: 'A page label' }] });
  tr.runEvent(RUN, { type: 'answered', id: 'q1', by: 'timeout' });
  tr.end(RUN, { outcome: 'done' });
  await tr.flush();
  const r = lines(join(d, `${RUN}.jsonl`));
  const by = (ev) => r.filter((x) => x.ev === ev);
  assert.equal(by('turn.final')[0].run_state, 'card');
  assert.equal(by('card.withdrawn')[0].ms_open, 2000);
  assert.equal(by('steered')[0].text, undefined);
  assert.equal(by('steer.delivered')[0].ms_waited, 700);
  assert.equal(by('card.shown')[1].reoffered, true);
  assert.equal(by('card.shown')[1].after, 'c1');
  assert.equal(by('card.shown')[1].ms_since_withdrawn, 3700);
  assert.equal(by('card.answered')[0].allow, true);
  assert.equal(by('question.asked')[0].n_options, 1);
  assert.equal(by('question.expired').length, 1);
  assert.ok(!JSON.stringify(r).includes('A page label') && !JSON.stringify(r).includes('S00046') && !JSON.stringify(r).includes('other customer'));
  const end = r.at(-1);
  assert.deepEqual(end.turns_over, { card: 1 });
  assert.equal(end.cards_withdrawn, 1);
  assert.equal(end.cards_reoffered, 1);
  assert.equal(end.cards_expired, 1);
  assert.equal(end.steers, 1);
});

test('ambient: no run goes to the engine-day trace; handled requests go to the right trace', async (t) => {
  const d = tmp(t);
  const clock = clockAt(new Date(2026, 11, 30, 10).getTime());
  let cur = null;
  const tr = createTracer({ dir: d, clock, current: () => cur, pid: 4242 });
  tr.engineStart();
  tr.ambient('turn.final', { head: 'voice', chars: 3, turn: 'T9' });
  tr.handled({ op: 'start', head: 'voice', by: 'voice', ok: false, code: 'HANDS_OFF', ms: 2 });
  tr.begin(RUN, 'run', { turn: 'T9' });
  cur = { id: RUN, state: 'question' };
  tr.handled({ op: 'start', head: 'voice', by: 'voice', ok: true, ms: 3, run: RUN });
  tr.handled({ op: 'steer', head: 'live', by: 'voice', before: { id: RUN, state: 'question' }, ok: true, ms: 1 });
  tr.handled({ op: 'start', head: 'typed', by: 'typed', before: { id: RUN, state: 'question' }, ok: false, code: 'HANDS_BUSY', ms: 0 });
  tr.engineStop();
  await tr.flush();
  const eng = lines(join(d, 'e-20261230-4242.jsonl'));
  assert.equal(eng[0].kind, 'engine');
  assert.deepEqual(eng.slice(1).map((x) => x.ev), ['engine.start', 'turn.final', 'utterance.handled']);
  assert.equal(eng[1].mem.rss > 0, true);
  assert.equal(eng[2].run_state, 'idle');
  assert.equal(eng[3].code, 'HANDS_OFF');
  const run = lines(join(d, `${RUN}.jsonl`));
  const h = run.filter((x) => x.ev === 'utterance.handled');
  assert.deepEqual(h.map((x) => [x.op, x.run_state, x.ok, x.code ?? null]), [['start', 'idle', true, null], ['steer', 'question', true, null], ['start', 'question', false, 'HANDS_BUSY']]);
  assert.equal(run.at(-1).ev, 'engine.stop', 'engine stop while a run is open lands in the run');
  // show merges the engine-day turn.final that carried the run's turn id
  const shown = showTrace(d, RUN);
  assert.ok(shown.some((x) => x.ev === 'turn.final' && x.from === 'engine'));
});

test('prune: older than 30 days removed at start and at most daily after; open traces stay', async (t) => {
  const d = tmp(t);
  const clock = clockAt();
  const old = join(d, 'r-00000001.jsonl');
  const fresh = join(d, 'r-00000002.jsonl');
  const other = join(d, 'notes.txt');
  for (const f of [old, fresh, other]) writeFileSync(f, '{}\n');
  const past = (clock.t - (TRACE_KEEP_DAYS + 1) * 86400_000) / 1000;
  utimesSync(old, past, past);
  utimesSync(other, past, past);
  const tr = createTracer({ dir: d, clock, pid: 1 });
  tr.engineStart();
  await tr.flush();
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(other), true, 'only trace files are pruned');
  // a second old file within the day is left until the next day's prune (begin triggers it)
  const old2 = join(d, 'r-00000003.jsonl');
  writeFileSync(old2, '{}\n');
  utimesSync(old2, past, past);
  tr.begin('r-00000004', 'run', {});
  await tr.flush();
  assert.equal(existsSync(old2), true);
  clock.add(86400_000 + 1);
  tr.begin('r-00000005', 'run', {});
  await tr.flush();
  assert.equal(existsSync(old2), false);
  // an open trace is never removed, however old its file looks
  utimesSync(join(d, 'r-00000004.jsonl'), past, past);
  assert.equal(await tr.prune(), 0);
  assert.equal(existsSync(join(d, 'r-00000004.jsonl')), true);
});

test('engine-day traces: a new day ends the last one, and a long-running engine prunes its own after 30 days', async (t) => {
  const d = tmp(t);
  const clock = clockAt();
  const tr = createTracer({ dir: d, clock, pid: 42, profile: () => 'desktop' });
  const day = (ms) => {
    const x = new Date(ms);
    return `${x.getFullYear()}${String(x.getMonth() + 1).padStart(2, '0')}${String(x.getDate()).padStart(2, '0')}`;
  };
  const first = `e-${day(clock.t)}-42`;
  tr.engineStart();
  tr.ambient('turn.final', { text: 'open the weather page' });
  clock.add(86400_000);
  tr.ambient('turn.final', { text: 'and the news' });
  await tr.flush();
  const second = `e-${day(clock.t)}-42`;
  assert.deepEqual(tr.openIds(), [second], 'only today\'s engine trace stays open');
  const ended = lines(join(d, `${first}.jsonl`));
  assert.equal(ended.at(-1).ev, 'end');
  assert.equal(ended.at(-1).turns, 1);
  // 45 days on with no restart, writing every day: nothing older than 30 days is left
  for (let i = 0; i < 45; i += 1) {
    clock.add(86400_000);
    tr.ambient('turn.final', { text: 'hello' });
  }
  await tr.flush();
  assert.equal(tr.openIds().length, 1);
  await tr.prune();
  const left = readdirSync(d).filter((n) => n.startsWith('e-')).sort();
  assert.equal(existsSync(join(d, `${first}.jsonl`)), false);
  assert.equal(existsSync(join(d, `${second}.jsonl`)), false);
  assert.ok(left.length <= TRACE_KEEP_DAYS + 2, `kept ${left.length}`);
  // an idle engine whose day is long past: pruned by its day even while still open, never recreated
  const idle = createTracer({ dir: d, clock, pid: 7 });
  idle.ambient('engine.start', {});
  const idleId = idle.openIds()[0];
  clock.add((TRACE_KEEP_DAYS + 2) * 86400_000);
  await idle.flush();
  await idle.prune();
  await idle.flush();
  assert.equal(existsSync(join(d, `${idleId}.jsonl`)), false);
  assert.deepEqual(idle.openIds(), []);
});

test('never throws: unwritable dir, throwing callbacks, bad ids; one debug line', async (t) => {
  const d = tmp(t);
  const blocker = join(d, 'file');
  writeFileSync(blocker, 'x');
  const dbg = [];
  const boom = () => { throw new Error('boom'); };
  const tr = createTracer({ dir: join(blocker, 'trace'), clock: { now: boom }, profile: boom, models: boom, flags: boom, current: boom, mem: boom, debug: (...a) => dbg.push(a), pid: 1 });
  assert.doesNotThrow(() => {
    tr.engineStart();
    tr.begin(RUN, 'run', {});
    tr.begin('../../etc/passwd', 'run', {});
    tr.event(RUN, 'turn.final', { text: 'hi' });
    tr.event(RUN, 'Bad Event!', {});
    tr.event('r-ffffffff', 'step', {});
    tr.runEvent(RUN, null);
    tr.runEvent(RUN, { type: 'answered' });
    tr.ambient('turn.final', null);
    tr.handled(undefined);
    tr.steersDelivered(RUN, 'x');
    tr.end(RUN, null);
    tr.engineStop();
  });
  await tr.flush();
  assert.equal(dbg.length, 1, 'one debug line while writes keep failing');
  assert.equal(dbg[0][0], 'trace write failed');
  assert.equal(existsSync(join(d, '..', 'etc')), false);
  // a hostile getter in the fields is not a throw either
  const ok = createTracer({ dir: join(d, 'ok'), pid: 1 });
  ok.begin(RUN, 'run', {});
  const evil = { get n() { throw new Error('getter'); } };
  assert.doesNotThrow(() => ok.event(RUN, 'step', evil));
  await ok.flush();
});

test('caps: a run trace keeps MAX_RUN_EVENTS events and counts the rest', async (t) => {
  const d = tmp(t);
  const tr = createTracer({ dir: d, pid: 1 });
  tr.begin(RUN, 'run', {});
  for (let i = 0; i < MAX_RUN_EVENTS + 5; i++) tr.event(RUN, 'step', { n: i });
  tr.end(RUN, {});
  await tr.flush();
  const r = lines(join(d, `${RUN}.jsonl`));
  assert.equal(r.length, MAX_RUN_EVENTS + 2);
  assert.equal(r.at(-1).dropped, 5);
});

test('buildInfo: the engine version; a package adds its pkgver-pkgrel and commit', () => {
  assert.deepEqual(buildInfo({ version: '0.1.0', packaged: false }), { engine: '0.1.0', packaged: false });
  const src = JSON.stringify({ version: '0.1.0-6.4', sourceCommit: '7eff75000f122e2b524b8d149b54999ffd4b084a', sourceDirty: false });
  assert.deepEqual(buildInfo({ version: '0.1.0', packaged: true, readSource: () => src }),
    { engine: '0.1.0', packaged: true, package: '0.1.0-6.4', commit: '7eff75000f12' });
  assert.deepEqual(buildInfo({ version: '0.1.0', packaged: true, readSource: () => { throw new Error('none'); } }), { engine: '0.1.0', packaged: true });
});

test('experiment id: env first, then the experiment file', async (t) => {
  const d = tmp(t);
  writeFileSync(join(d, 'experiment'), 'yield-A\n');
  const a = createTracer({ dir: d, pid: 1 });
  a.engineStart();
  await new Promise((r) => setTimeout(r, 20));
  a.begin(RUN, 'run', {});
  await a.flush();
  assert.equal(lines(join(d, `${RUN}.jsonl`))[0].experiment, 'yield-A');
  const b = createTracer({ dir: d, env: { MASLOW_TRACE_EXPERIMENT: 'env-B' }, pid: 1 });
  b.engineStart();
  await new Promise((r) => setTimeout(r, 20));
  b.begin('r-0000beef', 'run', {});
  await b.flush();
  assert.equal(lines(join(d, 'r-0000beef.jsonl'))[0].experiment, 'env-B');
});

// ---------------------------------------------------------------- the run manager hooks

function settings(over = {}) {
  return {
    schemaVersion: 1, enabled: true, mode: 'do', allowedSites: [{ origin: 'http://127.0.0.1:8765', label: 'mock' }],
    provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
    confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null }, revision: 1, updatedAt: '', updatedBy: 'test', ...over,
  };
}
function snap() {
  const url = 'http://127.0.0.1:8765/odoo/sales/46';
  const els = [[1, 'link', 'Customers', { tag: 'a', href: '/odoo/customers' }], [2, 'button', 'Confirm', { tag: 'button', type: 'object', name: 'action_confirm' }]];
  const _index = new Map();
  const elements = [];
  for (const [i, role, name, attrs] of els) {
    elements.push([i, role, name, {}]);
    _index.set(i, { backendNodeId: 1000 + i, rect: { x: 10, y: 40 * i, w: 96, h: 40 }, attrs });
  }
  return { url, origin: new URL(url).origin, title: 'S00046', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false },
    canvas: false, login: false, elements, breadcrumb: 'Quotations › S00046', _index, frame: { targetId: 'T', sessionId: 'S', metrics: {} } };
}
const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, n = 400) {
  for (let k = 0; k < n; k++) {
    if (pred()) return;
    await tick();
  }
  throw new Error('condition not reached');
}
function manager({ calls, trace }) {
  const sent = [];
  const browser = {
    workspace: 4, windowAddress: '0xabc', observe: async () => snap(),
    riskInfo: () => ({ appRules: { startUrl: 'http://127.0.0.1:8765/odoo', denyPaths: [], erp: true }, cdpPort: 9333, backUrl: null }),
    targetRect: () => ({ x: 10, y: 80, w: 96, h: 40 }), act: async () => ({ ok: true }), checkGate: async () => ({ ok: true }),
    mediaPlaying: async () => false, close: async () => {},
  };
  const m = new RunManager({
    loadSettings: () => ({ settings: settings(), error: null, enabled: true, revision: 1 }),
    router: { providerForRun: async () => createScriptedProvider({ calls }), touch() {}, state: () => ({ audience: 'public' }) },
    openBrowser: async () => browser, watchRun: () => ({ close() {} }),
    peerOf: async (c) => c?.peerValue ?? null, peerIs: (p, role) => p?.role === role,
    appendActivity: () => {}, status: { update() {}, runActive() {} },
    timers: { setTimeout: () => ({}), clearTimeout() {}, setInterval: () => ({}), clearInterval() {} },
    ...(trace !== undefined ? { trace } : {}),
  });
  m.allSubs.add({ send: (msg) => sent.push(msg), close() {} });
  return { m, sent, types: () => sent.map((e) => e.type) };
}
const call = (name, args) => ({ name, args });
const SCRIPT = () => [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'Changed it' })];
const CLI_CONN = { peerValue: { role: 'cli' } };

async function steeredRun(trace) {
  const h = manager({ calls: SCRIPT(), trace });
  const { run } = h.m.start(null, { goal: 'confirm the quote', mode: 'do', origin: { by: 'cli', turn: 'turn-7' } });
  await until(() => h.types().includes('confirm'));
  await h.m.steer(CLI_CONN, { run, text: 'use the other one instead', by: 'cli' });
  await until(() => h.types().some((x) => x === 'done' || x === 'failed' || x === 'stopped'));
  return { h, run };
}

test('run hooks: a steered run is traced; a tracer that throws changes nothing', async (t) => {
  const d = tmp(t);
  const tr = createTracer({ dir: d, profile: () => 'kiosk', pid: 1 });
  const { h, run } = await steeredRun(tr);
  await tr.flush();
  const r = lines(join(d, `${run}.jsonl`));
  const evs = r.map((x) => x.ev);
  for (const ev of ['intent.accepted', 'brain', 'setup.done', 'brain.turn', 'step', 'card.shown', 'card.withdrawn', 'steered', 'steer.delivered', 'end']) {
    assert.ok(evs.includes(ev), `${ev} in ${evs.join(',')}`);
  }
  assert.equal(r[0].source, 'cli');
  assert.equal(r[0].turn, 'turn-7');
  assert.equal(r.find((x) => x.ev === 'brain').name, 'scripted');
  assert.ok(r.filter((x) => x.ev === 'brain.turn').some((x) => x.steered === true), 'the turn that read the steer');
  const end = r.at(-1);
  assert.equal(end.cards_withdrawn, 1);
  assert.equal(end.steers, 1);
  assert.ok(Number.isFinite(end.mem.rss));
  const text = JSON.stringify(r);
  for (const s of ['confirm the quote', 'use the other one', 'Confirming', 'Changed it', 'S00046']) assert.ok(!text.includes(s), s);

  // the same run with no tracer and with one whose every method throws: the same run events
  const base = (await steeredRun(undefined)).h.types();
  const boom = new Proxy({}, { get: () => () => { throw new Error('trace boom'); } });
  const broken = (await steeredRun(boom)).h.types();
  assert.deepEqual(broken, base);
  assert.deepEqual(h.types(), base);
});

// ---------------------------------------------------------------- protocol and engine

test('protocol: the trace op takes counts, ids and capped text; unknown keys dropped', () => {
  assert.ok(OPS.includes('trace'));
  assert.deepEqual(TRACE_HEAD_EVENTS, ['turn.final', 'said']);
  const ok = validateRequest({ v: 1, op: 'trace', ev: 'turn.final', turn: 'abc', session: 's1', heard_at: 1767000000000.5, typed: false, mode: 'gemini_live',
    chars: 5, words: 1, text: 'hello', patch: 7, voice: '0.1.5-47', page: 'never' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.req, { op: 'trace', ev: 'turn.final', turn: 'abc', session: 's1', heard_at: 1767000000000.5, typed: false, mode: 'gemini_live',
    chars: 5, words: 1, text: 'hello', patch: 7, voice: '0.1.5-47' });
  for (const bad of [{ ev: 'step' }, { ev: 'said', text: 'x'.repeat(501) }, { ev: 'said', chars: -1 }, { ev: 'said', mode: 'Bad Mode' }, { ev: 'said', heard_at: 'now' }]) {
    assert.equal(validateRequest({ v: 1, op: 'trace', ...bad }).ok, false, JSON.stringify(bad));
  }
});

function engineSetup(t, { profile = 'desktop', peer = null, trace } = {}) {
  const root = tmp(t);
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state'), HOME: root, XDG_STATE_HOME: join(root, 'xdg') };
  const s = settings({ profile });
  const engine = createEngine({
    env,
    deps: {
      loadSettings: () => ({ settings: s, error: null, enabled: true, revision: 1 }),
      router: { start: async () => {}, close: async () => {}, touch() {}, state: () => ({ audience: 'public', operator: null, provider: null }),
        providerForRun: async () => createScriptedProvider({ calls: [] }) },
      openBrowser: async () => { throw new Error('no browser in this test'); },
      watchRun: () => ({ close() {} }),
      peerOf: async () => peer,
      peerIs: (p, role) => p?.role === role,
      appendActivity: () => {},
      ...(trace !== undefined ? { trace } : {}),
    },
  });
  return { engine, env, path: join(env.MASLOW_HANDS_RUNTIME_DIR, 'hands.sock'), dir: traceDir(env) };
}
const engineTrace = (dir) => {
  const f = readdirSync(dir).find((n) => n.startsWith('e-'));
  return lines(join(dir, f));
};

test('engine: the trace op replies {} at once; words kept only from Voice on a desktop', async (t) => {
  for (const [profile, peer, kept] of [['desktop', { role: 'voice' }, true], ['desktop', { role: 'cli' }, false], ['kiosk', { role: 'voice' }, false]]) {
    const e = engineSetup(t, { profile, peer });
    await e.engine.start();
    try {
      const r = await request({ op: 'trace', ev: 'turn.final', turn: 'T1', text: 'open my email', chars: 13, words: 3, patch: 7 }, { path: e.path });
      assert.deepEqual(r, { v: 1, ok: true, result: {} });
      const s = await request({ op: 'trace', ev: 'said', chars: 40, words: 8, session: 'S1' }, { path: e.path });
      assert.equal(s.ok, true);
      await e.engine.tracer.flush();
      const ev = engineTrace(e.dir);
      const tf = ev.find((x) => x.ev === 'turn.final');
      assert.equal(tf.head, 'voice');
      assert.equal(tf.turn, 'T1');
      assert.equal(tf.chars, 13);
      assert.equal(tf.text, kept ? 'open my email' : undefined, `${profile}/${peer.role}`);
      if (peer.role !== 'voice') assert.equal(tf.unverified, true);
      assert.equal(ev.find((x) => x.ev === 'said').chars, 40);
    } finally {
      await e.engine.stop();
    }
  }
});

test('engine: a broken tracer never changes a reply; an older engine\'s answer is INVALID_REQUEST', async (t) => {
  const boom = new Proxy({}, { get: (_, k) => (k === 'then' ? undefined : () => { throw new Error('trace boom'); }) });
  const e = engineSetup(t, { peer: { role: 'voice' }, trace: boom });
  await e.engine.start();
  try {
    const r = await request({ op: 'trace', ev: 'turn.final', text: 'hi' }, { path: e.path });
    assert.deepEqual(r.result, {});
    const st = await request({ op: 'stop', run: 'r-00000000' }, { path: e.path });
    assert.equal(st.error.code, 'NO_RUN', 'the same refusal as without tracing');
    const bad = await request({ op: 'trace', ev: 'nope' }, { path: e.path });
    assert.equal(bad.error.code, 'INVALID_REQUEST');
  } finally {
    await e.engine.stop();
  }
  // what an engine without the op says (validateRequest on an op it does not know)
  const old = validateRequest({ v: 1, op: 'trace_v0', ev: 'said' });
  assert.deepEqual(old, { ok: false, error: { code: 'INVALID_REQUEST', message: 'unknown op' } });
});

test('engine: start, refusals and stop over the socket are traced with what the run was doing', async (t) => {
  const e = engineSetup(t, { profile: 'kiosk', peer: { role: 'cli' } });
  await e.engine.start();
  try {
    const r = await request({ op: 'start', goal: 'open the quote', mode: 'do', target: 'demo', origin: { by: 'cli' } }, { path: e.path });
    assert.equal(r.ok, true);
    const run = r.result.run;
    await until(() => !e.engine.runs.run, 2000);
    const nope = await request({ op: 'steer', run, text: 'x', by: 'cli' }, { path: e.path });
    assert.equal(nope.ok, false);
    await e.engine.tracer.flush();
    const rr = lines(join(e.dir, `${run}.jsonl`));
    const h = rr.find((x) => x.ev === 'utterance.handled');
    assert.equal(h.op, 'start');
    assert.equal(h.head, 'cli');
    assert.equal(h.ok, true);
    assert.equal(rr.at(-1).ev, 'end');
    assert.equal(rr.at(-1).outcome, 'failed');
    const eng = engineTrace(e.dir);
    const refused = eng.find((x) => x.ev === 'utterance.handled' && x.op === 'steer');
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'NO_RUN');
    assert.equal(refused.run_state, 'idle');
    assert.ok(eng.some((x) => x.ev === 'engine.start'));
    assert.ok(!JSON.stringify(rr).includes('open the quote'));
  } finally {
    await e.engine.stop();
  }
});

// ---------------------------------------------------------------- bin/maslow-trace

function seed(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const put = (id, head, events) => writeFileSync(join(dir, `${id}.jsonl`), [{ v: TRACE_V, trace_id: id, kind: 'run', profile: 'laptop', ...head }, ...events].map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
  put('r-00000001', { t: now - 10 * 86400_000, source: 'voice', mode: 'do' }, [{ t: now - 10 * 86400_000 + 5, ev: 'end', outcome: 'failed', code: 'ACT_FAILED' }]);
  put('r-00000002', { t: now - 3600_000, source: 'voice', mode: 'do', turn: 'T2' }, [
    { t: now - 3600_000 + 10, ev: 'intent.accepted' },
    { t: now - 3600_000 + 2000, ev: 'turn.final', run_state: 'card', chars: 9 },
    { t: now - 3600_000 + 5000, ev: 'end', outcome: 'done', ms_total: 5000, ms_first_step: 1500, steps: 3, turns: 1, turns_over: { card: 1 }, steers: 1, cards_withdrawn: 1 },
  ]);
  put('r-00000003', { t: now - 60_000, source: 'typed', mode: 'guide' }, [{ t: now - 59_000, ev: 'end', outcome: 'stopped', by: 'cap' }]);
  return now;
}
const cli = (env, ...args) => spawnSync(process.execPath, [BIN, ...args], { env: { ...env, PATH: process.env.PATH }, encoding: 'utf8' });

test('maslow-trace: list (--failed, --corrected, --busy, --since), show, mark', (t) => {
  const d = tmp(t);
  const env = { MASLOW_HANDS_STATE_DIR: join(d, 'state') };
  const dir = traceDir(env);
  seed(dir);
  const ids = (out) => out.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).id);

  let r = cli(env, 'list', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ids(r), ['r-00000003', 'r-00000002', 'r-00000001']);
  assert.deepEqual(ids(cli(env, 'list', '--failed', '--json')), ['r-00000003', 'r-00000001']);
  assert.deepEqual(ids(cli(env, 'list', '--failed', '--since', '7d', '--json')), ['r-00000003']);
  assert.deepEqual(ids(cli(env, 'list', '--corrected', '--json')), ['r-00000002']);
  assert.deepEqual(ids(cli(env, 'list', '--busy', '--json')), ['r-00000002']);
  r = cli(env, 'list');
  assert.match(r.stdout, /r-00000002\tlaptop\tvoice\/do\tdone\ttotal 5\.0s\tfirst step 1\.5s\tsteps 3\tspoke-over 1, steers 1, withdrawn 1/);

  r = cli(env, 'show', 'r-00000002');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^r-00000002 \(trace\.v1, run\)/);
  assert.match(r.stdout, /\+2\.000s {2}turn\.final {2}\{"run_state":"card","chars":9\}/);
  r = cli(env, 'show', '--json');
  assert.equal(JSON.parse(r.stdout.split('\n')[0]).trace_id, 'r-00000003', 'latest by default');

  r = cli(env, 'mark', '--rating', 'bad', '--note', 'it talked over the card https://x.example/a?b=1');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /marked r-00000003 bad \(it talked over the card x\.example\)/);
  r = cli(env, 'mark', 'r-00000002', '--rating', '5', '--json');
  assert.equal(JSON.parse(r.stdout).mark.rating, '5');
  const last = readTrace(join(dir, 'r-00000002.jsonl')).at(-1);
  assert.equal(last.ev, 'mark');
  assert.equal(last.by, 'cli');
  assert.deepEqual(ids(cli(env, 'list', '--failed', '--since', '7d', '--json')), ['r-00000003']);
  r = cli(env, 'mark', 'r-00000002', '--rating', '1');
  assert.deepEqual(ids(cli(env, 'list', '--failed', '--since', '7d', '--json')), ['r-00000003', 'r-00000002'], 'a bad mark counts as failed');

  // errors and usage
  assert.equal(cli(env, 'mark', '--rating', 'meh').status, 1);
  assert.equal(cli(env, 'mark', 'r-99999999', '--note', 'x').status, 1);
  assert.equal(cli(env, 'show', '../../etc/passwd').status, 1);
  assert.equal(cli(env, 'mark').status, 2);
  assert.equal(cli(env, 'list', '--since', 'week').status, 2);
  assert.equal(cli(env, 'frobnicate').status, 2);
  const empty = { MASLOW_HANDS_STATE_DIR: join(d, 'none') };
  assert.equal(cli(empty, 'list').stdout.trim(), '(no traces)');
  assert.equal(cli(empty, 'show').status, 1);
});

test('reading helpers: parseSince, summarize, resolveTraceId, markTrace', (t) => {
  assert.equal(parseSince('7d'), 7 * 86400_000);
  assert.equal(parseSince('30m'), 1_800_000);
  assert.equal(parseSince('2w'), null);
  assert.equal(summarize([{ ev: 'step' }]), null);
  const d = tmp(t);
  seed(d);
  assert.equal(resolveTraceId(d, 'latest'), 'r-00000003');
  assert.equal(resolveTraceId(d, 'r-00000001'), 'r-00000001');
  assert.equal(resolveTraceId(d, 'nope'), null);
  assert.throws(() => markTrace(d, 'r-00000001', {}), /needs/);
  assert.throws(() => markTrace(d, 'x/../y', { rating: 'good' }), /not a trace id/);
  const m = markTrace(d, 'r-00000001', { rating: 'GOOD', note: 'x'.repeat(500), now: 5 });
  assert.equal(m.rating, 'good');
  assert.ok(m.note.length <= 200);
  assert.equal(listTraces(d, { limit: 1 }).length, 1);
});

// ---------------------------------------------------------------- smoke-test fixes (2026-12-30)

test('talk-over: the run\'s own turn is not over; spoken answers count apart from talking over', async (t) => {
  const d = tmp(t);
  const clock = clockAt();
  let state = 'busy';
  let cur = RUN;
  const tr = createTracer({ dir: d, clock, current: () => ({ id: cur, state }), pid: 1 });
  tr.begin(RUN, 'run', { turn: 'vt-A' });
  clock.add(400);
  tr.ambient('turn.final', { head: 'voice', chars: 9, turn: 'vt-A' }); // the start's own words, late
  clock.add(1000);
  tr.ambient('turn.final', { head: 'voice', chars: 9, turn: 'vt-B' }); // real talk-over while busy
  tr.handled({ op: 'steer', head: 'voice', by: 'voice', before: { id: RUN, state: 'busy' }, ok: true, ms: 1 });
  state = 'question';
  clock.add(1000);
  tr.handled({ op: 'answer', head: 'voice', by: 'voice', before: { id: RUN, state: 'question' }, ok: true, ms: 1 });
  clock.add(300);
  tr.ambient('turn.final', { head: 'voice', chars: 9 }); // the answer's words, after the answer, no turn id
  state = 'card';
  clock.add(2000);
  tr.ambient('turn.final', { head: 'voice', chars: 3, turn: 'vt-C' });
  clock.add(500);
  tr.handled({ op: 'answer', head: 'voice', by: 'voice', before: { id: RUN, state: 'card' }, ok: true, ms: 1, turn: 'vt-C' });
  state = 'question';
  clock.add(30_000);
  tr.ambient('turn.final', { head: 'voice', chars: 12, turn: 'vt-D' }); // spoke over a question: a steer, no answer
  tr.end(RUN, { outcome: 'done' });
  await tr.flush();
  writeFileSync(join(d, `${RUN}.jsonl`), JSON.stringify({ t: clock.t, ev: 'mark', rating: 'good', by: 'cli' }) + '\n', { flag: 'a' });
  const r = lines(join(d, `${RUN}.jsonl`));
  const end = r.find((x) => x.ev === 'end');
  assert.equal(end.turns, 5);
  assert.deepEqual(end.turns_over, { busy: 1, question: 1 });
  assert.equal(end.turns_answered, 2);
  assert.equal(r.find((x) => x.ev === 'utterance.handled' && x.turn === 'vt-C').op, 'answer', 'the answer carries its turn id');
  const s = summarize(r);
  assert.equal(s.turns_over, 2);
  assert.equal(s.turns_answered, 2);
  assert.equal(s.events, r.length - 3, 'events: neither the header, the end record nor marks');
  assert.equal(s.events, end.events);
  // a run whose only non-idle words were its own start and an answer is not --busy
  const r2 = 'r-0000abce';
  state = 'busy';
  cur = r2;
  tr.begin(r2, 'run', { turn: 'vt-E' });
  tr.ambient('turn.final', { head: 'voice', turn: 'vt-E', chars: 4 });
  state = 'question';
  tr.ambient('turn.final', { head: 'voice', chars: 4 });
  tr.handled({ op: 'answer', head: 'voice', by: 'voice', before: { id: r2, state: 'question' }, ok: true, ms: 1 });
  tr.end(r2, { outcome: 'done' });
  await tr.flush();
  const rows = listTraces(d, { busy: true, now: clock.t });
  assert.deepEqual(rows.map((x) => x.id), [RUN]);
  // a refused voice answer (ANSWER_STALE, NO_PENDING_PROMPT) is talk-over, not an answer
  const r3 = 'r-0000abcf';
  state = 'card';
  cur = r3;
  tr.begin(r3, 'run', { turn: 'vt-F' });
  tr.ambient('turn.final', { head: 'voice', chars: 5, turn: 'vt-G' });
  tr.handled({ op: 'answer', head: 'voice', by: 'voice', before: { id: r3, state: 'card' }, ok: false, code: 'ANSWER_STALE', ms: 1, turn: 'vt-G' });
  tr.end(r3, { outcome: 'done' });
  await tr.flush();
  const end3 = lines(join(d, `${r3}.jsonl`)).find((x) => x.ev === 'end');
  assert.deepEqual(end3.turns_over, { card: 1 });
  assert.equal(end3.turns_answered, 0);
});

test('experiment id: the first engine-day header after start carries it (no race)', async (t) => {
  const d = tmp(t);
  writeFileSync(join(d, 'experiment'), 'expB\n');
  const clock = clockAt(new Date(2026, 11, 30, 9).getTime());
  const tr = createTracer({ dir: d, clock, pid: 9 });
  tr.engineStart();
  await tr.flush();
  assert.equal(lines(join(d, 'e-20261230-9.jsonl'))[0].experiment, 'expB');
  // a run that begins before any engine start reads it too
  const d2 = tmp(t);
  writeFileSync(join(d2, 'experiment'), 'expC\n');
  const tr2 = createTracer({ dir: d2, clock, pid: 9 });
  tr2.begin(RUN, 'run', {});
  await tr2.flush();
  assert.equal(lines(join(d2, `${RUN}.jsonl`))[0].experiment, 'expC');
});

test('heard_ms: only 0 <= heard_ms < 1 hour is kept; anything else is flagged', async (t) => {
  const d = tmp(t);
  const tr = createTracer({ dir: d, pid: 1 });
  tr.begin(RUN, 'run', {});
  tr.event(RUN, 'turn.final', { heard_ms: 250 });
  tr.event(RUN, 'turn.final', { heard_ms: 1796861110730.499 });
  tr.event(RUN, 'turn.final', { heard_ms: -40 });
  tr.event(RUN, 'said', { heard_ms: 3600_000 });
  tr.handled({ op: 'steer', head: 'voice', by: 'voice', before: { id: RUN, state: 'busy' }, ok: true, ms: 1, heard_ms: 5e12 });
  await tr.flush();
  const r = lines(join(d, `${RUN}.jsonl`)).slice(1);
  assert.deepEqual(r.map((x) => x.heard_ms ?? null), [250, null, null, null, null]);
  assert.deepEqual(r.map((x) => x.heard_bad ?? false), [false, true, true, true, true]);
});

test('file modes: an existing trace file is made 0600 on the first append, and by mark', async (t) => {
  const d = tmp(t);
  const file = join(d, `${RUN}.jsonl`);
  writeFileSync(file, '', { mode: 0o644 });
  chmodSync(file, 0o644);
  const tr = createTracer({ dir: d, pid: 1 });
  tr.begin(RUN, 'run', {});
  await tr.flush();
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o644);
  markTrace(d, RUN, { rating: 'good' });
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('prune: a run by its header\'s date (a recent mark does not keep it); an engine day by its name only', async (t) => {
  const d = tmp(t);
  const clock = clockAt();
  const put = (id, t0) => writeFileSync(join(d, `${id}.jsonl`), JSON.stringify({ v: TRACE_V, trace_id: id, kind: 'run', t: t0 }) + '\n');
  const oldRun = 'r-bbbbbbbb';
  const newRun = 'r-cccccccc';
  put(oldRun, clock.t - 100 * 86400_000);
  markTrace(d, oldRun, { rating: 'bad', now: clock.t }); // recent mtime
  put(newRun, clock.t - 86400_000);
  const past = (clock.t - (TRACE_KEEP_DAYS + 5) * 86400_000) / 1000;
  utimesSync(join(d, `${newRun}.jsonl`), past, past); // old mtime, recent header
  const x = new Date(clock.t);
  const today = `e-${x.getFullYear()}${String(x.getMonth() + 1).padStart(2, '0')}${String(x.getDate()).padStart(2, '0')}-55`;
  writeFileSync(join(d, `${today}.jsonl`), '{}\n');
  utimesSync(join(d, `${today}.jsonl`), past, past);
  const tr = createTracer({ dir: d, clock, pid: 1 });
  assert.equal(await tr.prune(), 1);
  assert.equal(existsSync(join(d, `${oldRun}.jsonl`)), false, '100-day-old run removed despite a recent mark');
  assert.equal(existsSync(join(d, `${newRun}.jsonl`)), true, 'recent header kept despite an old mtime');
  assert.equal(existsSync(join(d, `${today}.jsonl`)), true, 'today\'s engine day kept despite an old mtime');
});

test('maslow-trace: a reader that closes early (| head) is not an EPIPE crash', async (t) => {
  const d = tmp(t);
  const env = { MASLOW_HANDS_STATE_DIR: join(d, 'state') };
  const dir = traceDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const recs = [{ v: TRACE_V, trace_id: RUN, kind: 'run', t: now, profile: 'laptop' }];
  for (let i = 0; i < 4000; i++) recs.push({ t: now + i, ev: 'step', n: i, phase: 'act', kind: 'click', risk: 'auto' });
  writeFileSync(join(dir, `${RUN}.jsonl`), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const { spawn } = await import('node:child_process');
  for (const args of [['show', RUN, '--json'], ['show', RUN]]) {
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...env, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (b) => { err += b; });
    child.stdout.once('data', () => child.stdout.destroy());
    const code = await new Promise((r) => child.on('close', (c) => r(c)));
    assert.equal(err, '', `${args.join(' ')}: nothing on stderr`);
    assert.equal(code, 0, args.join(' '));
  }
});

test('brain.turn: a refused or invalid tool call is ok:false with a code', async (t) => {
  const d = tmp(t);
  const tr = createTracer({ dir: d, profile: () => 'kiosk', pid: 1 });
  const h = manager({ trace: tr, calls: [
    call('ask', { say: 'Which?', options: ['Nowhere on the page', 'Also not there'] }),
    call('frobnicate', {}),
    call('done', { say: 'ok' }),
  ] });
  const { run } = h.m.start(null, { goal: 'pick one', mode: 'do', origin: { by: 'cli' } });
  await until(() => h.types().some((x) => x === 'done' || x === 'failed' || x === 'stopped'));
  await tr.flush();
  const turns = lines(join(d, `${run}.jsonl`)).filter((x) => x.ev === 'brain.turn');
  assert.deepEqual(turns.map((x) => [x.tool, x.ok, x.code ?? null]), [['ask', false, 'ASK_REFUSED'], ['frobnicate', false, 'TOOL_INVALID'], ['done', true, null]]);
});
