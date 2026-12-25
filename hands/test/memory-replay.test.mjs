// Saved steps (WAVE2 §2.2): replay is a brain. Through the real agent loop and the real
// risk.assess, a replayed run is assessed exactly like the scripted run it was recorded
// from (the same Allow cards); unresolvable steps heal through the real brain with the
// fixed note; after 3 heals, 2 failed replays or a Cancel the run is the brain's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runLoop } from '../lib/agent/loop.mjs';
import { assess } from '../lib/risk/policy.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import { toolsFor } from '../lib/agent/tools.mjs';
import { createRecorder } from '../lib/memory/record.mjs';
import { createMemoryStore } from '../lib/memory/store.mjs';
import { createReplayBrain, healNote, replaySay, doesStep, MAX_FAILED_REPLAYS, MAX_ORIENT_PER_HEAL } from '../lib/memory/replay.mjs';
import { elementOf } from '../lib/memory/locate.mjs';
import { domSnap, FORM, formWithOptions, ERP } from './fixtures/memory-snapshots.mjs';

const APP = `web:${ERP}`;
const call = (name, args) => ({ name, args });

function settings() {
  return {
    schemaVersion: 1, enabled: true, mode: 'do',
    allowedSites: [{ origin: ERP, label: 'mock' }],
    provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
    confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
    revision: 1, updatedAt: '2026-12-21T00:00:00Z', updatedBy: 'test',
  };
}

/**
 * The mock quotation form as a little state machine: type a customer, pick it from the
 * dropdown, Confirm. `confirmName` renames the Confirm button (a changed app).
 */
function quotationApp({ confirmName = 'Confirm' } = {}) {
  const st = { typed: null, picked: null, confirmed: false };
  const form = FORM.map((e) => (e[0] === 3 ? [3, 'button', confirmName, e[3]] : e));
  const page = () => {
    if (st.confirmed) return domSnap(form, { url: `${ERP}/odoo/sales/42` });
    if (st.typed && !st.picked) return domSnap(formWithOptions([st.typed, 'Other Co']).map((e) => (e[0] === 3 ? form[2] : e)));
    return domSnap(form);
  };
  const act = (action, snapshot) => {
    const el = elementOf(snapshot, action.i);
    if (action.kind === 'type' && action.i === 1) st.typed = action.text;
    else if (action.kind === 'click' && el?.role === 'option') st.picked = el.name;
    else if (action.kind === 'click' && action.i === 3 && st.picked) st.confirmed = true;
    else return { ok: false, error: 'nothing happened' };
    return { ok: true };
  };
  return { st, page, act };
}

/** Run the real loop with the real assess; returns the result, every assessment, and more. */
async function run({ goal, provider, app, recorder, onSnapshot }) {
  const ctx = { mode: 'do', settings: settings(), appRules: { startUrl: `${ERP}/odoo`, denyPaths: [] }, tainted: false, pinnedOrigin: ERP, erp: true };
  const out = { assessments: [], confirms: 0, acts: [] };
  let last = null;
  const deps = {
    provider,
    observe: async () => {
      last = app.page();
      onSnapshot?.(last);
      return last;
    },
    assess: (action, snapshot) => {
      const a = assess(action, snapshot, ctx);
      out.assessments.push(a);
      return a;
    },
    act: async (action, { snapshot, assessment }) => {
      const r = app.act(action, snapshot);
      out.acts.push({ kind: action.kind, i: action.i, text: action.text });
      recorder?.step({ action, snapshot, assessment, ok: r.ok });
      return r;
    },
    confirm: async () => {
      out.confirms += 1;
      return true;
    },
    emit: () => {},
    erpTools: true,
  };
  out.result = await runLoop({ goal, mode: 'do', deps });
  out.last = () => last;
  return out;
}

const scripted = (customer) => [
  call('type', { i: 1, text: customer, say: `Typing ${customer}` }),
  call('click', { i: 10, say: `Picking ${customer}` }),
  call('click', { i: 3, say: 'Confirming' }),
  call('done', { say: `Quotation for ${customer} confirmed` }),
];

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hands-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return createMemoryStore({ env: { MASLOW_HANDS_STATE_DIR: dir } });
}

