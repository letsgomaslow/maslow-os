// Saved steps (WAVE2 §2): request templates, slots and exact-match keys.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { intentOf, keyOf, templateWith, matchIntent, fill, scrub, phraseOk } from '../lib/memory/intent.mjs';

const kindsOf = (t) => Object.fromEntries(t.slots.map((s) => [s.name, s.kind]));
const intentFrom = (t) => ({ template: t.template, slots: t.slots.map((s) => s.name), kinds: kindsOf(t) });

test('intentOf: quoted text, refs, numbers, emails and URLs become numbered slots', () => {
  const a = intentOf('Add note "Call me back" to quote S00042');
  assert.equal(a.template, 'add note {s1} to quote {s2}');
  assert.deepEqual(a.slots, [{ name: 's1', value: 'Call me back', kind: 'text' }, { name: 's2', value: 'S00042', kind: 'ref' }]);

  const b = intentOf('Order 3 chairs at 1,200.50 for bob@example.com, see https://shop.example/x?y=1.');
  assert.equal(b.template, 'order {s1} chairs at {s2} for {s3}, see {s4}');
  assert.deepEqual(b.slots.map((s) => [s.kind, s.value]),
    [['number', '3'], ['number', '1,200.50'], ['email', 'bob@example.com'], ['url', 'https://shop.example/x?y=1']]);

  assert.deepEqual(intentOf('open INV/2026/0001').slots.map((s) => s.kind), ['ref']);
  // An apostrophe is not a quote; single quotes around a value are.
  assert.equal(intentOf("don't touch 'Acme' now").template, "don't touch {s1} now");
  // Case, spacing and the closing full stop do not change the template.
  assert.equal(intentOf('  Create   a Quotation.  ').template, intentOf('create a quotation').template);
  // A brace in the request can never forge a slot.
  assert.equal(intentOf('type {s1} here').template, 'type (s1) here');
});

test('keyOf: sha256 of appId and template, exact only', () => {
  const k = keyOf('web:http://127.0.0.1:8765', 'create a quotation for {s1}');
  assert.match(k, /^[0-9a-f]{64}$/);
  assert.equal(k, keyOf('web:http://127.0.0.1:8765', 'create a quotation for {s1}'));
  assert.notEqual(k, keyOf('web:http://127.0.0.1:8766', 'create a quotation for {s1}'));
  assert.notEqual(k, keyOf('web:http://127.0.0.1:8765', 'create a quotation for {s1} '));
  // Same template from requests that differ only in their values.
  assert.equal(keyOf('a', intentOf('quote S00042').template), keyOf('a', intentOf('Quote S00099').template));
});

test('templateWith: a typed value found in the request becomes a phrase slot', () => {
  const t = templateWith('Create a quotation for Acme Corp with 3 chairs', ['Acme Corp', '3']);
  assert.equal(t.template, 'create a quotation for {s1} with {s2} chairs');
  assert.deepEqual(kindsOf(t), { s1: 'phrase', s2: 'number' });
  assert.deepEqual(t.unlearnable, []);
  // A value that opens the request, or one too long to be a phrase, cannot be a slot.
  assert.deepEqual(templateWith('save the quote', ['save']).unlearnable, ['save']);
  const long = 'one two three four five six seven';
  assert.deepEqual(templateWith(`add note ${long} to the quote`, [long]).unlearnable, [long]);
  // A value not in the request changes nothing.
  assert.equal(templateWith('create a quotation', ['Acme']).template, 'create a quotation');
  assert.equal(phraseOk('Beta Ltd'), true);
  assert.equal(phraseOk('Beta and email it'), false);
  assert.equal(phraseOk('Beta, Inc'), false);
});

test('matchIntent: exact literal text, slot kinds checked, phrases one short clause', () => {
  const intent = intentFrom(templateWith('Create a quotation for Acme Corp with 3 chairs', ['Acme Corp']));
  assert.deepEqual(matchIntent(intent, 'create a quotation for Beta Ltd with 7 chairs'), { s1: 'Beta Ltd', s2: '7' });
  assert.deepEqual(matchIntent(intent, 'Create a  quotation for Beta   Ltd with 7 chairs!'), { s1: 'Beta Ltd', s2: '7' });
  assert.equal(matchIntent(intent, 'create a quotation for Beta Ltd and email it with 7 chairs'), null);
  assert.equal(matchIntent(intent, 'create a quotation for Beta with S00042 chairs'), null, 'a ref is not a number');
  assert.equal(matchIntent(intent, 'create the quotation for Beta with 7 chairs'), null, 'literal words are exact');
  assert.equal(matchIntent(intent, 'create a quotation for Beta with 7 chairs please'), null);

  const plain = intentFrom(intentOf('add note "x" to quote S00042'));
  assert.deepEqual(matchIntent(plain, "Add note 'Ring Bob' to quote S00043"), { s1: 'Ring Bob', s2: 'S00043' });
  assert.equal(matchIntent(plain, 'add note to quote S00043'), null);
});

test('fill and scrub', () => {
  assert.equal(fill('{s1} - {s2}', { s1: 'a', s2: 'b' }), 'a - b');
  assert.equal(fill('{s1}', {}), null);
  assert.equal(fill('{ask1}', { ask1: 'x' }), null, 'an ask slot is never filled from params');
  const s = scrub('Typing Acme Corp for quote S00042, 3 units to bob@example.com', ['Acme Corp']);
  assert.doesNotMatch(s, /Acme|S00042|3|bob/);
  assert.match(s, /^Typing .+ for quote/);
});
