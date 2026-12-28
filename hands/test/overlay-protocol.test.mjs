// H19 overlay plugin: the protocol half of kiosk.hands-overlay, tested without
// a shell. The plugin keeps every decision it makes from engine data in
// hands/ui/Protocol.js (a QML `.pragma library`
// file of plain functions). This test loads that file in node and drives it
// with a real RunManager (fake browser, scripted brain): the snapshots the
// overlay parses are the engine's own, and the requests it builds go through
// lib/protocol.mjs validateRequest and RunManager itself.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

import { RunManager } from '../lib/server/runs.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import {
  validateRequest, encodeLine, LineDecoder, UI_PHASES, CARD_KINDS, MODES, UI_SILENCE_MS,
  CATCHER_CAP_S, CARD_TAP_GUARD_MS, MAX_FRAME, ANSWER_BY, MAX_VOICE_RECTS, VOICE_AREAS_MAX_AGE_MS,
} from '../lib/protocol.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PLUGIN = process.env.HANDS_OVERLAY_DIR || join(here, '..', 'ui');
const FIXTURES = join(here, 'fixtures');

/** Load Protocol.js the way QML does: top-level vars and functions become the library. */
function loadProtocol() {
  const src = readFileSync(join(PLUGIN, 'Protocol.js'), 'utf8');
  assert.ok(src.startsWith('.pragma library'), 'QML library pragma on line 1');
  const ctx = vm.createContext({});
  vm.runInContext(src.replace(/^\.pragma library/, ''), ctx, { filename: 'Protocol.js' });
  return ctx;
}
const P = loadProtocol();
/** vm objects come from another realm: compare as plain JSON. */
const plain = (x) => JSON.parse(JSON.stringify(x));

// ------------------------------------------------------------ engine harness

const MOCK = 'http://127.0.0.1:8765';
const QS = { pid: 4242, exe: '/usr/bin/quickshell' };

function settings(over = {}) {
  return {
    schemaVersion: 1, enabled: true, mode: 'do',
    allowedSites: [{ origin: MOCK, label: 'mock' }],
    provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
    confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
    revision: 1, updatedAt: '2026-12-21T00:00:00Z', updatedBy: 'test', ...over,
  };
}

function snap() {
  const url = `${MOCK}/odoo/sales/46`;
  const els = [
    [1, 'link', 'Customers', { tag: 'a', href: '/odoo/customers' }],
    [2, 'button', 'Confirm', { tag: 'button', type: 'object', name: 'action_confirm' }],
    [4, 'tab', 'Other Info', { tag: 'a', class: 'nav-link', href: '#' }],
  ];
  const _index = new Map();
  const elements = [];
  for (const [i, role, name, attrs] of els) {
    elements.push([i, role, name, {}]);
    _index.set(i, { backendNodeId: 1000 + i, rect: { x: 10, y: 40 * i, w: 96, h: 40 }, attrs });
  }
  return {
    url, origin: MOCK, title: 'S00046', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false },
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
  return { setTimeout: add('t'), setInterval: add('i'), clearTimeout: clear, clearInterval: clear, live };
}

/** A connection that serialises what it is sent, like the socket does. */
function wireConn(peer = null) {
  const decoder = new LineDecoder();
  const c = {
    lines: [], closers: [], closed: false,
    send(m) { c.lines.push(encodeLine(m)); return true; },
    keep() {},
    onClose(fn) { c.closers.push(fn); },
    close() { c.closed = true; for (const f of c.closers.splice(0)) f(); },
    peer: async () => peer,
    /** Everything sent so far, decoded as the overlay's SplitParser would see it. */
    received() {
      return c.lines.flatMap((l) => decoder.push(l)).map((x) => x.msg);
    },
  };
  return c;
}

const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, n = 300) {
  for (let k = 0; k < n; k++) {
    if (pred()) return;
    await tick();
  }
  throw new Error('condition not reached');
}
const call = (name, args) => ({ name, args });

function engine(calls, s = settings()) {
  const browser = {
    workspace: 4,
    windowAddress: '0xabc',
    observe: async () => snap(),
    riskInfo: () => ({ appRules: { startUrl: `${MOCK}/odoo`, denyPaths: [], erp: false }, cdpPort: 9333, backUrl: null }),
    targetRect: (a) => (a.i ? { x: 10, y: 40 * a.i, w: 96, h: 40 } : null),
    act: async () => ({ ok: true }),
    checkGate: async () => ({ ok: true }),
    mediaPlaying: async () => false,
    close: async () => {},
  };
  const events = [];
  const timers = fakeTimers();
  const m = new RunManager({
    loadSettings: () => ({ settings: s, error: null, enabled: true, revision: 1 }),
    router: { providerForRun: async () => createScriptedProvider({ calls }), touch() {}, state: () => ({ audience: 'public' }) },
    openBrowser: async () => browser,
    watchRun: () => ({ close() {} }),
    peerOf: (conn) => conn.peer(),
    appendActivity: () => {},
    status: { update() {}, runActive() {} },
    timers,
  });
  m.allSubs.add({ send: (e) => events.push(e), keep() {}, onClose() {}, closed: false });
  /** Fire (once) every live one-shot timer set for `ms`; returns how many fired. */
  const fire = (ms) => {
    let n = 0;
    for (const h of [...timers.live.values()]) {
      if (h.kind !== 't' || h.ms !== ms) continue;
      timers.live.delete(h.id);
      h.fn();
      n += 1;
    }
    return n;
  };
  return { m, events, browser, timers, fire, ended: () => events.some((e) => ['done', 'failed', 'stopped'].includes(e.type)) };
}

/**
 * The overlay's link, in node: subscribe through validateRequest and the
 * manager, then fold every line through Protocol.js classify().
 */
async function overlayLink(m) {
  const conn = wireConn(QS);
  const sub = validateRequest(P.subscribe(P.hello(400, 540, 960, P.reservedFor(540, 960, P.orbRect(null, 540, 960)), false)));
  assert.ok(sub.ok, JSON.stringify(sub.error));
  const res = await m.subscribe(conn, sub.req);
  assert.equal(res.ui, true);
  const link = {
    conn, ui: P.emptyUi(), uis: [], presses: [], read: 0,
    pump() {
      const msgs = conn.received();
      for (const msg of msgs) {
        const c = P.classify(msg, link.ui.seq);
        if (c.kind === 'ui') {
          link.ui = c.ui;
          link.uis.push(plain(c.ui));
        } else if (c.kind === 'press') link.presses.push(plain(c));
      }
      return link.ui;
    },
    /** Send what the overlay would send, through the same path as the socket. */
    async send(obj) {
      const v = validateRequest(JSON.parse(P.encode(obj)));
      assert.ok(v.ok, `${obj.op}: ${JSON.stringify(v.error)}`);
      return m[v.req.op](conn, v.req);
    },
  };
  await tick();
  link.pump();
  return link;
}

// ------------------------------------------------------------ tests

test('Protocol.js constants match lib/protocol.mjs', () => {
  assert.deepEqual(plain(P.PHASES).sort(), [...UI_PHASES].sort());
  assert.deepEqual(plain(P.MODES).sort(), [...MODES].sort());
  // Wave 3 Phase 0 adds 'steer' to ANSWER_BY (WAVE3 §0); the overlay knows it already.
  assert.deepEqual(plain(P.ANSWER_BY).sort(), [...new Set([...ANSWER_BY, 'steer'])].sort());
  assert.equal(P.UI_SILENCE_MS, UI_SILENCE_MS);
  assert.equal(P.CATCHER_CAP_MS, CATCHER_CAP_S * 1000);
  assert.equal(P.CARD_TAP_GUARD_MS, CARD_TAP_GUARD_MS);
  assert.equal(P.MAX_LINE, MAX_FRAME);
  for (const k of CARD_KINDS) assert.ok(P.normalizeCard({ kind: k, id: k === 'question' ? 'q1' : 'c1', nonce: 'a'.repeat(32) }) !== null, k);
});

