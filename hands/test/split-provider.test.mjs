// Wave 3 P1: optional split per run (design/WAVE3.md §3.5).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSplitProvider, plannerTurn, splitAllowed, ERP_TIERS } from '../lib/providers/split.mjs';
import { providerAllowed } from '../lib/risk/floor.mjs';

/** A fake brain that answers from a list of calls and counts its turns. */
function brain(name, calls, { images = true, usage = { inputTokens: 10, outputTokens: 1 } } = {}) {
  const b = {
    name, model: `${name}-model`, turns: 0, closed: false, caps: { images },
    check: async () => 'ready',
    next: async () => {
      const c = calls[b.turns] ?? { name: 'click', args: { i: b.turns } };
      b.turns += 1;
      if (c === 'invalid') return { call: null, usage, finish: 'error' };
      return { call: c, usage, finish: 'tool' };
    },
    visionCaps: async () => ({ images }),
    vision: async () => `${name} looked`,
    close: async () => { b.closed = true; },
  };
  return b;
}
const click = (i) => ({ name: 'click', args: { i } });

test('plannerTurn: the policy table', () => {
  // `ok`: a paid or local step brain (stepErpOk true); routing rows use it so only the turn rules apply.
  const ok = { stepErpOk: true };
  const rows = [
    [{ turn: 0, ...ok }, true, 'first turn'],
    [{ turn: 1, ...ok }, false, 'routine'],
    [{ turn: 5, ...ok }, false, 'routine'],
    [{ turn: 6, ...ok }, true, 'every 6th'],
    [{ turn: 12, ...ok }, true, 'every 6th'],
    [{ turn: 3, steered: true, ...ok }, true, 'after a steer'],
    [{ turn: 3, lastActFailed: true, ...ok }, true, 'after a failed or refused act'],
    [{ turn: 3, answered: true, ...ok }, true, 'after the person answered'],
    [{ turn: 3, originChanged: true, ...ok }, true, 'page origin changed'],
    [{ turn: 3, stepFailed: true, ...ok }, true, 'step brain failed'],
    [{ turn: 3, erp: true, stepErpOk: false }, true, 'ERP page, free step brain'],
    [{ turn: 3, erp: true, stepErpOk: true }, false, 'ERP page, paid or local step brain'],
    [{ ...ok }, true, 'no turn number counts as the first'],
    // judge P1-J3: fail closed. A free step brain takes a turn only when the loop says "not the ERP".
    [{ turn: 3, stepErpOk: false }, true, 'free step brain, ERP unknown'],
    [{ turn: 3 }, true, 'step brain tier unknown, ERP unknown'],
    [{ turn: 3, erp: undefined, stepErpOk: false }, true, 'free step brain, erp undefined'],
    [{ turn: 3, erp: 0, stepErpOk: false }, true, 'free step brain, erp falsy but not false'],
    [{ turn: 3, erp: false, stepErpOk: false }, false, 'free step brain, loop says not the ERP'],
    [{ turn: 3, erp: false, stepErpOk: 'yes' }, false, 'not the ERP: the tier does not matter'],
    [{ turn: 3, erp: true, stepErpOk: 'yes' }, true, 'only stepErpOk true counts'],
  ];
  for (const [info, want, why] of rows) assert.equal(plannerTurn(info), want, why);
  assert.equal(plannerTurn({ turn: 3, ...ok }, 3), true);
  assert.equal(plannerTurn({ turn: 4, ...ok }, 3), false);
});

test('first turn to the planner, routine turns to the step brain, every 6th back to the planner', async () => {
  const planner = brain('planner', []);
  const step = brain('step', [click(1), click(2), click(3), click(4), click(5), click(6), click(7)]);
  const p = createSplitProvider({ planner, step, stepErpOk: true });
  const who = [];
  for (let i = 0; i < 8; i += 1) {
    await p.next({ turnInfo: {} });
    who.push(p.turnOf());
  }
  assert.deepEqual(who, ['planner', 'step', 'step', 'step', 'step', 'step', 'planner', 'step']);
  assert.deepEqual(p.usageBy(), { planner: { inputTokens: 20, outputTokens: 2 }, step: { inputTokens: 60, outputTokens: 6 } });
  assert.deepEqual(p.split, { planner: { name: 'planner', model: 'planner-model' }, step: { name: 'step', model: 'step-model' } });
});

test('turnInfo from the loop sends the turn to the planner (steer, failed act, answer, new origin)', async () => {
  for (const flag of ['steered', 'lastActFailed', 'answered', 'originChanged']) {
    const planner = brain('planner', []);
    const step = brain('step', [click(1)]);
    const p = createSplitProvider({ planner, step });
    await p.next({});
    await p.next({ turnInfo: { [flag]: true } });
    assert.equal(p.turnOf(), 'planner', flag);
    assert.equal(step.turns, 0, flag);
  }
});

test('the step brain says fail, returns an invalid call, or repeats itself: the planner re-takes that turn once', async () => {
  for (const bad of [{ name: 'fail', args: { say: 'cannot' } }, 'invalid', 'repeat']) {
    const planner = brain('planner', [click(0), click(9)]);
    const step = brain('step', [bad === 'repeat' ? click(0) : bad]);
    const p = createSplitProvider({ planner, step, stepErpOk: true });
    await p.next({});
    const t = await p.next({});
    assert.equal(p.turnOf(), 'planner', String(bad));
    assert.deepEqual(t.call, click(9), String(bad));
    // both turns are paid for
    assert.deepEqual(t.usage, { inputTokens: 20, outputTokens: 2 });
    assert.equal(planner.turns, 2);
    assert.equal(step.turns, 1);
  }
});

