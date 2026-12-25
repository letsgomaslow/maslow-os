// Saved steps (WAVE2 §2.2): the store's files and modes, review, caps, expiry, Forget and find.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMemoryStore, appKeyOf, memoryDir } from '../lib/memory/store.mjs';
import { createRecorder } from '../lib/memory/record.mjs';
import { domSnap, FORM, formWithOptions, ERP } from './fixtures/memory-snapshots.mjs';

const APP = `web:${ERP}`;
const DAY = 24 * 3600 * 1000;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'hands-memory-'));
  let now = Date.parse('2026-12-21T22:00:00Z');
  const clock = { now: () => now, advance: (ms) => { now += ms; } };
  const env = { MASLOW_HANDS_STATE_DIR: dir };
  return { dir, env, clock, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A recorded quotation procedure for `request`, typing `customer` (in the request or not). */
function proc(clock, { appId = APP, request = 'Create a quotation for Acme Corp', customer = 'Acme Corp', extra = 'Confirm' } = {}) {
  const rec = createRecorder({ appId, request, clock });
  rec.step({ action: { kind: 'type', i: 1, text: customer, say: 'Customer' }, snapshot: domSnap(FORM), assessment: { level: 'auto' }, ok: true });
  rec.step({ action: { kind: 'click', i: 10, say: 'Pick' }, snapshot: domSnap(formWithOptions([customer])), assessment: { level: 'auto' }, ok: true });
  const els = extra === 'Confirm' ? FORM : FORM.map((e) => (e[0] === 3 ? [3, 'button', extra, e[3]] : e));
  rec.step({ action: { kind: 'click', i: 3, say: 'Go' }, snapshot: domSnap(els), assessment: { level: 'confirm' }, ok: true });
  const p = rec.finish({ ok: true, mode: 'do' });
  assert.ok(p, `recorded ${request}`);
  return p;
}

const mode = (p) => statSync(p).mode & 0o777;

test('pending → save: files 0600 in 0700 dirs; only saved procedures are found', (t) => {
  const f = fixture();
  t.after(f.done);
  const store = createMemoryStore({ env: f.env, clock: f.clock });
  const p = proc(f.clock);
  const s = store.addPending(p);
  assert.deepEqual([s.id, s.status, s.steps, s.title], [p.id, 'pending', 4, 'create a quotation for ...']);
  const dir = memoryDir(f.env);
  assert.equal(dir, store.dir);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(join(dir, 'pending')), 0o700);
  assert.equal(mode(join(dir, 'pending', `${p.id}.json`)), 0o600);
  assert.equal(mode(join(dir, 'index.json')), 0o600);
  assert.equal(store.find(APP, 'Create a quotation for Beta Ltd'), null, 'pending is not replayed');

  const saved = store.save(p.id);
  assert.equal(saved.status, 'saved');
  assert.equal(existsSync(join(dir, 'pending', `${p.id}.json`)), false);
  const file = join(dir, appKeyOf(APP), `${p.id}.json`);
  assert.equal(mode(file), 0o600);
  assert.equal(mode(join(dir, appKeyOf(APP))), 0o700);
  assert.deepEqual(readdirSync(dir).sort(), ['a_' + appKeyOf(APP).slice(2), 'index.json', 'pending'].sort());

  const hit = store.find(APP, 'create a quotation for Beta Ltd');
  assert.equal(hit.procedure.id, p.id);
  assert.deepEqual(hit.params, { s1: 'Beta Ltd' });
  assert.equal(store.find('web:http://other.example', 'create a quotation for Beta Ltd'), null, 'per app');
  assert.equal(store.find(APP, 'create a quotation for Beta Ltd and send it'), null);
  assert.equal(store.save(p.id), null, 'already saved');
  assert.deepEqual(store.list({ status: 'pending' }), []);
  assert.deepEqual(store.list({ appId: APP }).map((x) => x.id), [p.id]);
});

test('discard, Forget one, Forget all of an app', (t) => {
  const f = fixture();
  t.after(f.done);
  const store = createMemoryStore({ env: f.env, clock: f.clock });
  const a = proc(f.clock, { request: 'create a quotation for Acme Corp' });
  const b = proc(f.clock, { request: 'make a quote for Acme Corp' });
  const c = proc(f.clock, { request: 'draft a quote for Acme Corp' });
  const other = proc(f.clock, { appId: 'web:http://crm.example', request: 'make a quote for Acme Corp' });
  for (const p of [a, b, c, other]) store.addPending(p);
  assert.equal(store.discard(a.id), true);
  assert.equal(store.discard(a.id), false);
  store.save(b.id);
  store.save(c.id);
  store.save(other.id);
  assert.equal(store.forget(b.id), 1);
  assert.equal(store.find(APP, 'make a quote for Beta'), null);
  assert.ok(store.find(APP, 'draft a quote for Beta'));
  assert.equal(store.forget({ appId: APP }), 1);
  assert.equal(existsSync(join(store.dir, appKeyOf(APP))), false);
  assert.deepEqual(store.list().map((x) => x.appId), ['web:http://crm.example']);
});

