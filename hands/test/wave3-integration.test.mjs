// Wave 3 integration (design/WAVE3.md §0, §7, §8.1): the shared contract and the wiring of the five
// lanes into protocol, settings, risk, the loop and RunManager. Fake browser, scripted brain, real
// risk, write gate, steer queue and answer caps. Nothing live.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import { validateRequest, ERP_DATA_TIERS, PROVIDER_INFO, STEER_MAX_PENDING } from '../lib/protocol.mjs';
import { validate, wideSettings, defaults } from '../lib/settings.mjs';
import { erpTierOk, imageTierAllowed } from '../lib/risk/floor.mjs';
import { assess } from '../lib/risk/policy.mjs';
import { RunManager } from '../lib/server/runs.mjs';
import { runLoop } from '../lib/agent/loop.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import { presetAllowsStart, presetById } from '../lib/access/presets.mjs';
import { imagesAllowed } from '../lib/perceive/policy.mjs';

const MOCK = 'http://127.0.0.1:8765';
const CANVA = 'https://www.canva.com';
const call = (name, args) => ({ name, args });
const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, n = 400) {
  for (let k = 0; k < n; k++) {
    if (pred()) return;
    await tick();
  }
  throw new Error('condition not reached');
}

function settings(over = {}) {
  return {
    schemaVersion: 1, enabled: true, mode: 'do',
    allowedSites: [{ origin: MOCK, label: 'Mock ERP' }, { origin: CANVA, label: 'Canva' }],
    provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
    confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
    revision: 1, updatedAt: '2026-12-22T00:00:00Z', updatedBy: 'test', ...over,
  };
}

function page(url) {
  const els = [
    [1, 'button', 'Confirm', { tag: 'button', type: 'object', name: 'action_confirm' }],
    [2, 'textbox', 'Title', { tag: 'input' }],
  ];
  const _index = new Map();
  const elements = [];
  for (const [i, role, name, attrs] of els) {
    elements.push([i, role, name, {}]);
    _index.set(i, { backendNodeId: 100 + i, rect: { x: 10, y: 40 * i, w: 90, h: 30 }, attrs });
  }
  return { url, origin: new URL(url).origin, title: 't', viewport: { w: 800, h: 600, scrollY: 0, moreBelow: false },
    canvas: false, login: false, elements, breadcrumb: '', _index, frame: { targetId: 'T', sessionId: 'S', metrics: {} } };
}

function fakeConn(peer = null) {
  const c = {
    sent: [], closers: [],
    send(m) { c.sent.push(m); return true; },
    keep() {},
    onClose(fn) { c.closers.push(fn); },
    close() { for (const f of c.closers.splice(0)) f(); },
    peer: async () => peer,
  };
  return c;
}

function harness({ calls = [], s = settings(), url = `${MOCK}/odoo/sales/46`, erp = true, browserOver = {}, presets = null } = {}) {
  const rec = { acts: [], opened: [], activity: [], steps: [], inputs: [] };
  const st = { settings: s };
  const browser = {
    workspace: 4, windowAddress: '0xabc', route: 'cdp',
    target: { route: 'cdp', appId: `web:${new URL(url).origin}`, label: 'x' },
    async observe() { return page(url); },
    riskInfo: () => ({ appRules: erp ? { startUrl: `${MOCK}/odoo`, denyPaths: [], erp: true } : null, cdpPort: 9333, backUrl: null }),
    targetRect: () => null,
    async act(action, o) {
      rec.acts.push({ action, permit: o.assessment.permit });
      return { ok: true, net: { writes: 0, blocked: 0, quietBlocked: 1, quietWrites: 0, sameSiteWrites: 2, wsFrames: 3 } };
    },
    checkGate: async () => ({ ok: true }),
    mediaPlaying: async () => false,
    async close() {},
    ...browserOver,
  };
  const deps = {
    loadSettings: () => ({ settings: st.settings, error: null, enabled: true, revision: 1 }),
    router: {
      providerForRun: async (o) => {
        rec.providerFor = o;
        return createScriptedProvider({ calls: calls.map((c) => (typeof c === 'function' ? (input, n) => {
          rec.inputs.push(input);
          return c(input, n);
        } : (input) => {
          rec.inputs.push(input);
          return c;
        })) });
      },
      touch() {}, state: () => ({ audience: 'public' }),
    },
    openBrowser: async (o) => {
      rec.opened.push(o);
      return browser;
    },
    watchRun: () => ({ close() {} }),
    peerOf: (conn) => conn.peer(),
    peerIs: (p, role) => p?.role === role,
    appendActivity: (e) => rec.activity.push(e),
    appendAudit: (e) => rec.steps.push(e),
    status: { update() {}, runActive() {} },
    ...(presets ? { presets } : {}),
  };
  const m = new RunManager(deps);
  const events = fakeConn();
  m.allSubs.add(events);
  return { m, rec, st, events, types: () => events.sent.map((e) => e.type) };
}
const ended = (h) => until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
const lastEvent = (h, type) => [...h.events.sent].reverse().find((e) => e.type === type);