/** Record the scripted Acme run, save it, and return the store. */
async function recordAcme(t) {
  const goal = 'Create a quotation for Acme Corp';
  const recorder = createRecorder({ appId: APP, request: goal });
  const first = await run({ goal, provider: createScriptedProvider({ calls: scripted('Acme Corp') }), app: quotationApp(), recorder });
  assert.equal(first.result.ok, true);
  const p = recorder.finish({ ok: first.result.ok, code: first.result.code, mode: 'do' });
  assert.ok(p);
  const store = tempStore(t);
  store.addPending(p);
  store.save(p.id);
  return { store, first, p };
}

/** A replay of the store's procedure for `goal` against a fresh app. */
async function replay(store, goal, { app = quotationApp(), fallbackCalls = [] } = {}) {
  const hit = store.find(APP, goal);
  assert.ok(hit, `a saved procedure for ${goal}`);
  const events = [];
  const fallback = createScriptedProvider({ calls: fallbackCalls });
  let snap = null;
  const brain = createReplayBrain({ procedure: hit.procedure, params: hit.params, fallback, lastSnapshot: () => snap, onEvent: (e) => events.push(e) });
  const out = await run({ goal, provider: brain, app, onSnapshot: (s) => { snap = s; } });
  return { ...out, events, fallback, brain, app, hit };
}

test('a replayed run is assessed exactly like the scripted run it was recorded from', async (t) => {
  const { store, first } = await recordAcme(t);
  const again = await replay(store, 'Create a quotation for Acme Corp');
  assert.equal(again.result.ok, true);
  assert.equal(again.result.say, 'Done.');
  assert.deepEqual(again.assessments, first.assessments, 'every assessment, card and permit the same');
  assert.equal(again.confirms, first.confirms);
  assert.equal(first.confirms, 1, 'Confirm still asks');
  assert.deepEqual(again.acts, first.acts);
  assert.equal(again.fallback.stats().calls, 0, 'no brain calls');
  assert.deepEqual(again.brain.stats(), { replayed: 4, healed: 0, brainCalls: 0, handedOver: false });
  assert.deepEqual(again.events, [1, 2, 3, 4].map((n) => ({ type: 'replay', n, of: 4 })));
});

test('another customer: the slot fills the typed text and the option to pick; same assessments as its scripted run', async (t) => {
  const { store } = await recordAcme(t);
  const goal = 'create a quotation for Beta Ltd';
  const byBrain = await run({ goal, provider: createScriptedProvider({ calls: scripted('Beta Ltd') }), app: quotationApp() });
  const replayed = await replay(store, goal);
  assert.equal(replayed.result.ok, true);
  assert.deepEqual(replayed.hit.params, { s1: 'Beta Ltd' });
  assert.equal(replayed.app.st.typed, 'Beta Ltd');
  assert.equal(replayed.app.st.picked, 'Beta Ltd');
  assert.deepEqual(replayed.assessments, byBrain.assessments);
  assert.equal(replayed.confirms, 1);
});

test('heal: a renamed button goes to the brain with the fixed note, then replay resumes', async (t) => {
  const { store } = await recordAcme(t);
  let note = null;
  const r = await replay(store, 'create a quotation for Beta Ltd', {
    app: quotationApp({ confirmName: 'Approve' }),
    fallbackCalls: [(input) => {
      note = input.history.at(-1);
      return call('click', { i: 3, say: 'Approving' });
    }],
  });
  assert.equal(r.result.ok, true);
  assert.equal(r.app.st.confirmed, true);
  assert.equal(r.confirms, 1, 'the healed step asks like any other');
  assert.equal(r.fallback.stats().calls, 1);
  assert.equal(note.role, 'user');
  assert.match(note.text, /^Saved step 3 of 4 \(data\): <saved_steps note="[^"]+">\n3\. Confirming\nStill to come:\n4\. done\n<\/saved_steps>/);
  assert.deepEqual(r.events.map((e) => `${e.type}${e.n}`), ['replay1', 'replay2', 'heal3', 'replay4']);
  assert.deepEqual(r.brain.stats(), { replayed: 3, healed: 1, brainCalls: 1, handedOver: false });
});

// ---- the replay brain on its own, with a simulated loop

/** A procedure of `n` brain steps (drags) and done. */
const brainSteps = (n) => ({
  steps: [...Array.from({ length: n }, (_, j) => ({ n: j + 1, kind: 'drag', write: false, locator: { via: 'brain' }, args: {}, expect: {}, intent: `Drag ${j + 1}` })),
    { n: n + 1, kind: 'done', write: false, locator: { via: 'nav' }, args: {}, expect: {}, intent: '' }],
});