test('every request the overlay builds passes validateRequest and carries no by', () => {
  const run = 'r-0a1b2c3d';
  const confirm = { kind: 'confirm', id: 'c3', nonce: '0123456789abcdef0123456789abcdef' };
  const question = { kind: 'question', id: 'q1', options: [{ id: 'o1', text: 'A' }, { id: 'o2', text: 'B' }] };
  const reqs = [
    P.subscribe(P.hello(400, 540, 960, [{ x: 16, y: 408, w: 508, h: 264 }], true)),
    P.answerConfirm(run, confirm, true),
    P.answerConfirm(run, confirm, false),
    P.answerQuestion(run, question, 'o2'),
    P.stop(run, false),
    P.stop(run, true),
    P.pause(run),
    P.resume(run),
    P.reservedNotice([{ x: 1, y: 2, w: 3, h: 4 }]),
  ];
  for (const r of reqs) {
    assert.ok(r, 'built');
    assert.equal(r.v, 1);
    assert.equal(r.by, undefined, `${r.op} stamps nothing`);
    const line = P.encode(r);
    assert.ok(line.endsWith('\n') && !line.slice(0, -1).includes('\n'), 'one JSON line');
    const v = validateRequest(JSON.parse(line));
    assert.ok(v.ok, `${r.op}: ${JSON.stringify(v.error)}`);
  }
  assert.equal(P.subscribe({}).run, '*');
  assert.equal(P.subscribe({}).ui, true);
  assert.equal(P.answerConfirm(run, confirm, true).nonce, confirm.nonce, 'nonce echoed');
  assert.equal(P.answerConfirm(run, confirm, 'yes').allow, false, 'only true allows');
  assert.equal(P.stop(run, true).reason, 'takeover');
  // Nothing to answer without the engine's card.
  assert.equal(P.answerConfirm(run, null, true), null);
  assert.equal(P.answerConfirm(run, { kind: 'confirm', id: 'c1' }, true), null, 'no nonce, no answer');
  assert.equal(P.answerConfirm(run, question, true), null);
  assert.equal(P.answerQuestion(run, question, 'o9'), null, 'only options on the card');
  assert.equal(P.answerConfirm(null, confirm, true), null);
});

test('do run: snapshots drive reach, press, card; Allow with the nonce is accepted as touch', async () => {
  const e = engine([call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'Quote confirmed' })]);
  const link = await overlayLink(e.m);
  assert.equal(link.ui.phase, 'idle', 'idle snapshot straight after subscribe');

  const { run } = e.m.start(null, { goal: 'confirm the quote', mode: 'do', origin: { by: 'voice', turn: 't1' } });
  await until(() => e.events.some((x) => x.type === 'confirm'));
  const ui = link.pump();
  assert.equal(ui.run, run);
  assert.equal(ui.mode, 'do');
  assert.equal(ui.phase, 'waiting');
  assert.equal(ui.card.kind, 'confirm');
  assert.match(ui.card.nonce, /^[0-9a-f]{32}$/);
  const ev = e.events.find((x) => x.type === 'confirm');
  assert.equal(ui.card.title, ev.title, 'card text is the engine card text');
  assert.equal(ui.card.detail, ev.detail);
  assert.ok(ui.card.expiresAt > Date.now() && ui.card.expiresAt < Date.now() + 46_000, 'expires_at read as epoch ms');
  assert.ok(P.secondsLeft(ui.card.expiresAt, Date.now()) <= 45);
  for (const u of link.uis) assert.ok(P.PHASES.includes(u.phase));
  for (let i = 1; i < link.uis.length; i++) assert.ok(link.uis[i].seq > link.uis[i - 1].seq, 'seq increases');

  // A wrong nonce is refused by the engine; the card's own nonce is accepted, stamped touch.
  await assert.rejects(link.send({ ...P.answerConfirm(run, ui.card, true), nonce: 'f'.repeat(32) }), { code: 'BAD_NONCE' });
  const r = await link.send(P.answerConfirm(run, ui.card, true));
  assert.equal(r.by, 'touch');
  // ux.md §5.1: the engine waits the hello's glide_ms + 80 ms before the press and the input.
  await until(() => [...e.timers.live.values()].some((h) => h.ms === 480));
  link.pump();
  assert.equal(link.presses.length, 0, 'no press before the pointer has landed');
  assert.equal(e.fire(480), 1);
  await until(e.ended);
  link.pump();

  const answered = link.uis.find((u) => u.answered);
  assert.deepEqual(answered.answered, { id: ui.card.id, allow: true, by: 'touch' });
  assert.equal(answered.card, null);
  assert.equal(link.presses.length, 1, 'one press for one act');
  assert.deepEqual([link.presses[0].x, link.presses[0].y], [58, 100], 'press at the target centre');
  const reaching = link.uis.find((u) => u.phase === 'reaching');
  assert.ok(reaching, 'a reaching snapshot before the press');
  const goal = P.pointerGoal(reaching, 540, 960);
  assert.deepEqual([goal.x, goal.y, goal.guide, goal.mirrored], [58, 100, false, false], 'pointer tip on the cursor');
  assert.equal(P.catcherWanted(reaching), true, 'catcher up while Do acts');
  assert.equal(link.ui.phase, 'done');
  // ORB-HORIZON §4.3: outcome and steps ride along (additive)
  assert.deepEqual(plain(link.ui.result), { ok: true, say: 'Quote confirmed', code: '', outcome: 'done', steps: 1 });
  assert.equal(P.pointerGoal(link.ui, 540, 960), null, 'pointer returns when done');
  assert.equal(P.catcherWanted(link.ui), false);
  assert.equal(P.resultHoldMs(link.ui.result), 8000);
});

test('Cancel: the overlay sees answered allow:false and nothing is pressed', async () => {
  const e = engine([call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })]);
  const link = await overlayLink(e.m);
  const { run } = e.m.start(null, { goal: 'x', mode: 'do', origin: { by: 'voice', turn: 't1' } });
  await until(() => e.events.some((x) => x.type === 'confirm'));
  const ui = link.pump();
  await link.send(P.answerConfirm(run, ui.card, false));
  await until(e.ended);
  link.pump();
  assert.ok(link.uis.some((u) => u.answered && u.answered.allow === false && u.answered.by === 'touch'));
  assert.equal(link.presses.length, 0, 'a cancelled step is never pressed');
  assert.ok(['done', 'stopped'].includes(link.ui.phase));
  assert.equal(P.pointerGoal(link.ui, 540, 960), null);
  assert.equal(P.resultHoldMs({ ok: false }), 12000);
});

test('question card: options from the engine, answer by option id', async () => {
  // R2#10: labels are page names (or Yes / No / Cancel), the title is fixed.
  const e = engine([call('ask', { say: 'Which Acme?', options: ['customers', 'Other Info'] }), call('done', { say: 'ok' })]);
  const link = await overlayLink(e.m);
  const { run } = e.m.start(null, { goal: 'x', mode: 'do', origin: { by: 'voice', turn: 't1' } });
  await until(() => e.events.some((x) => x.type === 'question'));
  const ui = link.pump();
  assert.equal(ui.card.kind, 'question');
  assert.equal(ui.card.title, 'Which one do you mean?', 'never the model text');
  assert.deepEqual(plain(ui.card.options.map((o) => o.text)), ['Customers', 'Other Info'], 'the page text, not the model spelling');
  const r = await link.send(P.answerQuestion(run, ui.card, ui.card.options[1].id));
  assert.equal(r.by, 'touch');
  await until(e.ended);
  assert.equal(e.events.find((x) => x.type === 'answered').option, ui.card.options[1].id);
});

test('pause from the catcher, paused card, resume and stop(takeover) from the overlay', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const e = engine([async () => { await gate; return { name: 'click', args: { i: 4, say: 'Tab' } }; }, call('done', { say: 'ok' })]);
  const link = await overlayLink(e.m);
  const { run } = e.m.start(null, { goal: 'x', mode: 'do', origin: { by: 'voice', turn: 't1' } });
  await until(() => link.pump().phase === 'working');
  assert.equal(P.catcherWanted(link.ui), true);

  assert.deepEqual(await link.send(P.pause(run)), { state: 'paused' });
  let ui = link.pump();
  assert.equal(ui.phase, 'paused');
  assert.equal(ui.card.kind, 'paused');
  assert.equal(ui.card.by, 'touch', 'engine stamped touch');
  assert.ok(ui.card.expiresAt > Date.now());
  assert.equal(P.catcherWanted(ui), false, 'catcher drops while the card asks');

  assert.deepEqual(await link.send(P.resume(run)), { state: 'working' });
  ui = link.pump();
  assert.equal(ui.phase, 'working');
  assert.equal(ui.card, null);

  await link.send(P.stop(run, true));
  release();
  await until(e.ended);
  link.pump();
  assert.equal(e.events.find((x) => x.type === 'stopped').by, 'touch');
  assert.equal(link.ui.phase, 'stopped');
});