// ---------------------------------------------------------------- Phase 0 contract

test('protocol: steer and typed goals (WAVE3 §0)', () => {
  const ok = validateRequest({ v: 1, op: 'steer', run: 'r-0123abcd', text: '  also add the email  ', by: 'voice' });
  assert.deepEqual(ok, { ok: true, req: { op: 'steer', run: 'r-0123abcd', text: 'also add the email', by: 'voice' } });
  assert.equal(validateRequest({ v: 1, op: 'steer', run: 'r-0123abcd', text: 'x'.repeat(501) }).ok, false, 'over 500 is refused, never cut');
  assert.equal(validateRequest({ v: 1, op: 'steer', run: 'r-0123abcd', text: '   ' }).ok, false);
  assert.equal(validateRequest({ v: 1, op: 'steer', run: 'r-0123abcd', text: 'x', by: 'mcp' }).ok, false);
  const typed = validateRequest({ v: 1, op: 'start', goal: 'g', mode: 'do', origin: { by: 'typed', surface: 'orb' } });
  assert.deepEqual(typed.req.origin, { by: 'typed', surface: 'orb' });
  assert.equal(validateRequest({ v: 1, op: 'start', goal: 'g', mode: 'do', origin: { by: 'voice', surface: 'orb' } }).ok, false, 'surface only with typed');
  assert.deepEqual([...ERP_DATA_TIERS], ['paid', 'local']);
  assert.equal(PROVIDER_INFO.groq.keyAccount, 'groq');
  assert.equal(PROVIDER_INFO.local.billing, 'local');
});

test('settings: wave 3 keys validated; kiosk defaults strict', () => {
  const base = { ...defaults(), provider: { name: 'openrouter', model: 'anthropic/claude-haiku-5.5', dataTier: 'paid' } };
  const ok = (o) => validate({ ...base, ...o }).ok;
  assert.ok(ok({ writeGate: { kioskSameSite: true }, orb: { kioskFullscreen: true } }));
  assert.ok(!ok({ writeGate: { kioskSameSite: 'yes' } }));
  assert.ok(!ok({ orb: { size: 2 } }));
  assert.ok(ok({ perception: { pageTextTokens: 6000 } }));
  assert.ok(!ok({ perception: { pageTextTokens: 6001 } }));
  assert.ok(ok({ provider: { name: 'groq', model: 'openai/gpt-oss-120b', dataTier: 'free' } }));
  assert.ok(ok({ provider: { name: 'local', model: 'qwen3-vl:8b', dataTier: 'local', endpoint: { kind: 'ollama' } } }));
  assert.ok(!ok({ provider: { name: 'local', model: 'qwen3-vl:8b', dataTier: 'local' } }), 'a local brain needs its endpoint');
  assert.ok(!ok({ provider: { name: 'local', model: 'm', dataTier: 'paid', endpoint: { kind: 'ollama' } } }), 'local is local');
  assert.ok(!ok({ provider: { name: 'groq', model: 'm', dataTier: 'local' } }), 'only a local brain is local');
  assert.ok(!ok({ provider: { name: 'local', model: 'm', endpoint: { kind: 'ollama', port: 8673 } } }), 'reserved port');
  assert.ok(!ok({ provider: { name: 'groq', model: 'm', endpoint: { kind: 'ollama' } } }));
  assert.ok(ok({ brainSplit: { enabled: true, step: { name: 'groq', model: 'openai/gpt-oss-20b', dataTier: 'free' } } }));
  assert.ok(ok({ brainSplit: { enabled: false } }));
  assert.ok(!ok({ brainSplit: { enabled: true } }), 'enabled needs a step brain');
  assert.ok(!ok({ brainSplit: { enabled: true, step: { name: 'claude-code', model: '' } } }), 'never a subscription step');
  assert.equal(wideSettings({}).perception.pageTextTokens, 1500);
  assert.equal(wideSettings({ profile: 'desktop' }).perception.pageTextTokens, 3000);
});

