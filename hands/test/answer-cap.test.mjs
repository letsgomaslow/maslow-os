// Lane R2 (WAVE3.md §2.2): the answer field for captions and Voice.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ANSWER_PARAM, ANSWER_PROMPT_LINE, ANSWER_MAX_WORDS, ANSWER_MAX_CHARS, capAnswer, answerShare,
} from '../lib/agent/answer.mjs';

const words = (s) => s.split(/\s+/).filter(Boolean).length;

test('limits are the spec\'s 60 words and 420 characters', () => {
  assert.equal(ANSWER_MAX_WORDS, 60);
  assert.equal(ANSWER_MAX_CHARS, 420);
  assert.equal(ANSWER_PARAM.type, 'string');
  assert.match(ANSWER_PARAM.description, /60 words/);
  assert.ok(Object.isFrozen(ANSWER_PARAM));
  assert.match(ANSWER_PROMPT_LINE, /full answer, at most 60 words, in answer; keep say short/);
});

test('capAnswer: empty and non-strings are empty', () => {
  for (const v of [undefined, null, '', '   ', 42, {}, ['a'], true]) assert.equal(capAnswer(v), '', String(v));
});

test('capAnswer: a short answer is kept as written (spaces tidied)', () => {
  assert.equal(capAnswer('  The  invoice was paid\non 3 March. '), 'The invoice was paid on 3 March.');
});

test('capAnswer: 61 words are cut to 60 with an ellipsis', () => {
  const s = Array.from({ length: 61 }, (_, i) => `w${i}`).join(' ');
  const out = capAnswer(s);
  assert.equal(words(out), 60);
  assert.ok(out.endsWith('…'));
  assert.ok(out.startsWith('w0 w1'));
  assert.ok(!out.includes('w60'));
  // exactly 60 stays whole
  const s60 = Array.from({ length: 60 }, (_, i) => `w${i}`).join(' ');
  assert.equal(capAnswer(s60), s60);
});

test('capAnswer: 500 characters are cut to at most 420, at a word', () => {
  const s = Array.from({ length: 50 }, () => 'abcdefghi').join(' '); // 499 chars, 50 words
  assert.equal(s.length, 499);
  const out = capAnswer(s);
  assert.ok(Array.from(out).length <= ANSWER_MAX_CHARS, String(out.length));
  assert.ok(out.endsWith('…'));
  assert.match(out, /(^| )abcdefghi…$/, 'cut at a word, never mid-word');
  // one unbroken 500-char token is cut hard
  const one = capAnswer('x'.repeat(500));
  assert.equal(Array.from(one).length, ANSWER_MAX_CHARS);
  // a huge input stays bounded
  assert.ok(Array.from(capAnswer('word '.repeat(200000))).length <= ANSWER_MAX_CHARS);
});

test('capAnswer: web addresses become hosts; control characters go', () => {
  const out = capAnswer('See https://user:pw@docs.example.com/a/b?token=SECRET#x for details.\u0007‮');
  assert.equal(out.includes('SECRET'), false);
  assert.equal(out.includes('user:pw'), false);
  assert.match(out, /docs\.example\.com/);
  assert.equal(/[\u0000-\u001f‮]/.test(out), false);
});

// Review R2-3: safeText cuts only addresses with a scheme.
test('capAnswer: addresses written without https:// are cut to their host too', () => {
  assert.equal(
    capAnswer('See https://user:pw@example.com/path?token=abc and http://10.0.0.1:8069/web now. www.foo.com/x bar'),
    'See example.com and 10.0.0.1:8069 now. www.foo.com bar',
  );
  const out = capAnswer('Open foo.com/a/b?token=SECRET. Then 10.0.0.1:8069/web/login, localhost:3000/admin and user:pw@bar.org/x.');
  assert.equal(out, 'Open foo.com. Then 10.0.0.1:8069, localhost:3000 and bar.org.');
  assert.equal(out.includes('SECRET'), false);
  assert.equal(capAnswer('Use example.com?token=abc or docs.example.co.uk#frag, (see shop.example.com/cart).'),
    'Use example.com or docs.example.co.uk, (see shop.example.com).');
  // ordinary text with slashes and dots is left alone
  const plain = 'The score is 3.5/10 and km/h, e.g./i.e. and and/or. Version 1.2.3/4. Email me@foo.com today.';
  assert.equal(capAnswer(plain), plain);
});

test('answerShare: voice only when the run never touched the ERP', () => {
  assert.equal(answerShare({ erpTouched: false }), 'voice');
  assert.equal(answerShare({ erpTouched: false, erpSeen: [] }), 'voice');
  assert.equal(answerShare({ erpTouched: false, erpSeen: new Set() }), 'voice');
  assert.equal(answerShare({ erpTouched: false, erpSeen: false }), 'voice');
  assert.equal(answerShare({ erpTouched: false, erpSeen: null }), 'voice');
  // after an ERP step
  assert.equal(answerShare({ erpTouched: true }), 'local');
  assert.equal(answerShare({ erpTouched: true, erpSeen: [] }), 'local');
  assert.equal(answerShare({ erpTouched: false, erpSeen: ['https://erp.infinitegrp.com'] }), 'local');
  assert.equal(answerShare({ erpTouched: false, erpSeen: new Set(['http://127.0.0.1:8765']) }), 'local');
  assert.equal(answerShare({ erpTouched: false, erpSeen: true }), 'local');
  // anything unknown is local
  assert.equal(answerShare({}), 'local');
  assert.equal(answerShare(), 'local');
  assert.equal(answerShare({ erpTouched: 0 }), 'local');
  assert.equal(answerShare({ erpTouched: false, erpSeen: 'https://erp.infinitegrp.com' }), 'local');
  assert.equal(answerShare({ erpTouched: false, erpSeen: { length: 0 } }), 'local');
});
