// Saved steps (WAVE2 §2.1): what the recorder keeps, what it refuses, and that typed text
// never reaches a procedure.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createRecorder, MAX_PROCEDURE_STEPS } from '../lib/memory/record.mjs';
import { validateProcedure } from '../lib/memory/store.mjs';
import { keyOf } from '../lib/memory/intent.mjs';
import { domSnap, FORM, formWithOptions, editorSnap, ERP } from './fixtures/memory-snapshots.mjs';

const APP = `web:${ERP}`;
const clock = { now: () => Date.parse('2026-12-21T22:00:00Z') };
const auto = { level: 'auto' };
const ask = { level: 'confirm' };

/** The quotation run: type the customer, pick it, confirm, done. */
function quotationRun(rec, customer = 'Acme Corp') {
  const form = domSnap(FORM);
  const open = domSnap(formWithOptions([customer, 'Other Co']));
  rec.step({ action: { kind: 'type', i: 1, text: customer, say: `Typing ${customer} as the customer` }, snapshot: form, assessment: auto, ok: true });
  rec.step({ action: { kind: 'click', i: 10, say: `Picking ${customer}` }, snapshot: open, assessment: auto, ok: true });
  rec.step({ action: { kind: 'click', i: 3, say: 'Confirming the quotation' }, snapshot: open, assessment: ask, ok: true });
}

test('a done Do run becomes a pending procedure with slots and locators, and no typed text', () => {
  const rec = createRecorder({ appId: APP, request: 'Create a quotation for Acme Corp', clock });
  quotationRun(rec);
  const p = rec.finish({ ok: true, mode: 'do' });
  assert.ok(p);
  assert.equal(validateProcedure(p), null);
  assert.match(p.id, /^p_[0-9a-f]{12}$/);
  assert.equal(p.status, 'pending');
  assert.equal(p.intent.template, 'create a quotation for {s1}');
  assert.deepEqual(p.intent.slots, ['s1']);
  assert.deepEqual(p.intent.kinds, { s1: 'phrase' });
  assert.equal(p.key, keyOf(APP, 'create a quotation for {s1}'));
  assert.equal(p.title, 'create a quotation for ...');
  assert.deepEqual(p.match, { origin: ERP, pathPattern: '/odoo/sales/new', appVersion: null });
  assert.deepEqual(p.steps.map((s) => [s.kind, s.locator.via, s.write]),
    [['type', 'dom', false], ['click', 'dom', false], ['click', 'dom', true], ['done', 'nav', false]]);
  assert.deepEqual(p.steps[0].args, { text: '{s1}' });
  assert.equal(p.steps[1].locator.name, '{s1}', 'the picked option is found by the slot value at replay');
  assert.equal(p.steps[2].locator.name, 'Confirm');
  assert.deepEqual(p.steps[0].expect, { pathPattern: '/odoo/sales/new' });
  assert.equal(p.steps[0].intent, 'Typing ... as the customer');
  assert.deepEqual([p.uses, p.heals, p.lastOk, p.createdAt], [0, 0, null, '2026-12-21T22:00:00.000Z']);
  assert.doesNotMatch(JSON.stringify(p), /acme/i);
});

test('typed text that is not in the request becomes an ask slot and is never stored', () => {
  const rec = createRecorder({ appId: APP, request: 'add a note to quote S00042', clock });
  const page = domSnap([[1, 'textbox', 'Note', { tag: 'textarea', name: 'note' }], [2, 'button', 'Log', { tag: 'button' }]],
    { url: `${ERP}/odoo/sales/42` });
  rec.step({ action: { kind: 'type', i: 1, text: 'Customer prefers delivery on Fridays', say: 'Writing "Customer prefers delivery on Fridays"' }, snapshot: page, assessment: auto, ok: true });
  rec.step({ action: { kind: 'click', i: 2, say: 'Logging it' }, snapshot: page, assessment: ask, ok: true });
  const p = rec.finish({ ok: true, mode: 'do' });
  assert.ok(p);
  assert.equal(p.intent.template, 'add a note to quote {s1}');
  assert.deepEqual(p.intent.kinds, { s1: 'ref' });
  assert.deepEqual(p.steps[0].args, { text: '{ask1}' });
  assert.equal(p.steps[0].expect.pathPattern, '/odoo/sales/*');
  const json = JSON.stringify(p);
  assert.doesNotMatch(json, /Fridays|prefers|S00042/);
});

test('outside tool arguments: every string is a slot', () => {
  const rec = createRecorder({ appId: 'mcp:canva', request: 'make a poster called Summer Sale', clock });
  rec.step({
    action: { kind: 'tool', name: 'generate-design', args: { query: 'Summer Sale', style: 'bright and bold', count: 2 }, say: 'Making it' },
    snapshot: null, assessment: ask, ok: true,
  });
  const p = rec.finish({ ok: true, mode: 'do' });
  assert.ok(p);
  assert.equal(p.intent.template, 'make a poster called {s1}');
  assert.deepEqual(p.steps[0].locator, { via: 'mcp', tool: 'generate-design' });
  assert.deepEqual(p.steps[0].args, { tool: 'generate-design', toolArgs: { query: '{s1}', style: '{ask1}', count: 2 } });
  assert.doesNotMatch(JSON.stringify(p), /bright|summer/i);
});