test('floor: the ERP accepts a local brain; images stay off ERP pages', () => {
  assert.ok(erpTierOk('paid') && erpTierOk('local'));
  assert.ok(!erpTierOk('free') && !erpTierOk('unknown') && !erpTierOk(undefined));
  assert.ok(imageTierAllowed({ name: 'local', dataTier: 'local' }));
  assert.ok(!imageTierAllowed({ name: 'local', dataTier: 'local' }, { erpTarget: true }));
  assert.ok(!imageTierAllowed({ name: 'groq', dataTier: 'free' }));
  assert.ok(imagesAllowed({ brainRow: { name: 'local', dataTier: 'local' }, providerCaps: { images: true } }).ok);
  assert.ok(!imagesAllowed({ brainRow: { name: 'local', dataTier: 'local' }, providerCaps: { images: false } }).ok, 'needs a vision model');
  const s = settings({ provider: { name: 'local', model: 'm', dataTier: 'local', endpoint: { kind: 'ollama' } } });
  const ctx = { mode: 'do', settings: s, erp: true, appRules: { erp: true }, tainted: true, pinnedOrigin: MOCK, cdpPort: 9333 };
  assert.notEqual(assess({ kind: 'erp_read', read: { model: 'sale.order', method: 'search_count' } }, page(`${MOCK}/odoo`), ctx).reason, 'ERP_TIER');
});

test('presets: a typed start is a person at the screen, never a voice start', () => {
  const p = presetById('c-x', 'kiosk', { presets: { custom: [{ id: 'c-x', label: 'X', base: 'browser', voice: 'off' }] } });
  assert.equal(presetAllowsStart({ mode: 'guide', source: 'voice' }, p).ok, false);
  assert.equal(presetAllowsStart({ mode: 'guide', source: 'typed' }, p).ok, true);
});

test('risk: open_site is auto navigation on the list; refused off it, in Guide and away from a tainted origin', () => {
  const ctx = (o = {}) => ({ mode: 'do', settings: settings(), erp: false, appRules: null, tainted: false, pinnedOrigin: MOCK, cdpPort: 9333, ...o });
  const a = assess({ kind: 'open_site', url: `${CANVA}/` }, page(`${MOCK}/odoo`), ctx());
  assert.equal(a.level, 'auto');
  assert.equal(a.category, 'navigation');
  assert.equal(assess({ kind: 'open_site', url: 'https://evil.example/' }, page(`${MOCK}/odoo`), ctx()).reason, 'site_not_allowed');
  assert.equal(assess({ kind: 'open_site', url: `${CANVA}/` }, page(`${MOCK}/odoo`), ctx({ mode: 'guide' })).level, 'block');
  assert.equal(assess({ kind: 'open_site', url: `${CANVA}/` }, page(`${MOCK}/odoo`), ctx({ tainted: true })).reason, 'tainted');
  assert.equal(assess({ kind: 'wait', seconds: 2 }, page(`${MOCK}/odoo`), ctx()).level, 'auto');
});

// ---------------------------------------------------------------- RunManager wiring

test('desktop profile: an approved non-ERP app gets a same-site permit; the ERP and a kiosk do not', async () => {
  const run = async (s, url, erp) => {
    const h = harness({ s, url, erp, calls: [call('click', { i: 2, say: 'Title' }), call('done', { say: 'ok' })] });
    h.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } });
    await ended(h);
    return h.rec.acts[0].permit;
  };
  assert.equal((await run(settings({ profile: 'desktop' }), `${CANVA}/design/1`, false)).sameSite, CANVA);
  assert.equal((await run(settings({ profile: 'desktop' }), `${MOCK}/odoo/sales/46`, true)).sameSite, undefined, 'ERP strict');
  assert.equal((await run(settings(), `${CANVA}/design/1`, false)).sameSite, undefined, 'kiosk strict');
  assert.equal((await run(settings({ writeGate: { kioskSameSite: true } }), `${CANVA}/design/1`, false)).sameSite, CANVA, 'kiosk opt-in');
});