test('guide run: target highlight, pointer parks outside the ring, no catcher', async () => {
  const e = engine([call('highlight', { i: 1, say: 'Tap Customers' }), call('done', { say: 'ok' })], settings({ mode: 'guide' }));
  const link = await overlayLink(e.m);
  e.m.start(null, { goal: 'x', mode: 'guide', origin: { by: 'voice', turn: 't1' } });
  await until(() => link.pump().target !== null);
  const ui = link.ui;
  assert.equal(ui.mode, 'guide');
  assert.deepEqual(plain(ui.target), { x: 10, y: 40, w: 96, h: 40, label: 'Tap Customers' });
  assert.equal(P.catcherWanted(ui), false, 'guide passes touches through');
  const ring = P.ringRect(ui.target);
  const goal = P.pointerGoal(ui, 540, 960);
  assert.equal(goal.guide, true);
  assert.deepEqual([goal.x, goal.y], [ring.x + ring.w + 4, ring.y + ring.h + 4]);
  e.m.stop(null, { run: ui.run, by: 'hub' });
  await until(e.ended);
});

test('classify: stale seq, bad frames, malformed cards and presses', () => {
  const base = { v: 1, type: 'ui', seq: 5, run: 'r-0a1b2c3d', mode: 'do', phase: 'waiting', step: { n: 2, say: 'Saving' }, cursor: { x: 1, y: 2, visible: true }, target: null, card: null, result: null, answered: null, actingAs: 'Mitchell Admin' };
  assert.equal(P.classify(base, 5).kind, 'ignore', 'same seq dropped');
  assert.equal(P.classify(base, 9).kind, 'ignore', 'older seq dropped');
  assert.equal(P.classify(base, 4).kind, 'ui');
  assert.equal(P.classify({ ...base, v: 2 }, -1).kind, 'ignore');
  assert.equal(P.classify({ ...base, phase: 'dancing' }, -1).kind, 'ignore');
  assert.equal(P.parseLine('{nope'), null);
  assert.equal(P.parseLine('x'.repeat(MAX_FRAME + 1)), null);

  const card = (c) => P.classify({ ...base, card: c }, -1).ui.card;
  assert.equal(card({ kind: 'confirm', id: 'c1', nonce: 'xyz', title: 'Save?' }), null, 'bad nonce: no card at all');
  assert.equal(card({ kind: 'confirm', id: 'zz', nonce: 'a'.repeat(32) }), null);
  assert.equal(card({ kind: 'mystery' }), null);
  const ok = card({ kind: 'confirm', id: 'c1', nonce: 'a'.repeat(32), title: 'Save\u0000 it?', detail: 'x'.repeat(500), category: 'recordWrite', confirmBy: 'whatever', expires_at: 1797000045 });
  assert.equal(ok.title, 'Save  it?', 'control characters removed');
  assert.equal(ok.detail.length, 160, 'capped');
  assert.equal(ok.confirmBy, 'touch_only', 'unknown confirmBy is touch only');
  assert.equal(ok.expiresAt, 1797000045000, 'epoch seconds accepted');
  const q = card({ kind: 'question', id: 'q2', title: 'Which?', options: [{ id: 'o1', text: 'A' }, { id: 'bad', text: 'B' }, 'C'] });
  assert.deepEqual(plain(q.options), [{ id: 'o1', text: 'A' }], 'malformed options dropped');

  const press = P.classify({ v: 1, type: 'press', run: 'r-0a1b2c3d', x: 58, y: 100 }, 0);
  assert.deepEqual(plain(press), { kind: 'press', run: 'r-0a1b2c3d', x: 58, y: 100 });
  assert.equal(P.classify({ v: 1, type: 'press', x: 'a', y: 1 }, 0).kind, 'ignore');
  const reply = P.classify({ v: 1, ok: false, error: { code: 'UI_TAKEN', message: 'taken' }, id: 'sub' }, 0);
  assert.equal(reply.kind, 'reply');
  assert.equal(reply.id, 'sub');
  assert.equal(reply.error.code, 'UI_TAKEN');
  assert.equal(P.modeLabel('dry_run'), 'Dry run');
  assert.equal(P.modeLabel('guide'), 'Guide');
  assert.equal(P.modeLabel('do'), 'Do');
});

test('geometry: glide, orb, mirror, ring, label, reserved rects', () => {
  assert.equal(P.glideMs(0), 240);
  assert.equal(P.glideMs(570), 400);
  assert.equal(P.glideMs(5000), 480);
  assert.equal(P.reachMs(0), 320, 'reach is never shorter than the 320 ms grow');

  // NYC's saved orb position (ux.md §1): button at x 420, y 317, 104 x 104.
  const orb = P.orbRect({ orb_position: { x: 1, y: 0.36573634637850466 } }, 540, 960, 88);
  assert.deepEqual(plain(orb), { x: 420, y: 317, w: 104, h: 104, held: 88 });
  assert.deepEqual(plain(P.orbRect(null, 540, 960)), { x: 416, y: 836, w: 104, h: 104, held: 88 }, 'default bottom-right');
  assert.deepEqual(plain(P.orbHole(orb)), { x: 412, y: 309, w: 120, h: 120 });
  const edge = P.orbEdge(orb, 0, 369);
  assert.ok(Math.abs(edge.x - (472 - 34.76)) < 0.01 && Math.abs(edge.y - 369) < 0.01, 'edge = C + 0.79 x 44 toward the target');

  assert.equal(P.mirrored(482, 540), false);
  assert.equal(P.mirrored(483, 540), true);
  const tiny = P.ringRect({ x: 100, y: 100, w: 20, h: 20 });
  assert.deepEqual([tiny.w, tiny.h, tiny.x + tiny.w / 2, tiny.y + tiny.h / 2], [56, 56, 110, 110], 'min 56, centred');
  const nearEdge = P.guidePark({ x: 440, y: 300, w: 80, h: 40 }, 540, 960);
  assert.equal(nearEdge.mirrored, true, 'parks lower-left near the right edge');
  assert.equal(nearEdge.x, 434 - 4);

  const ring = P.ringRect({ x: 60, y: 300, w: 120, h: 40 });
  const below = P.labelPlace(ring, 170, 46, 540, 960, null, false);
  assert.equal(below.above, false, 'no room above y 240');
  assert.ok(below.x + 170 <= ring.x + ring.w, 'label clear of the parked pointer');
  const above = P.labelPlace(P.ringRect({ x: 60, y: 500, w: 120, h: 40 }), 170, 46, 540, 960, null, false);
  assert.equal(above.above, true);
  const nearOrb = P.labelPlace(P.ringRect({ x: 380, y: 440, w: 120, h: 40 }), 200, 46, 540, 960, P.orbHole(orb), false);
  assert.equal(nearOrb.above, false, 'flips away from the orb hole');

  const [maint, presenter] = plain(P.cornerRects(540));
  assert.deepEqual(maint, { x: 0, y: 26, w: 56, h: 56 });
  assert.deepEqual(presenter, { x: 476, y: 26, w: 64, h: 64 });
  const kb = P.keyboardRect({ size: 1, x: 0.4878, y: 0.4694 }, 540, 960);
  assert.ok(kb.w > 380 && kb.w < 440 && kb.h > 230 && kb.h < 260, JSON.stringify(kb));
  assert.ok(kb.y > 300 && kb.y < 360, 'the glass keyboard sits mid-panel');
  assert.equal(P.barBottom(960), 672);
  assert.deepEqual(plain(P.reservedFor(540, 960, orb)[0]), { x: 16, y: 408, w: 508, h: 264 });
});

test('fixtures under test/fixtures/ui-*.jsonl are valid overlay input', () => {
  const files = readdirSync(FIXTURES).filter((f) => /^ui-.*\.jsonl$/.test(f));
  assert.ok(files.length >= 4, 'fixtures present');
  for (const f of files) {
    let seq = -1;
    let n = 0;
    for (const line of readFileSync(join(FIXTURES, f), 'utf8').split('\n')) {
      if (!line.trim() || line.startsWith('#')) continue;
      const msg = JSON.parse(line);
      if (msg.delay_ms !== undefined && Object.keys(msg).length === 1) continue;
      const c = P.classify(msg, seq);
      assert.notEqual(c.kind, 'ignore', `${f}: ${line}`);
      if (c.kind === 'ui') {
        seq = c.ui.seq;
        if (msg.card) assert.ok(c.ui.card, `${f}: card kept`);
      }
      n += 1;
    }
    assert.ok(n > 0, f);
  }
});

// ------------------------------------------------------------ wave 2 (WAVE2.md §6, §1.2, §2.2)

const uiMsg = (over = {}) => ({ v: 1, type: 'ui', seq: 1, run: 'r-0f1e2d3c', mode: 'do', phase: 'working', ...over });