test('refused: failed, stopped, Guide and dry runs, login pages, too long, nothing replayable', () => {
  const run = (finish, extra) => {
    const rec = createRecorder({ appId: APP, request: 'Create a quotation for Acme Corp', clock });
    quotationRun(rec);
    extra?.(rec);
    return rec.finish(finish);
  };
  assert.equal(run({ ok: false, mode: 'do' }), null, 'failed');
  assert.equal(run({ ok: false, code: 'MAX_STEPS', mode: 'do' }), null, 'stopped with a code');
  assert.equal(run({ ok: true, code: 'TARGET_CHANGED', mode: 'do' }), null);
  assert.equal(run({ ok: true, mode: 'guide' }), null, 'guide');
  assert.equal(run({ ok: true, mode: 'dry_run' }), null, 'dry run');
  assert.equal(run({ ok: true, mode: 'do' }, (rec) => rec.step({
    action: { kind: 'click', i: 2, say: 'Signing in' }, snapshot: domSnap(FORM, { login: true }), assessment: auto, ok: true,
  })), null, 'a login page');

  const long = createRecorder({ appId: APP, request: 'scroll a lot', clock });
  for (let k = 0; k < MAX_PROCEDURE_STEPS + 1; k++) long.step({ action: { kind: 'scroll', dir: 'down', say: 'Down' }, snapshot: domSnap(FORM), assessment: auto, ok: true });
  assert.equal(long.finish({ ok: true, mode: 'do' }), null, 'more than 40 steps');

  // Drags keep no coordinates: a run of drags has nothing to replay.
  const drags = createRecorder({ appId: 'cls:com.excalidraw', request: 'draw a box', clock });
  drags.step({ action: { kind: 'drag', from: [10, 10], to: [90, 90], via: [], target: 'canvas', effect: 'edit', say: 'Drawing' }, snapshot: editorSnap(), assessment: auto, ok: true });
  assert.equal(drags.finish({ ok: true, mode: 'do' }), null);

  // A typed value that opens the request cannot be a slot, so the run is not kept.
  const verb = createRecorder({ appId: APP, request: 'Acme Corp quotation please', clock });
  quotationRun(verb);
  assert.equal(verb.finish({ ok: true, mode: 'do' }), null);
});

test('refused and failed steps are left out; drags are brain steps without coordinates', () => {
  const rec = createRecorder({ appId: 'cls:org.gnome.TextEditor', request: 'save the file as notes', route: 'desktop', clock });
  const snap = editorSnap();
  rec.step({ action: { kind: 'click', i: 3, effect: 'none', say: 'Save' }, snapshot: snap, assessment: { level: 'block' }, ok: false });
  rec.step({ action: { kind: 'click', i: 4, effect: 'none', say: 'Miss' }, snapshot: snap, assessment: auto, ok: false });
  rec.step({ action: { kind: 'drag', from: [1, 2], to: [3, 4], via: [[2, 3]], target: 'sel', effect: 'none', say: 'Selecting' }, snapshot: snap, assessment: auto, ok: true });
  rec.step({ action: { kind: 'press', combo: 'ctrl+s', effect: 'edit', say: 'Saving' }, snapshot: snap, assessment: ask, ok: true });
  rec.step({ action: { kind: 'type_text', text: 'notes', effect: 'edit', say: 'Naming it notes' }, snapshot: snap, assessment: auto, ok: true });
  rec.step({ action: { kind: 'click', i: 5, effect: 'edit', say: 'Save' }, snapshot: snap, assessment: ask, ok: true });
  const p = rec.finish({ ok: true, mode: 'do' });
  assert.ok(p);
  assert.deepEqual(p.steps.map((s) => s.kind), ['drag', 'press', 'type_text', 'click', 'done']);
  assert.deepEqual(p.steps[0], { n: 1, kind: 'drag', write: false, locator: { via: 'brain' }, args: {}, expect: {}, intent: 'Selecting' });
  assert.deepEqual(p.steps[1].args, { combo: 'ctrl+s', effect: 'edit' });
  assert.equal(p.intent.template, 'save the file as {s1}');
  assert.deepEqual(p.steps[2].args, { text: '{s1}', effect: 'edit' });
  assert.equal(p.steps[3].locator.via, 'atspi');
  assert.equal(p.steps[3].locator.path.at(-2)[0], 'dialog');
  assert.equal(p.match.origin, 'cls:org.gnome.TextEditor');
  assert.equal(p.match.pathPattern, '');
});