test('step line: the act window tally is written for a DOM step that wrote or sent frames', async () => {
  const h = harness({ s: settings({ profile: 'desktop' }), url: `${CANVA}/d`, erp: false, calls: [call('click', { i: 2, say: 'Title' }), call('done', { say: 'ok' })] });
  h.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } });
  await ended(h);
  assert.equal(h.rec.steps.length, 1);
  assert.deepEqual(h.rec.steps[0].net, { writes: 0, blocked: 0, quietBlocked: 1, quietWrites: 0, sameSiteWrites: 2, wsFrames: 3 });
});

test('idle stop: a kiosk run gets onIdle; a desktop run does not', async () => {
  for (const [s, want] of [[settings(), 'function'], [settings({ profile: 'desktop' }), 'undefined']]) {
    const h = harness({ s, calls: [call('done', { say: 'ok' })] });
    h.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } });
    await ended(h);
    assert.equal(typeof h.rec.opened[0].onIdle, want);
  }
});

test('run rate: 30 an hour on a kiosk, 120 on a desktop', () => {
  const k = harness();
  k.m.starts = Array(30).fill(Date.now());
  assert.throws(() => k.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } }), (e) => e.code === 'HANDS_RATE');
  const d = harness({ s: settings({ profile: 'desktop' }), calls: [call('done', { say: 'ok' })] });
  d.m.starts = Array(30).fill(Date.now());
  assert.ok(d.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } }).run);
});

test('answer: done carries the capped answer; the bar keeps say; ERP runs share it locally only', async () => {
  const long = Array.from({ length: 70 }, (_, i) => `w${i}`).join(' ');
  const h = harness({ erp: false, url: `${CANVA}/d`, calls: [call('done', { say: 'Here it is', answer: `${long} see https://x.example/a?b=1` })] });
  const ui = fakeConn({ pid: 1, exe: '/usr/bin/quickshell' });
  await h.m.subscribe(ui, { run: '*', ui: true });
  h.m.start(null, { goal: 'what is it', mode: 'do', origin: { by: 'voice' } });
  await ended(h);
  const done = lastEvent(h, 'done');
  assert.equal(done.say, 'Here it is');
  assert.equal(done.answer.split(' ').length <= 60, true);
  assert.equal(done.answerShare, 'voice', 'no ERP: Voice may say it');
  const lastUi = ui.sent.filter((m) => m.type === 'ui').at(-1);
  assert.equal(lastUi.result.answer, done.answer);

  const e = harness({ calls: [call('click', { i: 2, say: 'Title' }), call('done', { say: 'Done', answer: 'Total is 42' })] });
  e.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'voice' } });
  await ended(e);
  assert.equal(lastEvent(e, 'done').answerShare, 'local', 'after an ERP page: caption only');
});

test('steer: denies the open card, the next brain turn reads the note, a 4th waiting is STEER_FULL', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = harness({
    calls: [
      call('click', { i: 1, say: 'Confirming' }), // a confirm card on the ERP
      async (input) => {
        await gate;
        return call('done', { say: input.history.some((x) => x.kind === 'steer') ? 'Saw it' : 'Missed it' });
      },
    ],
  });
  const ui = fakeConn({ pid: 1, exe: '/usr/bin/quickshell' });
  await h.m.subscribe(ui, { run: '*', ui: true });
  const { run } = h.m.start(null, { goal: 'confirm it', mode: 'do', origin: { by: 'cli' } });
  await until(() => h.types().includes('confirm'));
  const cli = fakeConn({ pid: 2, role: 'cli' });
  const r1 = await h.m.steer(cli, { run, text: 'also add the email', by: 'cli' });
  assert.deepEqual(r1, { pending: 1, n: 1 });
  const answered = lastEvent(h, 'answered');
  assert.deepEqual([answered.by, answered.allow], ['steer', false]);
  assert.equal(lastEvent(h, 'steered').text, 'also add the email');
  assert.equal(ui.sent.filter((m) => m.type === 'ui').at(-1).steer.pending, 1);
  // the next turn drained the first; three more wait for the brain, a fourth waiting is refused
  await until(() => h.rec.inputs.length === 2);
  for (const t of ['two', 'three', 'four']) await h.m.steer(cli, { run, text: t, by: 'cli' });
  await h.m.steer(cli, { run, text: 'five', by: 'cli' }).then(
    () => assert.fail('a fourth instruction fits'),
    (e) => assert.equal(e.code, 'STEER_FULL'),
  );
  release();
  await ended(h);
  assert.equal(lastEvent(h, 'done').say, 'Saw it');
  assert.equal(STEER_MAX_PENDING, 3);
  // Voice must be Voice; the overlay may say typed
  let go;
  const held = new Promise((r) => { go = r; });
  const h2 = harness({ calls: [async () => { await held; return call('done', { say: 'ok' }); }] });
  const r2 = h2.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } });
  await assert.rejects(h2.m.steer(fakeConn({ pid: 3, role: 'cli' }), { run: r2.run, text: 'x', by: 'voice' }), (e) => e.code === 'NOT_ALLOWED');
  go();
  await ended(h2);
});