test('wave 2: the chip shows the preset name when it is short, else today\'s words', () => {
  const u = P.normalizeUi(uiMsg({ access: { mode: 'browser', app: null, presetLabel: 'Visitors, show only' } }));
  assert.equal(u.access.presetLabel, 'Visitors, show only');
  assert.equal(P.accessLabel(u.access), 'Visitors, show only');
  assert.equal(P.accessLine(u), 'Visitors, show only');
  const staff = P.normalizeUi(uiMsg({ access: { mode: 'full_desktop', app: 'Canva', presetLabel: 'Staff, whole desktop' } }));
  assert.equal(P.accessLine(staff), 'Staff, whole desktop · Canva', 'the app still follows while working');

  const at32 = 'x'.repeat(32);
  assert.equal(P.normalizeUi(uiMsg({ access: { mode: 'browser', presetLabel: at32 } })).access.presetLabel, at32);
  const long = P.normalizeUi(uiMsg({ access: { mode: 'browser', presetLabel: 'x'.repeat(33) } }));
  assert.equal(long.access.presetLabel, undefined, 'never cut: a longer name is dropped');
  assert.equal(P.accessLabel(long.access), 'Browser only');
  // 32 characters counted as characters, not UTF-16 units
  const emoji = '\u{1F600}'.repeat(20);
  assert.equal(P.normalizeUi(uiMsg({ access: { mode: 'browser', presetLabel: emoji } })).access.presetLabel, emoji);
  for (const bad of ['', '   ', 7, null, { a: 1 }]) {
    const b = P.normalizeUi(uiMsg({ access: { mode: 'presenter', presetLabel: bad } }));
    assert.equal(P.accessLabel(b.access), 'Presenter', JSON.stringify(bad));
  }
  const ctl = P.normalizeUi(uiMsg({ access: { mode: 'browser', presetLabel: 'Front\u0007desk' } }));
  assert.equal(ctl.access.presetLabel, 'Front desk', 'control characters become spaces');
  assert.equal(P.accessLabel({ mode: 'browser', presetLabel: 'a\u0000b' }), 'Browser only', 'raw control characters never shown');
  assert.equal(P.accessLabel({ mode: 'browser', presetLabel: 'y'.repeat(33) }), 'Browser only');
  assert.equal(P.normalizeUi(uiMsg({ access: { mode: 'lockdown', presetLabel: 'Visitors, show only' } })).access, null, 'access mode still checked');
  assert.equal(P.accessLabel(null), '');
});

test('wave 2: "Using saved steps" while ui.replay is set, fixed words only', () => {
  assert.equal(plain(P.emptyUi()).replay, null);
  const u = P.normalizeUi(uiMsg({ replay: { n: 2, of: 7, title: '<b>Quote</b>' } }));
  assert.deepEqual(plain(u.replay), { n: 2, of: 7 }, 'only n and of are kept');
  assert.equal(P.replayLabel(u), 'Using saved steps');
  assert.equal(P.replayLabel(P.normalizeUi(uiMsg())), '');
  for (const bad of [null, true, 'yes', { n: 1 }, { n: -1, of: 3 }, { n: 'a', of: 3 }, { n: 1, of: Infinity }]) {
    const b = P.normalizeUi(uiMsg({ replay: bad }));
    assert.equal(b.replay, null, JSON.stringify(bad));
    assert.equal(P.replayLabel(b), '');
  }
  assert.equal(P.replayLabel(null), '');
});

test('wave 2: screens, screenFor and pointerGoalOn per screen', () => {
  const list = [{ name: 'eDP-1', width: 540, height: 960 }, { name: 'HDMI-A-1', width: 1920, height: 1080 }, { name: 'bad name!', width: 1, height: 1 }];
  const screens = P.screensFrom(list, 'HDMI-A-1');
  assert.deepEqual(plain(screens), [
    { name: 'eDP-1', width: 540, height: 960, main: false },
    { name: 'HDMI-A-1', width: 1920, height: 1080, main: true },
  ]);
  assert.deepEqual(plain(P.screensFrom(list, '')).map((s) => s.main), [true, false], 'unknown main: the first screen');
  assert.deepEqual(plain(P.screensFrom(list, 'DP-9')).map((s) => s.main), [true, false]);
  assert.deepEqual(plain(P.screensFrom([list[0], list[0]], '')).length, 1, 'a name once');
  assert.deepEqual(plain(P.screensFrom(null, 'x')), []);
  // a QML list property is array-like, not always an Array
  assert.equal(P.screensFrom({ length: 1, 0: list[1] }, '').length, 1);

  assert.equal(P.screenFor('', screens), 'HDMI-A-1', "'' is the main screen");
  assert.equal(P.screenFor('eDP-1', screens), 'eDP-1');
  assert.equal(P.screenFor('DP-9', screens), '', 'an unknown monitor is drawn nowhere');
  assert.equal(P.screenFor('', list.slice(0, 2)), 'eDP-1', 'no main flag: the first');
  assert.equal(P.screenFor('', []), '');
  assert.equal(P.screenFor('eDP-1', null), '');

  const [edp, hdmi] = plain(screens);
  const doUi = (cursor) => P.normalizeUi(uiMsg({ cursor }));
  const onHdmi = doUi({ x: 1890, y: 500, visible: true, monitor: 'HDMI-A-1' });
  assert.equal(P.pointerGoalOn(onHdmi, edp), null);
  assert.deepEqual(plain(P.pointerGoalOn(onHdmi, hdmi)), { x: 1890, y: 500, mirrored: true, guide: false }, 'mirrored against 1920');
  assert.equal(P.pointerGoalOn(doUi({ x: 500, y: 500, visible: true, monitor: 'HDMI-A-1' }), hdmi).mirrored, false, 'not against the main 540');
  assert.equal(P.pointerScreen(onHdmi, screens), 'HDMI-A-1');
  const noMon = doUi({ x: 100, y: 100, visible: true });
  assert.equal(P.pointerGoalOn(noMon, edp), null);
  assert.equal(P.pointerGoalOn(noMon, hdmi).x, 100, 'no monitor: the main screen');
  assert.equal(P.pointerGoalOn(doUi({ x: 1, y: 1, visible: false, monitor: 'HDMI-A-1' }), hdmi), null, 'hidden cursor');
  assert.equal(P.pointerScreen(doUi({ x: 1, y: 1, visible: false }), screens), '');
  assert.equal(P.pointerGoalOn({ ...plain(onHdmi), shot: true }, hdmi), null, 'nothing during a screenshot');
  for (const phase of ['idle', 'done', 'stopped']) assert.equal(P.pointerGoalOn({ ...plain(onHdmi), phase }, hdmi), null, phase);
  assert.equal(P.pointerGoalOn(onHdmi, null), null);

  const guide = P.normalizeUi(uiMsg({ mode: 'guide', phase: 'waiting', target: { x: 264, y: 368, w: 96, h: 40, label: 'Tap Save' } }));
  const mainSmall = { name: 'eDP-1', width: 540, height: 960, main: true };
  assert.equal(P.pointerGoalOn(guide, { ...mainSmall, main: false }), null, 'guide parks on the main screen only');
  assert.deepEqual(plain(P.pointerGoalOn(guide, mainSmall)), plain(P.pointerGoal(guide, 540, 960, 'eDP-1')), 'same as wave 1 on the main screen');
  assert.equal(P.pointerScreen(guide, P.screensFrom(list, 'eDP-1')), 'eDP-1');
  // wave 1's pointerGoal is unchanged for one screen
  assert.deepEqual(plain(P.pointerGoalOn(noMon, mainSmall)), plain(P.pointerGoal(noMon, 540, 960, 'eDP-1')));
});

// ------------------------------------------------------------ wave 3 (WAVE3.md §4.2, §2.2, §1.6)

test('wave 3: orb size 1.5 moves the orb rect, the hole, the reserved rects and the pointer start', () => {
  const pos = { orb_position: { x: 1, y: 0.36573634637850466 } };
  // Matches the orb patch: OrbPrefs.stageRect side rect at the same scale (voice-patch/orb/test).
  const big = P.orbRect(pos, 540, 960, 88, 1.5);
  assert.deepEqual(plain(big), { x: Math.round(16 + 1 * (540 - 148 - 32)), y: Math.round(16 + 0.36573634637850466 * (960 - 148 - 32)), w: 148, h: 148, held: 132 });
  assert.deepEqual(plain(P.orbRect(null, 540, 960, 88, 1.5)), { x: 372, y: 792, w: 148, h: 148, held: 132 });
  assert.deepEqual(plain(P.orbHole(big)), { x: big.x - 8, y: big.y - 8, w: 164, h: 164 });
  assert.deepEqual(plain(P.reservedFor(540, 960, big)[1]), plain(P.orbHole(big)));
  // the Drop starts from the bigger orb's edge even when the caller passes the stock 88
  const edge = P.orbEdge(big, 0, big.y + 74, P.ORB_HELD);
  assert.ok(Math.abs(edge.x - (big.x + 74 - 0.79 * 66)) < 0.01, JSON.stringify(edge));
  // scale is clamped like the orb's own (0.75..2.5, 0.25 steps); junk is 1; undefined is 1
  assert.equal(P.orbRect(null, 540, 960, 88, 9).w, 220 + 16);
  assert.equal(P.orbRect(null, 540, 960, 88, 0.1).w, 66 + 16);
  assert.equal(P.orbRect(null, 540, 960, 88, 'x').w, 104);
  assert.equal(P.orbRect(null, 540, 960, 88, undefined).w, 104);
  assert.equal(P.orbScale(1.63), 1.75);
  assert.equal(P.orbScale('2'), 2);
  assert.equal(P.orbScaleFrom('{"v":1,"scale":1.5,"view":"fullscreen"}'), 1.5);
  assert.equal(P.orbScaleFrom('{"view":"side"}'), 1, 'no scale key: 1');
  assert.equal(P.orbScaleFrom('{half'), null, 'unreadable: keep the last good value');
  assert.equal(P.orbScaleFrom(''), null);
  assert.equal(P.orbScaleFrom('[1.5]'), null);
});