test('pending procedures expire after 7 days', (t) => {
  const f = fixture();
  t.after(f.done);
  const store = createMemoryStore({ env: f.env, clock: f.clock });
  const p = proc(f.clock);
  store.addPending(p);
  f.clock.advance(6 * DAY);
  assert.equal(store.list({ status: 'pending' }).length, 1);
  f.clock.advance(1 * DAY + 1000);
  assert.equal(store.list({ status: 'pending' }).length, 0);
  assert.equal(existsSync(join(store.dir, 'pending', `${p.id}.json`)), false);
  assert.equal(store.save(p.id), null);
});

test('caps: per app and in total, least recently used goes first', (t) => {
  const f = fixture();
  t.after(f.done);
  const store = createMemoryStore({ env: f.env, clock: f.clock, limits: { perApp: 2, total: 3 } });
  const ids = [];
  for (const request of ['create a quotation for Acme Corp', 'make a quote for Acme Corp']) {
    const p = proc(f.clock, { request });
    store.addPending(p);
    store.save(p.id);
    ids.push(p.id);
    f.clock.advance(1000);
  }
  // The older one is used, so the newer one becomes the least recently used.
  store.touch(ids[0], { ok: true });
  f.clock.advance(1000);
  const p3 = proc(f.clock, { request: 'prepare a quote for Acme Corp' });
  store.addPending(p3);
  store.save(p3.id);
  const left = store.list({ appId: APP }).map((x) => x.id).sort();
  assert.deepEqual(left, [ids[0], p3.id].sort(), 'two per app; the used one stays');
  assert.equal(existsSync(join(store.dir, appKeyOf(APP), `${ids[1]}.json`)), false);

  for (const [k, appId] of ['web:http://b.example', 'web:http://c.example'].entries()) {
    f.clock.advance(1000);
    const p = proc(f.clock, { appId, request: `make quote ${k} for Acme Corp` });
    store.addPending(p);
    store.save(p.id);
  }
  const all = store.list({ status: 'saved' });
  assert.equal(all.length, 3, 'three in total');
  assert.equal(all.some((x) => x.id === p3.id), true);
});

test('find: of several matches the most recently successful wins; touch counts uses', (t) => {
  const f = fixture();
  t.after(f.done);
  const store = createMemoryStore({ env: f.env, clock: f.clock });
  // One with a learned phrase slot, one exact for "Beta Ltd" (typed text not in that request).
  const phrase = proc(f.clock, { request: 'create a quotation for Acme Corp' });
  const exact = proc(f.clock, { request: 'create a quotation for Beta Ltd', customer: 'Gamma', extra: 'Save it' });
  for (const p of [phrase, exact]) {
    store.addPending(p);
    store.save(p.id);
  }
  assert.equal(exact.intent.template, 'create a quotation for beta ltd');
  f.clock.advance(1000);
  store.touch(exact.id, { ok: true });
  assert.equal(store.find(APP, 'create a quotation for Beta Ltd').procedure.id, exact.id);
  f.clock.advance(1000);
  const s = store.touch(phrase.id, { ok: true, healed: false });
  assert.deepEqual([s.uses, s.lastOk], [1, '2026-12-21T22:00:02.000Z']);
  assert.equal(store.find(APP, 'create a quotation for Beta Ltd').procedure.id, phrase.id);
  assert.equal(store.touch(phrase.id, { ok: false }).lastOk, '2026-12-21T22:00:02.000Z', 'a failure keeps the last success');
  assert.equal(store.touch('p_000000000000', { ok: true }), null);
});

test('same key: unchanged steps are not kept again; a healed version replaces the saved one on Save', (t) => {
  const f = fixture();
  t.after(f.done);
  const store = createMemoryStore({ env: f.env, clock: f.clock });
  const p = proc(f.clock);
  store.addPending(p);
  store.save(p.id);
  store.touch(p.id, { ok: true });
  const again = proc(f.clock);
  assert.equal(store.addPending(again).unchanged, true);
  assert.equal(store.list({ status: 'pending' }).length, 0);

  const healed = { ...proc(f.clock, { extra: 'Confirm order' }), heals: 1 };
  store.addPending(healed);
  const s = store.save(healed.id);
  assert.deepEqual([s.uses, s.heals], [1, 1]);
  assert.deepEqual(store.list({ status: 'saved' }).map((x) => x.id), [healed.id]);
  assert.equal(store.find(APP, 'create a quotation for X Co').procedure.steps[2].locator.name, 'Confirm order');
});

test('a broken or edited file is never replayed; a lost index is rebuilt', (t) => {
  const f = fixture();
  t.after(f.done);
  const store = createMemoryStore({ env: f.env, clock: f.clock });
  const p = proc(f.clock);
  store.addPending(p);
  store.save(p.id);
  rmSync(join(store.dir, 'index.json'));
  assert.equal(createMemoryStore({ env: f.env, clock: f.clock }).find(APP, 'create a quotation for Beta').procedure.id, p.id);
  const file = join(store.dir, appKeyOf(APP), `${p.id}.json`);
  // An edited key (a procedure moved to another request) fails validation.
  writeFileSync(file, JSON.stringify({ ...p, status: 'saved', key: '0'.repeat(64) }));
  assert.equal(store.find(APP, 'create a quotation for Beta'), null);
  writeFileSync(file, '{not json');
  assert.equal(store.find(APP, 'create a quotation for Beta'), null);
  assert.throws(() => store.addPending({ ...p, steps: [] }), /memory: bad steps/);
});