test('loop: wait has a run budget; turnInfo reaches the brain; open_site is refused off the list', async () => {
  const seen = [];
  const provider = createScriptedProvider({
    calls: [
      (input) => { seen.push(input.turnInfo); return call('open_site', { site: 'https://evil.example', say: 'Opening' }); },
      (input) => { seen.push(input.turnInfo); return call('wait', { seconds: 30, say: 'Waiting' }); },
      (input) => { seen.push(input.turnInfo); return call('wait', { seconds: 30, until: 'text', text: 'Saved', say: 'Waiting' }); },
      (input) => {
        seen.push(input.turnInfo);
        const res = input.history.filter((x) => x.role === 'tool').map((x) => x.result);
        return call('done', { say: res.map((r) => (r.ok ? 'y' : 'n')).join('') });
      },
    ],
  });
  const waits = [];
  const r = await runLoop({
    goal: 'g', mode: 'do',
    deps: {
      provider, observe: async () => page(`${CANVA}/d`), assess: () => ({ level: 'auto', category: 'standardInput', permit: null }),
      act: async () => ({ ok: true }), allowedSites: () => settings().allowedSites, erpPage: () => false,
      wait: async (w) => { waits.push(w); return w.until === 'text' ? { found: true } : { idle: true }; },
    },
  });
  assert.equal(r.say, 'nyy', 'off-list refused in code; both waits ran');
  assert.deepEqual(waits.map((w) => [w.until, w.ms]), [[null, 30000], ['text', 30000]]);
  assert.deepEqual(seen.map((t) => t.turn), [0, 1, 2, 3]);
  assert.equal(seen[1].lastActFailed, true);
  assert.equal(seen[0].erp, false);
});

test('orb: a run waits for a full-screen orb to dock only where it may show and was chosen', async () => {
  const { orbSettleMs, ORB_SETTLE_MS } = await import('../lib/engine.mjs');
  const env = { MASLOW_HANDS_STATE_DIR: '/x', XDG_STATE_HOME: '/x' }; // no Omarchy kiosk flag under /x
  const full = () => '{"v":1,"scale":1,"view":"fullscreen"}';
  assert.equal(orbSettleMs({ env, settings: { profile: 'desktop' }, read: full }), ORB_SETTLE_MS);
  assert.equal(orbSettleMs({ env, settings: { profile: 'desktop' }, read: () => '{"view":"side"}' }), 0);
  assert.equal(orbSettleMs({ env, settings: { profile: 'desktop' }, read: () => { throw new Error('ENOENT'); } }), 0);
  assert.equal(orbSettleMs({ env, settings: { profile: 'kiosk' }, read: full }), 0, 'kiosk default: never full screen');
  assert.equal(orbSettleMs({ env, settings: { profile: 'kiosk', orb: { kioskFullscreen: true } }, preset: { id: 'lockdown' }, read: full }), 0);
  assert.equal(orbSettleMs({ env, settings: { profile: 'kiosk', orb: { kioskFullscreen: true } }, preset: { id: 'browser', base: 'browser' }, read: full }), ORB_SETTLE_MS);
});

// ---------------------------------------------------------------- final judge, 2026-12-22 (F2, F4, F6)