test('wave 3: the orb patch is found beside the panel Voice loads (judge O1-3)', () => {
  assert.equal(P.voiceEntryDir('{"id":"maslow.voice","entryPoints":{"panel":"0.1.5-47/Panel.qml"}}'), '0.1.5-47');
  assert.equal(P.voiceEntryDir(readFileSync('/dev/null', 'utf8')), null, 'empty');
  for (const bad of ['{oops', '[]', '{"entryPoints":{}}', '{"entryPoints":{"panel":"../x/Panel.qml"}}',
    '{"entryPoints":{"panel":"../Panel.qml"}}', '{"entryPoints":{"panel":"a/b/Panel.qml"}}',
    '{"entryPoints":{"panel":"/abs/Panel.qml"}}', '{"entryPoints":{"panel":"0.1.5-47/Other.qml"}}',
    '{"entryPoints":{"panel":["0.1.5-47/Panel.qml"]}}']) {
    assert.equal(P.voiceEntryDir(bad), null, bad);
  }
  assert.equal(P.orbPatchMarked('// maslow-hands orb-patch (kiosk/hands/design/WAVE3.md §4)\nItem {}'), true);
  assert.equal(P.orbPatchMarked('import QtQuick\nItem {}'), false, 'not ours');
  assert.equal(P.orbPatchMarked(undefined), false);
});

test('wave 3: ui.result.answer is capped plain text; answerText reads it', () => {
  const words = Array.from({ length: 60 }, (_, i) => `w${i}`).join(' ');
  const u = P.normalizeUi(uiMsg({ phase: 'done', result: { ok: true, say: 'Done.', answer: words } }));
  assert.equal(u.result.answer, words);
  assert.equal(P.answerText(u), words);
  const long = P.normalizeUi(uiMsg({ phase: 'done', result: { ok: true, say: 'Done.', answer: 'x'.repeat(900) } }));
  assert.equal(long.result.answer.length, 420, 'ANSWER_MAX_CHARS');
  const ctl = P.normalizeUi(uiMsg({ phase: 'done', result: { ok: true, say: 'Done.', answer: '<b>3</b>\u0000 open\n' } }));
  assert.equal(ctl.result.answer, '<b>3</b>  open', 'control characters out; shown as plain text by the bar');
  const none = P.normalizeUi(uiMsg({ phase: 'done', result: { ok: true, say: 'Done.', answer: '   ' } }));
  assert.equal('answer' in none.result, false, 'blank answer dropped');
  assert.equal(P.answerText(P.normalizeUi(uiMsg({ phase: 'done', result: { ok: true, say: 'Done.', answer: 7 } }))), '');
  assert.equal(P.answerText(P.normalizeUi(uiMsg())), '');
  assert.equal(P.answerText(null), '');
});

test('wave 3: ui.steer pending count and the bar note; answered by steer', () => {
  assert.equal(P.normalizeUi(uiMsg()).steer, null);
  assert.deepEqual(plain(P.normalizeUi(uiMsg({ steer: { pending: 2 } })).steer), { pending: 2 });
  assert.deepEqual(plain(P.normalizeUi(uiMsg({ steer: { pending: 99 } })).steer), { pending: 3 }, 'at most STEER_MAX_PENDING');
  assert.equal(P.normalizeUi(uiMsg({ steer: { pending: 'two' } })).steer, null);
  assert.equal(P.normalizeUi(uiMsg({ steer: null })).steer, null);
  assert.equal(P.steerLabel(P.normalizeUi(uiMsg({ steer: { pending: 1 } }))), '1 added instruction waiting');
  assert.equal(P.steerLabel(P.normalizeUi(uiMsg({ steer: { pending: 3 } }))), '3 added instructions waiting');
  assert.equal(P.steerLabel(P.normalizeUi(uiMsg({ steer: { pending: 0 } }))), '');
  assert.equal(P.steerLabel(null), '');
  const a = P.normalizeUi(uiMsg({ answered: { id: 'c1', allow: false, by: 'steer' } }));
  assert.deepEqual(plain(a.answered), { id: 'c1', allow: false, by: 'steer' });
});

// ------------------------------------------------------------ ORB-HORIZON (lane G4): the orb bridge

test('orb horizon: normalizeUi passes result outcome, steps and writes; bad values dropped', () => {
  const r = (result) => plain(P.normalizeUi(uiMsg({ phase: 'stopped', result })).result);
  assert.deepEqual(r({ ok: false, say: 'Stopped.', outcome: 'stopped', steps: 3 }), { ok: false, say: 'Stopped.', code: '', outcome: 'stopped', steps: 3 });
  assert.deepEqual(r({ ok: false, say: 'x', outcome: 'failed', steps: 0, writes: 0 }), { ok: false, say: 'x', code: '', outcome: 'failed', steps: 0, writes: 0 });
  assert.deepEqual(r({ ok: true, say: 'x', outcome: 'done', steps: 25, writes: 2 }), { ok: true, say: 'x', code: '', outcome: 'done', steps: 25, writes: 2 });
  for (const bad of [{ outcome: 'blocked' }, { outcome: 'DONE' }, { outcome: 7 }, { steps: 26 }, { steps: -1 }, { steps: 1.5 }, { steps: '3' },
    { writes: -1 }, { writes: 0.5 }, { writes: 'none' }, { writes: Infinity }]) {
    const out = r({ ok: false, say: 'x', ...bad });
    assert.deepEqual(out, { ok: false, say: 'x', code: '' }, JSON.stringify(bad));
  }
  // an old engine sends none of them: the orb reads ok:false as failed
  const old = P.normalizeUi(uiMsg({ phase: 'stopped', result: { ok: false, say: 'x' } }));
  assert.equal(P.resultOutcome(old), 'failed');
  assert.equal(P.resultOutcome(P.normalizeUi(uiMsg({ phase: 'done', result: { ok: true, say: 'x' } }))), 'done');
  assert.equal(P.resultOutcome(P.normalizeUi(uiMsg())), '');
  assert.deepEqual(plain(P.RESULT_OUTCOMES), ['done', 'failed', 'stopped']);
});

test('orb horizon: the bridge\'s requests pass validateRequest; typed text trimmed and bounded, never cut', () => {
  const s = P.typedStart('open the quotes');
  assert.deepEqual(plain(s), { v: 1, op: 'start', goal: 'open the quotes', mode: 'do', origin: { by: 'typed', surface: 'orb' } });
  assert.ok(validateRequest(JSON.parse(P.encode(s))).ok);
  const st = P.steerTyped('r-0a1b2c3d', 'the other one');
  assert.deepEqual(plain(st), { v: 1, op: 'steer', run: 'r-0a1b2c3d', text: 'the other one', by: 'typed' });
  const v = validateRequest(JSON.parse(P.encode(st)));
  assert.ok(v.ok, JSON.stringify(v.error));
  assert.equal(v.req.by, 'typed');
  assert.equal(P.typedStart(''), null);
  assert.equal(P.steerTyped(null, 'x'), null);
  assert.deepEqual(plain(P.typedText('  hi\u0007 there \n', 2000)), { ok: true, text: 'hi  there' });
  assert.deepEqual(plain(P.typedText('   ', 2000)), { ok: false, code: 'EMPTY' });
  assert.deepEqual(plain(P.typedText(7, 2000)), { ok: false, code: 'EMPTY' });
  assert.deepEqual(plain(P.typedText('x'.repeat(2001), 2000)), { ok: false, code: 'TOO_LONG' });
  assert.equal(P.typedText(` ${'x'.repeat(2000)} `, 2000).ok, true, 'outer spaces do not count');
  assert.equal(P.MAX_GOAL_CHARS, 2000);
  assert.equal(P.STEER_MAX_CHARS, 500);
  // the bounds are the engine's
  assert.equal(validateRequest({ v: 1, op: 'start', goal: 'x'.repeat(P.MAX_GOAL_CHARS + 1), mode: 'do', origin: { by: 'typed', surface: 'orb' } }).ok, false);
  assert.equal(validateRequest({ v: 1, op: 'steer', run: 'r-0a1b2c3d', text: 'x'.repeat(P.STEER_MAX_CHARS + 1), by: 'typed' }).ok, false);
});