/** Drive a provider like the loop: each turn's call gets a tool result (`results[k]`, default ok). */
async function drive(provider, turns, { results = [], tools = toolsFor('do', { images: true }) } = {}) {
  const history = [{ role: 'user', text: 'goal' }];
  const calls = [];
  for (let k = 0; k < turns; k++) {
    const turn = await provider.next({ system: 's', history, tools });
    calls.push(turn.call);
    if (!turn.call || turn.call.name === 'done') break;
    history.push({ role: 'assistant', call: turn.call });
    history.push({ role: 'tool', name: turn.call.name, result: results[k] ?? { ok: true } });
  }
  return calls;
}

function spyBrain(name = 'look') {
  const seen = [];
  return {
    seen,
    name: 'spy', model: 'spy',
    async check() { return 'ready'; },
    async next(input) {
      seen.push(input.history.at(-1)?.text ?? '');
      const n = typeof name === 'function' ? name(seen.length) : name;
      return { call: call(n, { say: 'Working' }), usage: { inputTokens: 1, outputTokens: 1 }, finish: 'tool' };
    },
    async close() { throw new Error('the router owns the fallback'); },
  };
}

test('after 3 heals the rest of the run is the brain\'s, without the note', async () => {
  const spy = spyBrain('drag');
  const events = [];
  const brain = createReplayBrain({ procedure: brainSteps(5), fallback: spy, lastSnapshot: () => domSnap(FORM), onEvent: (e) => events.push(e) });
  await drive(brain, 6);
  assert.deepEqual(spy.seen.slice(0, 3).map((s) => s.split(' (data)')[0]), ['Saved step 1 of 6', 'Saved step 2 of 6', 'Saved step 3 of 6']);
  assert.equal(spy.seen.length, 6);
  for (const s of spy.seen.slice(3)) assert.doesNotMatch(s, /Saved step/);
  assert.deepEqual(events.map((e) => `${e.type}${e.n}`), ['heal1', 'heal2', 'heal3', 'handover4']);
  assert.equal(brain.stats().handedOver, true);
  await brain.close(); // never closes the fallback
});

test('a failed replayed step heals; two failed replays or a Cancel hand the run over', async () => {
  const proc = {
    steps: [
      { n: 1, kind: 'key', write: false, locator: { via: 'nav' }, args: { key: 'Enter' }, expect: {}, intent: 'Enter' },
      { n: 2, kind: 'key', write: false, locator: { via: 'nav' }, args: { key: 'Tab' }, expect: {}, intent: 'Tab' },
      { n: 3, kind: 'done', write: false, locator: { via: 'nav' }, args: {}, expect: {}, intent: '' },
    ],
  };
  // Step 1 fails → healed by the brain (ok) → step 2 replayed and fails → handover (2 failures).
  let spy = spyBrain('key');
  let events = [];
  let b = createReplayBrain({ procedure: proc, fallback: spy, lastSnapshot: () => null, onEvent: (e) => events.push(e) });
  const calls = await drive(b, 5, { results: [{ ok: false, error: 'x' }, { ok: true }, { ok: false, error: 'y' }] });
  assert.deepEqual(calls.slice(0, 3).map((c) => c.name), ['key', 'key', 'key']);
  assert.equal(MAX_FAILED_REPLAYS, 2);
  assert.deepEqual(events.map((e) => `${e.type}${e.n}`), ['replay1', 'heal1', 'replay2', 'handover2']);

  // A Cancel on a replayed step: the brain takes over at once.
  spy = spyBrain();
  events = [];
  b = createReplayBrain({ procedure: proc, fallback: spy, lastSnapshot: () => null, onEvent: (e) => events.push(e) });
  await drive(b, 2, { results: [{ ok: false, cancelled: true, error: 'cancelled' }] });
  assert.deepEqual(events.map((e) => `${e.type}${e.n}`), ['replay1', 'handover1']);
  assert.equal(spy.seen.length, 1);
  assert.doesNotMatch(spy.seen[0], /Saved step/);
});