test('F4: a Hub or CLI steer leaves a paused run paused; an overlay or Voice steer resumes it', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = harness({ calls: [async () => { await gate; return call('done', { say: 'ok' }); }] });
  const ui = fakeConn({ pid: 1, exe: '/usr/bin/quickshell' });
  await h.m.subscribe(ui, { run: '*', ui: true });
  const { run } = h.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } });
  await until(() => h.rec.inputs.length === 1);
  assert.deepEqual(h.m.pause(null, { run, by: 'voice' }), { state: 'paused' });
  const cli = fakeConn({ pid: 2, role: 'cli' });
  assert.deepEqual(await h.m.steer(cli, { run, text: 'one', by: 'cli' }), { pending: 1, n: 1, paused: true });
  const hub = fakeConn({ pid: 4, role: 'hub' });
  assert.deepEqual(await h.m.steer(hub, { run, text: 'two', by: 'typed' }), { pending: 2, n: 2, paused: true });
  assert.equal(lastEvent(h, 'state').state, 'paused');
  // the overlay resumes it
  assert.deepEqual(await h.m.steer(ui, { run, text: 'three', by: 'typed' }), { pending: 3, n: 3 });
  assert.equal(lastEvent(h, 'state').state, 'working');
  // Voice resumes too
  h.m.pause(null, { run, by: 'voice' });
  await h.m.steer(fakeConn({ pid: 5, role: 'voice' }), { run, text: 'x', by: 'voice' }).catch((e) => assert.equal(e.code, 'STEER_FULL'));
  release();
  await ended(h);
});

test('F4: an overlay steer is refused while input is in flight; a failed Hub check names Hub', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let guard = true;
  const h = harness({
    calls: [async () => { await gate; return call('done', { say: 'ok' }); }],
    browserOver: { inputGuard: () => guard },
  });
  const ui = fakeConn({ pid: 1, exe: '/usr/bin/quickshell' });
  await h.m.subscribe(ui, { run: '*', ui: true });
  const { run } = h.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } });
  await until(() => h.rec.inputs.length === 1);
  await assert.rejects(h.m.steer(ui, { run, text: 'x', by: 'typed' }), (e) => e.code === 'NOT_ALLOWED' && /input in flight/.test(e.message));
  guard = false;
  assert.equal((await h.m.steer(ui, { run, text: 'x', by: 'typed' })).pending, 1);
  await assert.rejects(h.m.steer(fakeConn({ pid: 9, role: 'cli' }), { run, text: 'y', by: 'typed' }),
    (e) => e.code === 'NOT_ALLOWED' && /not Hub/.test(e.message));
  release();
  await ended(h);
});

test('F6: once a run has read ERP data, every turn counts as on the ERP for the split brain', async () => {
  const CANVA_PAGE = `${CANVA}/d`;
  let n = 0;
  const h = harness({
    calls: [
      call('click', { i: 2, say: 'Typing' }),
      (input) => call('done', { say: String(input.turnInfo.erp) }),
    ],
    browserOver: {
      // the first look is the ERP (taints the run); later looks report a non-ERP page
      async observe() { n += 1; return page(n === 1 ? `${MOCK}/odoo/sales/46` : CANVA_PAGE); },
      riskInfo: (snap) => ({ appRules: snap?.url?.startsWith(MOCK) ? { startUrl: `${MOCK}/odoo`, denyPaths: [], erp: true } : null, cdpPort: 9333, backUrl: null }),
    },
  });
  h.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } });
  await ended(h);
  assert.ok(h.rec.inputs.length >= 1);
  for (const i of h.rec.inputs) assert.equal(i.turnInfo.erp, true);
});