test('orb horizon: a typed start and a typed steer from the overlay connection are accepted by RunManager', async () => {
  const e = engine([call('ask', { say: 'Which Acme?', options: ['customers', 'Other Info'] }), call('done', { say: 'ok' })]);
  const link = await overlayLink(e.m);
  const r = await link.send(P.typedStart('which acme is it'));
  assert.match(r.run, /^r-[0-9a-f]{8}$/);
  assert.equal(e.m.run.source, 'typed');
  assert.equal(e.m.run.origin.surface, 'orb');
  await until(() => e.events.some((x) => x.type === 'question'));
  const ui = link.pump();
  assert.ok(P.runOn(ui));
  assert.equal(P.startable(ui), false);
  const s = await link.send(P.steerTyped(r.run, 'the second one'));
  assert.equal(s.pending, 1);
  assert.equal(e.events.find((x) => x.type === 'steered').by, 'typed');
  await until(e.ended);
  link.pump();
});

test('orb horizon: pausable only while Hands acts; the engine does not pause a run waiting on a card (judge G4 F4)', async () => {
  for (const phase of ['reaching', 'working']) assert.equal(P.pausable(P.normalizeUi(uiMsg({ phase }))), true, phase);
  for (const phase of ['waiting', 'paused', 'idle', 'done', 'stopped']) assert.equal(P.pausable(P.normalizeUi(uiMsg({ phase }))), false, phase);
  assert.equal(P.pausable(null), false);
  assert.equal(P.pausable(P.normalizeUi(uiMsg({ phase: 'working', run: null }))), false, 'no run');
  // what OrbBridge.pause() spares the engine: a pause while a question waits is not taken
  const e = engine([call('ask', { say: 'Which Acme?', options: ['customers', 'Other Info'] }), call('done', { say: 'ok' })]);
  const link = await overlayLink(e.m);
  const r = await link.send(P.typedStart('which acme is it'));
  await until(() => e.events.some((x) => x.type === 'question'));
  const ui = link.pump();
  assert.equal(ui.phase, 'waiting');
  assert.equal(P.pausable(ui), false);
  const p = await link.send(P.pause(r.run));
  assert.equal(p.state, 'waiting', 'the engine replies waiting and the phase stays');
  assert.equal(link.pump().phase, 'waiting');
  await link.send(P.stop(r.run, false));
  await until(e.ended);
  link.pump();
});

test('orb horizon: claims; a confirm or a paused card is never the orb\'s', () => {
  const all = ['question', 'result', 'stopped', 'failed'];
  assert.deepEqual(plain(P.cleanClaims(['question', 'confirm', 'paused', 'result', 'question', 7])), ['question', 'result']);
  assert.deepEqual(plain(P.cleanClaims('question')), []);
  const q = { kind: 'question', id: 'q1', options: [] };
  const confirm = { kind: 'confirm', id: 'c1', nonce: 'a'.repeat(32) };
  const paused = { kind: 'paused', by: 'touch' };
  const waiting = P.normalizeUi(uiMsg({ phase: 'waiting' }));
  assert.equal(P.claimedKind(waiting, q, all), 'question');
  assert.equal(P.claimedKind(waiting, q, ['result']), '');
  assert.equal(P.claimedKind(waiting, confirm, all.concat(['confirm'])), '', 'confirm never');
  assert.equal(P.claimedKind(P.normalizeUi(uiMsg({ phase: 'paused' })), paused, all.concat(['paused'])), '', 'paused never');
  const done = P.normalizeUi(uiMsg({ phase: 'done', result: { ok: true, say: 'x', outcome: 'done', steps: 2 } }));
  assert.equal(P.claimedKind(done, null, all), 'result');
  assert.equal(P.claimedKind(done, null, ['question', 'stopped', 'failed']), '', 'after: stay leaves the result to the overlay');
  const stopped = P.normalizeUi(uiMsg({ phase: 'stopped', result: { ok: false, say: 'x', outcome: 'stopped', steps: 2 } }));
  assert.equal(P.claimedKind(stopped, null, all), 'stopped');
  const failed = P.normalizeUi(uiMsg({ phase: 'stopped', result: { ok: false, say: 'x', outcome: 'failed' } }));
  assert.equal(P.claimedKind(failed, null, all), 'failed');
  assert.equal(P.claimedKind(failed, null, ['stopped']), '');
  const oldFail = P.normalizeUi(uiMsg({ phase: 'stopped', result: { ok: false, say: 'x' } }));
  assert.equal(P.claimedKind(oldFail, null, all), 'failed', 'an old engine: not ok is failed');
  assert.equal(P.claimedKind(P.normalizeUi(uiMsg()), null, all), '', 'working: nothing to claim');
  assert.equal(P.claimedKind(done, null, []), '');
  assert.equal(P.claimedKind(null, null, all), '');
});

test('orb horizon: keep-clear rect and the bar beside the docked orb (desktop); today\'s place otherwise', () => {
  assert.deepEqual(plain(P.keepClearRect({ x: 600, y: 300, w: 500, h: 400 }, 1920, 1080)), { x: 600, y: 300, w: 500, h: 400 });
  assert.deepEqual(plain(P.keepClearRect({ x: -10, y: 900, w: 100, h: 400 }, 1920, 1080)), { x: 0, y: 900, w: 90, h: 180 }, 'clipped to the screen');
  for (const bad of [null, {}, { x: 1, y: 1, w: 0, h: 5 }, { x: 'a', y: 1, w: 5, h: 5 }, { x: 3000, y: 1, w: 5, h: 5 }]) assert.equal(P.keepClearRect(bad, 1920, 1080), null);
  // not beside: exactly today's numbers
  assert.deepEqual(plain(P.barPlace(540, 960, 80, false, null)), { x: 16, y: P.barBottom(960) - 80, w: 508 });
  assert.deepEqual(plain(P.barPlace(540, 960, 80, true, null)), { x: 16, y: 592, w: 508 }, 'no orb rect: today\'s place');
  // beside: right-aligned to the orb, 12 px above, at most 420 wide; the bottom edge stays as it grows
  const orb = { x: 1796, y: 956, w: 104, h: 104 };
  assert.deepEqual(plain(P.barPlace(1920, 1080, 44, true, orb)), { x: 1480, y: 900, w: 420 });
  assert.deepEqual(plain(P.barPlace(1920, 1080, 244, true, orb)), { x: 1480, y: 700, w: 420 });
  assert.deepEqual(plain(P.barPlace(1920, 1080, 44, true, { x: 20, y: 956, w: 104, h: 104 })), { x: 16, y: 900, w: 420 }, 'kept on the screen');
  assert.deepEqual(plain(P.barPlace(1920, 1080, 44, true, { x: 1796, y: 20, w: 104, h: 104 })), { x: 1480, y: 16, w: 420 });
});