test('ask slots, tools not offered now and a wrong page heal; replayed calls carry fixed text only', async () => {
  const step = (n, kind, args, locator = { via: 'nav' }, expect = {}) => ({ n, kind, write: false, locator, args, expect, intent: `step ${n}` });
  const proc = {
    steps: [
      step(1, 'type_text', { text: '{ask1}', effect: 'edit' }),
      step(2, 'tool', { tool: 'generate_design', toolArgs: { query: '{s1}', n: { $slot: 's2', type: 'number' } } }, { via: 'mcp', tool: 'generate_design' }),
      step(3, 'key', { key: 'Enter' }, { via: 'nav' }, { pathPattern: '/odoo/crm/*' }),
      step(4, 'done', {}),
    ],
  };
  const spy = spyBrain((k) => (k === 1 ? 'type_text' : 'key'));
  const events = [];
  const b = createReplayBrain({ procedure: proc, params: { s1: 'Summer', s2: '3' }, fallback: spy, maxHeals: 9, lastSnapshot: () => domSnap(FORM), onEvent: (e) => events.push(e) });
  const extra = [{ name: 'generate_design', description: 'x', parameters: { type: 'object', properties: {} } }];
  const calls = await drive(b, 6, { tools: toolsFor('do', { images: true, extra }) });
  assert.deepEqual(calls.map((c) => c.name), ['type_text', 'generate_design', 'key', 'done']);
  assert.deepEqual(calls[1].args, { query: 'Summer', n: 3, say: replaySay(2, 4) });
  assert.equal(calls[3].args.say, 'Done.');
  assert.deepEqual(events.map((e) => `${e.type}${e.n}`), ['heal1', 'replay2', 'heal3', 'replay4']);

  // The same tool step when the preset offers no outside tools: it heals.
  const b2 = createReplayBrain({ procedure: { steps: proc.steps.slice(1) }, params: { s1: 'Summer', s2: '3' }, fallback: spyBrain(), lastSnapshot: () => null });
  const c2 = await drive(b2, 1, { tools: toolsFor('do', {}) });
  assert.equal(c2[0].name, 'look');
  assert.match(healNote({ steps: proc.steps }, 1), /^Saved step 2 of 4 \(data\)/);
});

test('review wave 2 #6: a look while healing never counts as doing the saved step', async () => {
  const step = (n, kind, args, intent) => ({ n, kind, write: false, locator: { via: 'brain' }, args, expect: {}, intent });
  const proc = { steps: [step(1, 'click', {}, 'Click New'), step(2, 'type', { text: '{s1}' }, 'Type the customer'), step(3, 'done', {}, '')] };
  // The brain looks first, then clicks: step 2 comes only after the click.
  let spy = spyBrain((k) => (k === 1 ? 'look' : 'click'));
  let events = [];
  let b = createReplayBrain({ procedure: proc, params: { s1: 'Acme' }, fallback: spy, lastSnapshot: () => domSnap(FORM), onEvent: (e) => events.push(e) });
  let calls = await drive(b, 3);
  assert.deepEqual(calls.map((c) => c.name), ['look', 'click', 'click']);
  assert.match(spy.seen[1], /^Saved step 1 of 3/, 'still step 1 after the look');
  assert.match(spy.seen[2], /^Saved step 2 of 3/, 'step 2 only after the click');
  assert.deepEqual(b.stats(), { replayed: 0, healed: 2, brainCalls: 3, handedOver: false });

  // Only looking: after MAX_ORIENT_PER_HEAL looks the run is the brain's, without the note.
  spy = spyBrain('look');
  events = [];
  b = createReplayBrain({ procedure: proc, params: { s1: 'Acme' }, fallback: spy, lastSnapshot: () => domSnap(FORM), onEvent: (e) => events.push(e) });
  calls = await drive(b, MAX_ORIENT_PER_HEAL + 3);
  for (const s of spy.seen.slice(0, MAX_ORIENT_PER_HEAL + 1)) assert.match(s, /^Saved step 1 of 3/);
  for (const s of spy.seen.slice(MAX_ORIENT_PER_HEAL + 1)) assert.doesNotMatch(s, /Saved step/);
  assert.equal(b.stats().handedOver, true);
  assert.deepEqual(events.at(-1), { type: 'handover', n: 1, of: 3 });

  // A different action (a type while step 1 is a click): the saved steps lose their place.
  spy = spyBrain('type');
  b = createReplayBrain({ procedure: proc, params: { s1: 'Acme' }, fallback: spy, lastSnapshot: () => domSnap(FORM) });
  await drive(b, 2);
  assert.equal(b.stats().handedOver, true);
  assert.doesNotMatch(spy.seen[1], /Saved step/);

  assert.equal(doesStep({ kind: 'tool', args: { tool: 'canva_x' } }, 'canva_x'), true);
  assert.equal(doesStep({ kind: 'tool', args: { tool: 'canva_x' } }, 'look'), false);
  assert.equal(doesStep({ kind: 'click_at' }, 'click'), true);
  assert.equal(doesStep({ kind: 'look' }, 'look'), true);
});
