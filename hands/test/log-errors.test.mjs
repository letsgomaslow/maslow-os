// Every INTERNAL catch-all in the run path writes one safe journal line: the error's name,
// code and in-package file:line frames, never its message (which can carry goals, URLs,
// page text or keys). 2026-12-25: an uncoded throw on the desktop route ended a run as
// INTERNAL "Something went wrong." with nothing in the journal.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { info, setLogSink, errorFrames, errorInfo } from '../lib/log.mjs';
import { runLoop } from '../lib/agent/loop.mjs';
import { RunManager } from '../lib/server/runs.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';

const MOCK = 'http://127.0.0.1:8765';
const SECRET = 'goal: pay invoice https://bank.example.com/acct?id=42 key sk-or-v1-deadbeef page text Hello';
const LEAKS = ['pay invoice', 'bank.example.com', 'acct', 'sk-or-v1', 'deadbeef', 'Hello', 'goal'];

function capture(fn) {
  const lines = [];
  const prev = setLogSink((l) => lines.push(l));
  const done = (v) => {
    setLogSink(prev);
    return v;
  };
  try {
    const r = fn(lines);
    if (r && typeof r.then === 'function') return r.then((v) => done({ v, lines }), (e) => { done(); throw e; });
    return done({ v: r, lines });
  } catch (e) {
    done();
    throw e;
  }
}

function assertSafe(line) {
  for (const s of LEAKS) assert.ok(!line.includes(s), `journal line leaks "${s}": ${line}`);
}

function throwSecret() {
  const e = new Error(SECRET);
  e.cause = new Error(SECRET);
  e.goal = SECRET;
  throw e;
}

test('errorFrames: package-relative file:line, no message line, no node internals', () => {
  let e;
  try {
    throwSecret();
  } catch (x) {
    e = x;
  }
  const at = errorFrames(e);
  assert.ok(at.length >= 1 && at.length <= 4, `frames: ${JSON.stringify(at)}`);
  assert.match(at[0], /^test\/log-errors\.test\.mjs:\d+$/);
  for (const f of at) assert.match(f, /^[A-Za-z0-9_./-]+:\d+$/);
  assert.ok(!at.some((f) => f.startsWith('node:') || f.includes('internal')));
  assert.deepEqual(errorInfo(e), { name: 'Error', at });
});

test('errorInfo: a code that looks like text is dropped; a message forged into the stack is not read', () => {
  const e = new Error('x');
  e.code = 'pay the invoice now';
  e.stack = `Error: ${SECRET}\n    at evil (https://bank.example.com/acct.js:1:1)\n    at /etc/passwd:3:4`;
  const out = errorInfo(e);
  assert.equal(out.code, undefined);
  assert.deepEqual(out.at, []);
  assert.deepEqual(errorInfo({ name: SECRET, code: 'ENOENT' }), { name: 'Error', code: 'ENOENT', at: [] });
});

test('info(): an Error is logged with name, code and frames only, never message, cause or own props', () => {
  let e;
  try {
    throwSecret();
  } catch (x) {
    e = x;
    e.code = 'EPIPE';
  }
  const { lines } = capture(() => info('loop failed', { error: e }));
  assert.equal(lines.length, 1);
  assertSafe(lines[0]);
  assert.match(lines[0], /"name":"Error","code":"EPIPE","at":\["test\/log-errors\.test\.mjs:\d+"/);
});

// ---------------------------------------------------------------- runLoop catch-alls

function page() {
  const _index = new Map([[1, { backendNodeId: 1001, rect: { x: 10, y: 20, w: 96, h: 40 }, attrs: { tag: 'a', href: '/x' } }]]);
  return {
    url: `${MOCK}/odoo`, origin: MOCK, title: 'Home', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false },
    canvas: false, login: false, elements: [[1, 'tab', 'Other Info', {}]], breadcrumb: '', _index, frame: { targetId: 'T', sessionId: 'S', metrics: {} },
  };
}

test('runLoop: an uncoded throw from observe is INTERNAL and leaves one safe "loop failed" line', async () => {
  const { v: r, lines } = await capture(() => runLoop({
    goal: SECRET, mode: 'do',
    deps: {
      provider: createScriptedProvider({ calls: [{ name: 'done', args: { say: 'ok' } }] }),
      observe: async () => throwSecret(),
      assess: () => ({ risk: 'auto', permit: { writes: 0, methods: [], anyWrite: false } }),
      act: async () => ({ ok: true }),
      log: { info },
    },
  }));
  assert.equal(r.code, 'INTERNAL');
  assert.equal(r.say, 'Something went wrong.');
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /^hands info: loop failed /);
  assert.match(lines[0], /test\/log-errors\.test\.mjs:\d+/);
  assertSafe(lines[0]);
});