test('on the ERP a free step brain never takes a turn; a paid or local one may', async () => {
  const planner = brain('planner', []);
  const step = brain('step', [click(1)]);
  const p = createSplitProvider({ planner, step, stepErpOk: false });
  await p.next({});
  await p.next({ turnInfo: { erp: true } });
  assert.equal(p.turnOf(), 'planner');
  assert.equal(step.turns, 0);
  const p2 = createSplitProvider({ planner: brain('planner', []), step: brain('step', [click(1)]), stepErpOk: true });
  await p2.next({});
  await p2.next({ turnInfo: { erp: true } });
  assert.equal(p2.turnOf(), 'step');
});

test('judge P1-J3: with no turnInfo (or erp undefined) a free step brain never takes a turn', async () => {
  for (const input of [{}, { turnInfo: {} }, { turnInfo: { erp: undefined } }, { turnInfo: null }]) {
    const planner = brain('planner', []);
    const step = brain('step', []);
    const p = createSplitProvider({ planner, step, stepErpOk: false });
    for (let i = 0; i < 6; i += 1) await p.next(input);
    assert.equal(step.turns, 0, JSON.stringify(input));
    assert.equal(planner.turns, 6, JSON.stringify(input));
  }
  // the default for stepErpOk is false: same result
  const step = brain('step', []);
  const p = createSplitProvider({ planner: brain('planner', []), step });
  for (let i = 0; i < 6; i += 1) await p.next({});
  assert.equal(step.turns, 0);
  // the loop says "not the ERP": routine turns go to the free step brain
  const step2 = brain('step', [click(1), click(2), click(3), click(4), click(5)]);
  const p2 = createSplitProvider({ planner: brain('planner', []), step: step2, stepErpOk: false });
  for (let i = 0; i < 6; i += 1) await p2.next({ turnInfo: { erp: false } });
  assert.equal(step2.turns, 5);
});

test('images only when both brains take them; the crop check goes to the planner; close closes both', async () => {
  const a = createSplitProvider({ planner: brain('planner', [], { images: true }), step: brain('step', [], { images: false }) });
  assert.equal(a.caps.images, false);
  assert.deepEqual(await a.visionCaps(), { images: false });
  const planner = brain('planner', []);
  const step = brain('step', []);
  const b = createSplitProvider({ planner, step });
  assert.equal(b.caps.images, true);
  assert.equal(await b.vision('img', 'prompt'), 'planner looked');
  assert.equal(b.name, 'planner');
  assert.equal(b.model, 'planner-model');
  await b.close();
  assert.equal(planner.closed && step.closed, true);
  // caps not yet asked of a brain: unknown, not true
  const c = createSplitProvider({ planner: { ...brain('p', []), caps: { images: undefined } }, step: brain('s', []) });
  assert.equal(c.caps.images, undefined);
});

test('splitAllowed: both brains for the audience; on the ERP both paid or local', () => {
  const allowed = (n, a) => providerAllowed(n, a);
  const paid = { name: 'openrouter', model: 'anthropic/claude-haiku-5.5', dataTier: 'paid' };
  const step = { name: 'openai-api', model: 'gpt-x', dataTier: 'paid' };
  assert.deepEqual(ERP_TIERS, ['paid', 'local']);
  assert.deepEqual(splitAllowed({ planner: paid, step, audience: 'public', providerAllowed: allowed }), { ok: true });
  assert.deepEqual(splitAllowed({ planner: paid, step: { ...step, dataTier: 'free' }, audience: 'public', erpTarget: true, providerAllowed: allowed }), { ok: false, reason: 'erp_tier' });
  // judge P1-J3: a missing (or non-false) erpTarget counts as the ERP
  assert.deepEqual(splitAllowed({ planner: paid, step: { ...step, dataTier: 'free' }, audience: 'public', providerAllowed: allowed }), { ok: false, reason: 'erp_tier' });
  assert.deepEqual(splitAllowed({ planner: paid, step: { ...step, dataTier: 'free' }, audience: 'public', erpTarget: undefined, providerAllowed: allowed }), { ok: false, reason: 'erp_tier' });
  assert.deepEqual(splitAllowed({ planner: paid, step: { ...step, dataTier: 'free' }, audience: 'public', erpTarget: 0, providerAllowed: allowed }), { ok: false, reason: 'erp_tier' });
  assert.deepEqual(splitAllowed({ planner: paid, step: { ...step, dataTier: 'free' }, audience: 'public', erpTarget: false, providerAllowed: allowed }), { ok: true });
  assert.deepEqual(splitAllowed({ planner: { ...paid, dataTier: 'unknown' }, step, audience: 'public', erpTarget: true, providerAllowed: allowed }), { ok: false, reason: 'erp_tier' });
  assert.deepEqual(splitAllowed({ planner: paid, step: { name: 'codex', model: '', dataTier: 'paid' }, audience: 'public', providerAllowed: allowed }), { ok: false, reason: 'no_step_brain' });
  assert.deepEqual(splitAllowed({ planner: paid, step: { name: 'codex', model: 'x', dataTier: 'paid' }, audience: 'public', providerAllowed: allowed }), { ok: false, reason: 'step_not_allowed' });
  assert.deepEqual(splitAllowed({ planner: { name: 'claude-code', model: 'haiku' }, step, audience: 'public', providerAllowed: allowed }), { ok: false, reason: 'planner_not_allowed' });
  assert.deepEqual(splitAllowed({ planner: paid, step: null, audience: 'public', providerAllowed: allowed }), { ok: false, reason: 'no_step_brain' });
  // a local step brain passes the ERP tier check (Phase 0 makes `local` a brain providerAllowed knows)
  assert.deepEqual(splitAllowed({ planner: paid, step: { name: 'local', model: 'q', dataTier: 'local' }, audience: 'public', erpTarget: true, providerAllowed: () => true }), { ok: true });
});