// Hub plan 2026-12-24 §4 Phase 4.5 (contract B, C): the overlay's hold-to-talk mic.
test('hold-to-talk: listen requests, the speech block, the desktop-only gate, the line', () => {
  assert.deepEqual(plain(P.listen('start')), { v: 1, op: 'listen', action: 'start' });
  assert.deepEqual(plain(P.listen('stop')), { v: 1, op: 'listen', action: 'stop' });
  assert.deepEqual(plain(P.listen('cancel')), { v: 1, op: 'listen', action: 'cancel' });
  for (const bad of ['', 'START', 'record', null, undefined, 1]) assert.equal(P.listen(bad), null);
  for (const a of ['start', 'stop', 'cancel']) {
    const r = P.listen(a);
    assert.equal(r.by, undefined, 'the overlay never stamps by: the engine says voice');
    assert.equal(r.text, undefined); assert.equal(r.goal, undefined);
  }

  // the speech block: bounded, plain, unknown values made safe
  assert.equal(P.normalizeSpeech(null), null);
  assert.equal(P.normalizeSpeech('on'), null);
  assert.deepEqual(plain(P.normalizeSpeech({ enabled: true, state: 'listening', heard: null, error: null })),
    { enabled: true, state: 'listening', heard: null, error: null });
  const odd = plain(P.normalizeSpeech({ enabled: 'yes', state: 'singing', heard: '  a\u0007b  ', error: 'NO KEY!' }));
  assert.deepEqual(odd, { enabled: false, state: 'idle', heard: 'a b', error: null });
  assert.equal(P.normalizeSpeech({ enabled: true, heard: 'x'.repeat(900) }).heard.length, 300);
  assert.equal(P.normalizeSpeech({ enabled: true, error: 'stt_failed' }).error, 'stt_failed');
  assert.equal(plain(P.emptyUi()).speech, null);
  assert.equal(P.normalizeUi(uiMsg()).speech, null, 'no speech on ui: null');
  assert.equal(P.normalizeUi(uiMsg({ speech: { enabled: true, state: 'transcribing' } })).speech.state, 'transcribing');

  // status.json
  const st = (o) => JSON.stringify({ schemaVersion: 1, state: 'idle', ...o });
  assert.deepEqual(plain(P.statusFrom(st({ access: { mode: 'browser', profile: 'desktop' }, speech: { enabled: true, state: 'idle' } }))),
    { profile: 'desktop', speech: { enabled: true, state: 'idle', heard: null, error: null } });
  assert.equal(P.statusFrom(st({ access: { profile: 'kiosk' } })).profile, 'kiosk');
  assert.equal(P.statusFrom(st({ access: { profile: 'laptop' } })).profile, '', 'unknown profile: none');
  assert.equal(P.statusFrom(st({})).speech, null, 'an older engine: no speech block');
  for (const bad of ['', '{half', '[]', 'null', 42]) assert.equal(P.statusFrom(bad), null);

  // the gate: desktop, kiosk flag known absent, speech on
  const on = { enabled: true, state: 'idle' };
  assert.equal(P.micAllowed('desktop', false, on), true);
  assert.equal(P.micAllowed('desktop', true, on), false, 'the kiosk flag wins');
  assert.equal(P.micAllowed('desktop', undefined, on), false, 'flag unknown counts as set');
  assert.equal(P.micAllowed('kiosk', false, on), false);
  assert.equal(P.micAllowed('', false, on), false);
  assert.equal(P.micAllowed('desktop', false, { enabled: false }), false);
  assert.equal(P.micAllowed('desktop', false, null), false);

  // panel safety rule 4: workspace 1 hides the bar on a kiosk only
  assert.equal(P.workspaceHides(1, 'kiosk', false), true);
  assert.equal(P.workspaceHides(1, '', false), true, 'no profile known: a kiosk');
  assert.equal(P.workspaceHides(1, 'desktop', true), true, 'the kiosk flag wins');
  assert.equal(P.workspaceHides(1, 'desktop', undefined), true, 'flag unknown counts as set');
  assert.equal(P.workspaceHides(1, 'desktop', false), false);
  assert.equal(P.workspaceHides(4, 'kiosk', true), false);

  // the hold: slop around the 64 px button
  assert.ok(P.MIC_SIZE >= 56, 'a touch-sized target');
  assert.equal(P.micInside(32, 32, 64, 64), true);
  assert.equal(P.micInside(-16, 80, 64, 64), true, 'within the slop');
  assert.equal(P.micInside(-17, 32, 64, 64), false);
  assert.equal(P.micInside(32, 64 + 17, 64, 64), false);
  assert.equal(P.micInside(NaN, 1, 64, 64), false);

  // the place: under the bar's bottom edge, at its left edge, on the screen
  assert.deepEqual(plain(P.micPlace({ x: 16, y: 592, w: 508 }, 80, 540, 960)), { x: 16, y: 684 });
  assert.deepEqual(plain(P.micPlace({ x: 1480, y: 900, w: 420 }, 44, 1920, 1080)), { x: 1480, y: 956 });
  assert.deepEqual(plain(P.micPlace({ x: 16, y: 1000, w: 508 }, 80, 540, 960)), { x: 16, y: 880 }, 'kept on the screen');
  // voice-wire review #7: the live confirmation card never covers the bar (and its Stop)
  const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (const [bar, barH, sw, sh] of [[{ x: 1480, y: 900, w: 420 }, 44, 1920, 1080], [{ x: 16, y: 592, w: 508 }, 80, 540, 960],
    [{ x: 1480, y: 300, w: 420 }, 140, 1920, 1080], [{ x: 16, y: 40, w: 508 }, 200, 540, 960]]) {
    const mic = P.micPlace(bar, barH, sw, sh);
    const card = P.confirmPlace(mic, bar, barH, 420, 120, sw, sh);
    assert.equal(overlaps({ ...card, w: 420, h: 120 }, { x: bar.x, y: bar.y, w: bar.w, h: barH }), false, JSON.stringify(bar));
    assert.ok(card.x >= 16 && card.x + 420 <= sw - 16 + 1 && card.y >= 16 && card.y + 120 <= sh - 16, JSON.stringify(card));
  }

  // the line
  const sp = (o) => P.normalizeSpeech({ enabled: true, ...o });
  assert.equal(P.micLine(null, true, '', false), 'Listening…', 'held: at once, before the engine says');
  assert.equal(P.micLine(sp({ state: 'listening' }), false, '', false), 'Listening…');
  assert.equal(P.micLine(sp({ state: 'transcribing' }), false, '', false), 'Getting your words…');
  assert.equal(P.micLine(sp({ heard: 'open quotes' }), false, '', true), 'Heard: open quotes');
  assert.equal(P.micLine(sp({ heard: 'open quotes' }), false, '', false), '', 'gone once it is old');
  assert.equal(P.micLine(sp({ state: 'speaking', heard: 'open quotes' }), false, '', true), 'Heard: open quotes');
  assert.equal(P.micLine(sp({ state: 'error', error: 'no_mic' }), false, '', true), 'No microphone found');
  assert.equal(P.micLine(sp({}), false, 'NO_KEY', false), 'Connect OpenRouter in Hub to talk to Hands');
  for (const code of ['no_key', 'no_mic', 'stt_failed', 'too_short', 'what', '']) {
    const w = P.speechErrorWords(code);
    assert.ok(w.length > 0 && !/corner|maintenance|kiosk/i.test(w), `desktop words for ${code}`);
  }
});

test('Hands Live: the live request, taps by state, double tap ends or stops, hold only while off, the line and the confirmation card', () => {
  assert.deepEqual(plain(P.live('start')), { v: 1, op: 'live', action: 'start' });
  for (const a of ['pause', 'resume', 'end']) assert.equal(P.live(a).action, a);
  assert.equal(P.live('stop'), null);
  assert.equal(P.live(undefined), null);

  // status.speech.live only where the engine has it; absent = hold-to-talk as before
  assert.equal(P.liveState(P.normalizeSpeech({ enabled: true, state: 'idle' })), '');
  assert.equal(P.normalizeSpeech({ enabled: true }).live, undefined);
  assert.equal(P.normalizeSpeech({ enabled: true, live: 'live' }).live, 'live');
  assert.equal(P.normalizeSpeech({ enabled: true, live: 'dancing' }).live, 'off');
  assert.equal(P.liveState(P.normalizeSpeech({ enabled: true, live: 'paused' })), 'paused');

  assert.equal(P.liveTapAction('off'), 'start');
  assert.equal(P.liveTapAction('fallback'), 'start');
  assert.equal(P.liveTapAction('live'), 'pause');
  assert.equal(P.liveTapAction('rotating'), 'pause');
  assert.equal(P.liveTapAction('paused'), 'resume');
  assert.equal(P.liveTapAction('connecting'), '');
  assert.equal(P.liveTapAction(''), '');

  const running = { phase: 'working', run: 'r-0123abcd' };
  for (const st of ['live', 'paused', 'rotating', 'connecting']) assert.deepEqual(plain(P.liveDoubleTap(st, running)), { v: 1, op: 'live', action: 'end' }, st);
  assert.equal(P.liveDoubleTap('off', running).op, 'stop', 'session off, a task running: stop the task');
  assert.equal(P.liveDoubleTap('off', running).run, 'r-0123abcd');
  assert.equal(P.liveDoubleTap('off', { phase: 'idle', run: null }), null);

  assert.equal(P.holdTalks(''), true);
  assert.equal(P.holdTalks('off'), true);
  assert.equal(P.holdTalks('fallback'), true);
  // voice-wire review #3: a hold while the session talks is push-to-talk into it (turn "push" needs it)
  for (const st of ['live', 'rotating']) assert.equal(P.holdTalks(st), true, st);
  for (const st of ['paused', 'connecting']) assert.equal(P.holdTalks(st), false, st);

  const sp = (o) => P.normalizeSpeech({ enabled: true, state: 'idle', ...o });
  assert.match(P.micLineLive(sp({ live: 'live' }), false, '', false), /Tap to pause/);
  assert.match(P.micLineLive(sp({ live: 'paused' }), false, '', false), /Paused/);
  assert.match(P.micLineLive(sp({ live: 'connecting' }), false, '', false), /Connecting/);
  assert.match(P.micLineLive(sp({ live: 'fallback', error: 'live_unavailable' }), false, '', true), /not available/);
  assert.equal(P.micLineLive(sp({ live: 'off' }), true, '', false), 'Listening…', 'off: hold-to-talk words');
  assert.equal(P.micLineLive(sp({}), false, '', false), P.micLine(sp({}), false, '', false));
  assert.match(P.micLineLive(sp({ live: 'off' }), false, 'NOT_ALLOWED', false), /off on this computer/);

  // the confirmation card: plain text, gone at expires_at
  const pc = sp({ live: 'live', pending_confirm: { summary: 'Start a new task: "<b>pay</b> $5"', expires_at: 10_000 } });
  assert.deepEqual(plain(P.confirmCard(pc, 4_000)), { summary: 'Start a new task: "<b>pay</b> $5"', secondsLeft: 6 });
  assert.equal(P.confirmCard(pc, 10_000), null);
  assert.equal(P.confirmCard(sp({ live: 'live' }), 1), null);
  assert.equal(P.normalizeSpeech({ pending_confirm: { summary: 'x' } }).pending_confirm, undefined, 'no expiry: no card');
  assert.equal(P.normalizeSpeech({ pending_confirm: { summary: 'y'.repeat(500), expires_at: 1 } }).pending_confirm.summary.length, 240);
});