test('runLoop: an uncoded throw from act is a soft failure and leaves one safe "act failed" line', async () => {
  const { lines } = await capture(() => runLoop({
    goal: SECRET, mode: 'do',
    deps: {
      provider: createScriptedProvider({ calls: [{ name: 'click', args: { i: 1, say: 'Opening' } }, { name: 'done', args: { say: 'ok' } }] }),
      observe: async () => page(),
      assess: () => ({ risk: 'auto', permit: { writes: 0, methods: [], anyWrite: false } }),
      act: async () => throwSecret(),
      log: { info },
    },
  }));
  const acts = lines.filter((l) => l.includes('act failed'));
  assert.equal(acts.length, 1, lines.join('\n'));
  assert.match(acts[0], /"kind":"click"/);
  assert.match(acts[0], /test\/log-errors\.test\.mjs:\d+/);
  for (const l of lines) assertSafe(l);
});

// ---------------------------------------------------------------- RunManager wiring

function manager({ observe, openBrowser }) {
  const st = {
    schemaVersion: 1, enabled: true, mode: 'do', allowedSites: [{ origin: MOCK, label: 'mock' }],
    provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' }, confirmByVoice: [],
    killSwitch: { engaged: false, at: null, reason: null }, revision: 3, updatedAt: '2026-12-21T00:00:00Z', updatedBy: 'test',
  };
  const browser = {
    workspace: 4, windowAddress: '0xabc', observe,
    riskInfo: () => ({ appRules: { startUrl: `${MOCK}/odoo`, denyPaths: [], erp: false }, cdpPort: 9333, backUrl: null }),
    targetRect: () => null, act: async () => ({ ok: true }), checkGate: async () => ({ ok: true }), mediaPlaying: async () => false,
    async close() {},
  };
  const noop = () => ({ id: 0 });
  const events = [];
  const m = new RunManager({
    loadSettings: () => ({ settings: st, error: null, enabled: true, revision: 3 }),
    router: { providerForRun: async () => createScriptedProvider({ calls: [{ name: 'done', args: { say: 'ok' } }] }), touch() {}, state: () => ({ audience: 'public' }) },
    openBrowser: openBrowser ?? (async () => browser),
    watchRun: () => ({ close() {} }),
    peerOf: async () => null, peerIs: () => false,
    appendActivity: () => {}, status: { update() {}, runActive() {} },
    timers: { setTimeout: noop, setInterval: noop, clearTimeout() {}, clearInterval() {} },
    log: { info },
  });
  m.allSubs.add({ send: (e) => (events.push(e), true), keep() {}, onClose() {}, peer: async () => null });
  return { m, events };
}

async function ended(events) {
  for (let k = 0; k < 400; k++) {
    if (events.some((e) => ['done', 'failed', 'stopped'].includes(e.type))) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('run did not end');
}

test('RunManager: the loop gets the engine log, so a desktop-route observe throw is journalled safely', async () => {
  const { v: events, lines } = await capture(async () => {
    const h = manager({ observe: async () => throwSecret() });
    h.m.start(null, { goal: SECRET, mode: 'do', origin: { by: 'voice', turn: 't1' } });
    await ended(h.events);
    return h.events;
  });
  const failed = events.find((e) => e.type === 'failed');
  assert.equal(failed?.code, 'INTERNAL');
  const hits = lines.filter((l) => l.includes('loop failed'));
  assert.equal(hits.length, 1, lines.join('\n'));
  assert.match(hits[0], /test\/log-errors\.test\.mjs:\d+/);
  for (const l of lines) assertSafe(l);
});

test('RunManager: a setup throw (openTarget/openBrowser) is journalled as "run failed" with frames only', async () => {
  const { v: events, lines } = await capture(async () => {
    const h = manager({ openBrowser: async () => throwSecret() });
    h.m.start(null, { goal: SECRET, mode: 'do', origin: { by: 'voice', turn: 't1' } });
    await ended(h.events);
    return h.events;
  });
  assert.equal(events.find((e) => e.type === 'failed')?.code, 'INTERNAL');
  const hits = lines.filter((l) => l.includes('run failed'));
  assert.equal(hits.length, 1, lines.join('\n'));
  assert.match(hits[0], /test\/log-errors\.test\.mjs:\d+/);
  for (const l of lines) assertSafe(l);
});
