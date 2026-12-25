// Lane B: image payloads per brain (lib/providers/images.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { claudeUserContent, chatUserContent, mcpContent, keepNewestImage, validImage, OMITTED_NOTE } from '../lib/providers/images.mjs';

const IMG = { mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==', w: 10, h: 5 };

test('Claude Messages API: image block before the text block', () => {
  assert.deepEqual(claudeUserContent({ role: 'user', text: 'page', image: IMG }), [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: IMG.data } },
    { type: 'text', text: 'page' },
  ]);
  assert.deepEqual(claudeUserContent({ role: 'user', text: 'page' }), [{ type: 'text', text: 'page' }]);
  assert.deepEqual(claudeUserContent({ role: 'user', text: '', image: IMG })[1], { type: 'text', text: ' ' }, 'never an empty text block');
});

test('OpenAI-compatible chat: string without an image, text + image_url parts with one', () => {
  assert.equal(chatUserContent({ text: 'page' }), 'page');
  assert.deepEqual(chatUserContent({ text: 'page', image: { ...IMG, mime: 'image/jpeg' } }), [
    { type: 'text', text: 'page' },
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${IMG.data}` } },
  ]);
});

test('MCP content: text, then the image as {type:"image", data, mimeType}', () => {
  assert.deepEqual(mcpContent('ok', IMG), [{ type: 'text', text: 'ok' }, { type: 'image', data: IMG.data, mimeType: 'image/png' }]);
  assert.deepEqual(mcpContent('ok'), [{ type: 'text', text: 'ok' }]);
  assert.deepEqual(mcpContent(null, { mime: 'image/gif', data: IMG.data }), [{ type: 'text', text: '' }]);
});

test('malformed images are dropped, never sent half-formed', () => {
  for (const bad of [{ ...IMG, mime: 'image/svg+xml' }, { ...IMG, data: 'not base64!' }, { ...IMG, data: 'abc' }, { ...IMG, data: 42 }, 'x', null]) {
    assert.equal(validImage({ image: bad }), null, JSON.stringify(bad));
    assert.deepEqual(claudeUserContent({ text: 't', image: bad }), [{ type: 'text', text: 't' }]);
    assert.equal(chatUserContent({ text: 't', image: bad }), 't');
  }
  assert.equal(validImage({ image: IMG }), IMG);
});

test('keepNewestImage: only the newest image survives; older ones get a note; input untouched', () => {
  const h = [
    { role: 'user', text: 'goal' },
    { role: 'user', text: 'obs 1', obs: true, image: IMG },
    { role: 'assistant', call: { name: 'click_at', args: {} } },
    { role: 'tool', name: 'click_at', result: { ok: true } },
    { role: 'user', text: '', obs: true, image: IMG },
    { role: 'user', text: 'obs 3', obs: true, image: IMG },
    { role: 'user', text: 'obs 4', obs: true },
  ];
  const before = structuredClone(h);
  const out = keepNewestImage(h);
  assert.deepEqual(h, before, 'not mutated');
  assert.equal(out.length, h.length);
  assert.equal(out[0], h[0], 'unchanged items are the same objects');
  assert.deepEqual(out[1], { role: 'user', text: `obs 1\n${OMITTED_NOTE}`, obs: true });
  assert.deepEqual(out[4], { role: 'user', text: OMITTED_NOTE, obs: true });
  assert.equal(out[5], h[5]);
  assert.equal(out[5].image, IMG);
  // idempotent: run it every turn
  assert.deepEqual(keepNewestImage(out), out);
  assert.deepEqual(keepNewestImage(null), []);
});