test('Hands Live QML: the mic takes taps only in live mode, the card is plain text with no buttons and stays out of the mask', () => {
  const mic = readFileSync(join(PLUGIN, 'MicButton.qml'), 'utf8');
  assert.match(mic, /signal tapped\(\)/);
  assert.match(mic, /signal doubleTapped\(\)/);
  assert.match(mic, /if \(!mic\.liveMode\) \{ talking = true; mic\.started\(\) \}/, 'without live mode a press starts at once, as before');
  const svc = readFileSync(join(PLUGIN, 'Service.qml'), 'utf8');
  const card = svc.slice(svc.indexOf('id: confirmPlate'), svc.indexOf('id: confirmPlate') + 2000);
  assert.ok(card.length > 100);
  assert.doesNotMatch(card, /MouseArea|TapHandler|HandsButton|onClicked/);
  const texts = (card.match(/\bText \{/g) ?? []).length;
  assert.ok(texts >= 2);
  assert.equal((card.match(/textFormat: Text\.PlainText/g) ?? []).length, texts, 'every Text in the card is PlainText');
  const mask = svc.slice(svc.indexOf('mask: Region'), svc.indexOf('// Bottom to top'));
  assert.doesNotMatch(mask, /confirmPlate/);
  assert.match(svc, /onTapped: root\.micTap\(\)/);
  assert.match(svc, /onDoubleTapped: root\.micDoubleTap\(\)/);
});

// maslow-os hands/ui: one overlay source, two plugin ids. Packaged it is `maslow.hands`
// (/usr/share/maslow/plugins/maslow.hands); on a kiosk it stays `kiosk.hands-overlay`.
test('plugin id: from the directory the shell loaded it from, kiosk id for anything else', () => {
  assert.deepEqual(plain(P.PLUGIN_IDS), ['maslow.hands', 'kiosk.hands-overlay']);
  assert.equal(P.pluginIdFor('file:///usr/share/maslow/plugins/maslow.hands/'), 'maslow.hands');
  assert.equal(P.pluginIdFor('file:///usr/share/maslow/plugins/maslow.hands'), 'maslow.hands');
  assert.equal(P.pluginIdFor('file:///home/k/.config/omarchy/plugins/kiosk.hands-overlay/'), 'kiosk.hands-overlay');
  for (const other of ['file:///src/maslow-os/hands/ui/', '', null, undefined, 'file:///x/maslow.voice/', 'file:///x/maslow.hands.evil/']) {
    assert.equal(P.pluginIdFor(other), 'kiosk.hands-overlay', String(other));
  }
  assert.equal(P.orbBridgeTarget('maslow.hands'), 'maslow.hands/orb-bridge');
  assert.equal(P.orbBridgeTarget('kiosk.hands-overlay'), 'kiosk.hands-overlay/orb-bridge');
  assert.equal(P.orbBridgeTarget('something.else'), 'kiosk.hands-overlay/orb-bridge');
});

test('manifest: the packaged id, a service entry point the shell accepts', () => {
  const m = JSON.parse(readFileSync(join(PLUGIN, 'manifest.json'), 'utf8'));
  assert.equal(m.schemaVersion, 1);
  assert.equal(m.id, 'maslow.hands');
  assert.ok(P.PLUGIN_IDS.includes(m.id));
  assert.deepEqual(m.kinds, ['service']);
  assert.equal(m.entryPoints.service, 'Service.qml');
  const svc = readFileSync(join(PLUGIN, 'Service.qml'), 'utf8');
  assert.ok(!/"kiosk\.hands-overlay(\/orb-bridge)?"/.test(svc), 'Service.qml names no id literally');
  assert.match(svc, /pluginId: P\.pluginIdFor\(Qt\.resolvedUrl\("\."\)\)/);
});

test('overlay loads on a shell without qs.Commons IpcRegistry/ShellIpc (maslow-os main before quattro)', () => {
  // The full check is `NO_SHELL_IPC=1 sh test/overlay-qml/run.sh`; this keeps the source shape.
  const code = (name) => readFileSync(join(PLUGIN, name), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  for (const name of readdirSync(PLUGIN).filter((f) => f.endsWith('.qml'))) {
    const src = code(name);
    assert.ok(!/^\s*ShellIpc\s*\{/m.test(src), `${name}: no ShellIpc type (IpcHandler instead)`);
    assert.ok(!/^import qs\.Commons\s*$/m.test(src), `${name}: qs.Commons only as a namespace`);
    assert.ok(!/Commons\.IpcRegistry\.\w+\(/.test(src), `${name}: the registry only through shellIpc()`);
  }
  assert.match(code('Service.qml'), /typeof r\.register === "function"/);
});

test('2026-12-28: the Voice orb\'s areas go to the engine cleaned, fresh, and as the engine takes them', () => {
  assert.equal(P.MAX_VOICE_RECTS, MAX_VOICE_RECTS);
  assert.equal(P.VOICE_AREAS_MAX_AGE_MS, VOICE_AREAS_MAX_AGE_MS);
  // repeated well inside the engine's age; an orb report older than STALE is not passed on
  assert.ok(P.VOICE_AREAS_REPEAT_MS * 2 <= VOICE_AREAS_MAX_AGE_MS);
  assert.ok(P.VOICE_AREAS_STALE_MS + P.VOICE_AREAS_REPEAT_MS <= VOICE_AREAS_MAX_AGE_MS);
  const a = { monitor: 'eDP-1', w: 1440, h: 900, rects: [{ x: 1316.2, y: 776, w: 124, h: 124.6 }], extra: 'dropped' };
  const c = plain(P.cleanVoiceAreas(a));
  assert.deepEqual(c, { monitor: 'eDP-1', w: 1440, h: 900, rects: [{ x: 1316, y: 776, w: 124, h: 125 }] });
  for (const n of [P.voiceNotice(c), P.voiceNotice(null)]) {
    const v = validateRequest(JSON.parse(P.encode(n)));
    assert.ok(v.ok, JSON.stringify(v.error));
    assert.equal(v.req.reserved, undefined, 'the reserved rects are left alone');
  }
  assert.deepEqual(plain(validateRequest(JSON.parse(P.encode(P.voiceNotice(c)))).req.voice), c);
  assert.equal(validateRequest(JSON.parse(P.encode(P.voiceNotice(null)))).req.voice, null);
  // anything the engine would refuse is null here (unknown: the engine keeps the whole layer)
  for (const bad of [null, undefined, 'x', [], { ...a, monitor: '' }, { ...a, monitor: 'a b' }, { ...a, w: 0 }, { ...a, h: NaN },
    { ...a, rects: 'all' }, { ...a, rects: [{ x: 0, y: 0, w: -1, h: 1 }] }, { ...a, rects: [{ x: 'a', y: 0, w: 1, h: 1 }] },
    { ...a, rects: Array.from({ length: MAX_VOICE_RECTS + 1 }, () => ({ x: 0, y: 0, w: 1, h: 1 })) }]) {
    assert.equal(P.cleanVoiceAreas(bad), null, JSON.stringify(bad));
  }
  assert.equal(plain(P.cleanVoiceAreas({ ...a, rects: [] })).rects.length, 0, 'nothing of the orb up');
});