test('F2: a free Groq brain gets a smaller page; Groq waits show on the bar; plain lines for its failures', async () => {
  const { snapshotBudget, FREE_BRAIN_PERCEPTION } = await import('../lib/settings.mjs');
  const { PROVIDER_REASON_SAY } = await import('../lib/server/runs.mjs');
  const { GROQ_WAIT_SAY, GROQ_TOO_LARGE_SAY, GROQ_BUSY_SAY } = await import('../lib/providers/groq.mjs');
  const desk = { profile: 'desktop' };
  assert.deepEqual(snapshotBudget(desk), { pageTextTokens: 3000 });
  assert.deepEqual(snapshotBudget({ ...desk, provider: { name: 'groq', model: 'qwen/qwen3.8-27b', dataTier: 'free' } }),
    { pageTextTokens: 1000, maxElements: 60 });
  assert.deepEqual(snapshotBudget({ ...desk, provider: { name: 'groq', model: 'qwen/qwen3.8-27b', dataTier: 'paid' } }), { pageTextTokens: 3000 });
  assert.deepEqual(snapshotBudget({ ...desk, provider: { name: 'openrouter', model: 'a/b', dataTier: 'paid' },
    brainSplit: { enabled: true, step: { name: 'groq', model: 'openai/gpt-oss-20b', dataTier: 'free' } } }), { pageTextTokens: 1000, maxElements: 60 });
  assert.deepEqual(snapshotBudget({ ...desk, provider: { name: 'openrouter', model: 'a/b', dataTier: 'paid' },
    brainSplit: { enabled: false, step: { name: 'groq', model: 'openai/gpt-oss-20b', dataTier: 'free' } } }), { pageTextTokens: 3000 });
  // an owner's smaller budget stays smaller
  assert.equal(snapshotBudget({ profile: 'kiosk', perception: { pageTextTokens: 400 }, provider: { name: 'groq', dataTier: 'free' } }).pageTextTokens, 400);
  assert.equal(FREE_BRAIN_PERCEPTION.pageTextTokens, 1000);
  assert.deepEqual(PROVIDER_REASON_SAY, { rate_limited: GROQ_BUSY_SAY, too_large: GROQ_TOO_LARGE_SAY, cloud_model: PROVIDER_REASON_SAY.cloud_model });
  assert.match(PROVIDER_REASON_SAY.cloud_model, /cloud/);

  // the loop passes onWait to the brain; RunManager puts GROQ_WAIT_SAY on the bar
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = harness({
    calls: [async (input) => { input.onWait(45_000); await gate; return call('done', { say: 'ok' }); }],
  });
  const ui = fakeConn({ pid: 1, exe: '/usr/bin/quickshell' });
  await h.m.subscribe(ui, { run: '*', ui: true });
  h.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } });
  await until(() => ui.sent.some((m) => m.type === 'ui' && m.step?.say === GROQ_WAIT_SAY));
  release();
  await ended(h);

  // a too-large or cloud failure reaches the bar as its own line, not "I couldn't reach my brain"
  for (const [reason, say] of [['too_large', GROQ_TOO_LARGE_SAY], ['cloud_model', PROVIDER_REASON_SAY.cloud_model]]) {
    const { ProviderError } = await import('../lib/providers/errors.mjs');
    const h2 = harness({ calls: [() => { throw new ProviderError(reason); }] });
    h2.m.start(null, { goal: 'g', mode: 'do', origin: { by: 'cli' } });
    await ended(h2);
    assert.equal(lastEvent(h2, 'failed').say, say, reason);
  }
});

// hub/hands.py and hub/brains.py (the kiosk Hub page) are in img-kiosk-nyc-config only, not maslow-os hands/.
test('F3: status.json says which settings the engine reads; Hub uses the same number and cloud rule',
  { skip: !existsSync(new URL('../hub/hands.py', import.meta.url)) && 'hub/ not in this tree' }, async () => {
  const { createStatus } = await import('../lib/server/status.mjs');
  const { SETTINGS_WAVE, LOCAL_CLOUD_NAME_RE } = await import('../lib/protocol.mjs');
  const { readFileSync } = await import('node:fs');
  const writes = [];
  const fs = { mkdirSync() {}, writeFileSync(_p, t) { writes.push(t); }, renameSync() {} };
  const st = createStatus({ path: '/x/status.json', fs, timers: { setInterval: () => 0, clearInterval() {} } });
  assert.equal(SETTINGS_WAVE, 4, 'wave 4: the Open preset (decisions.md 2026-12-23 12:35)');
  assert.equal(st.get().settingsWave, SETTINGS_WAVE);
  const hub = readFileSync(new URL('../hub/hands.py', import.meta.url), 'utf8');
  assert.match(hub, new RegExp(`^SETTINGS_WAVE = ${SETTINGS_WAVE}$`, 'm'));
  for (const f of ['../hub/hands.py', '../hub/brains.py']) {
    assert.ok(readFileSync(new URL(f, import.meta.url), 'utf8').includes(`LOCAL_CLOUD_NAME_RE = re.compile(r"${LOCAL_CLOUD_NAME_RE.source}", re.IGNORECASE)`), f);
  }
  st.close();
});
