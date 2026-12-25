// Wave 3 P1: what a brain's tokens cost (design/WAVE3.md §3.3, §3.4).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { priceOf, loadPriceTable } from '../lib/providers/pricing.mjs';
import { loadGroqTable } from '../lib/providers/groq.mjs';

const usage = { inputTokens: 1_000_000, outputTokens: 100_000 };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('the shipped tables load: claude-api from prices.json, groq from groq-models.json', () => {
  const t = loadPriceTable();
  assert.deepEqual(t['claude-api']['claude-haiku-5-5'], { in: 0.10, out: 0.50 });
  assert.deepEqual(t.groq['qwen/qwen3.8-27b'], { in: 0.80, out: 4.00 });
  // "contact sales" rows are not priced
  assert.equal(t.groq['llama-3.1-8b-instant'], undefined);
});

test('prices.json and groq-models.json come from the package defaults dir when it has them (HUB-PLAN 2.2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hands-prices-'));
  const saved = { d: process.env.MASLOW_HANDS_DEFAULTS_DIR, s: process.env.MASLOW_HANDS_STATE_DIR };
  try {
    process.env.MASLOW_HANDS_STATE_DIR = join(dir, 'state');
    process.env.MASLOW_HANDS_DEFAULTS_DIR = dir;
    writeFileSync(join(dir, 'prices.json'), JSON.stringify({ prices: { 'claude-api': { m: { in: 1, out: 2 } } } }));
    writeFileSync(join(dir, 'groq-models.json'), JSON.stringify({ models: [{ id: 'x/y', priceIn: 3, priceOut: 4 }] }));
    const t = loadPriceTable();
    assert.deepEqual(t['claude-api'], { m: { in: 1, out: 2 } });
    assert.deepEqual(t.groq, { 'x/y': { in: 3, out: 4 } });
  } finally {
    for (const [k, v] of [['MASLOW_HANDS_DEFAULTS_DIR', saved.d], ['MASLOW_HANDS_STATE_DIR', saved.s]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
  // back to the tree's tables, not the cached override
  assert.ok(loadGroqTable().some((m) => m.id === 'qwen/qwen3.8-27b'));
  assert.deepEqual(loadPriceTable()['claude-api']['claude-haiku-5-5'], { in: 0.10, out: 0.50 });
});

test('per provider', () => {
  const table = { 'claude-api': { h: { in: 0.1, out: 0.5 } }, groq: { q: { in: 0.8, out: 4 } }, openrouter: { 'a/b': { in: 1, out: 2 } } };
  close(priceOf({ provider: 'claude-api', model: 'h', usage }, { table }).usd, 0.1 + 0.05);
  assert.equal(priceOf({ provider: 'claude-api', model: 'h', usage }, { table }).basis, 'table');
  close(priceOf({ provider: 'groq', model: 'q', usage }, { table }).usd, 0.8 + 0.4);
  // OpenRouter: the live list wins over the table (USD per token, as strings)
  const openrouterCache = { data: [{ id: 'a/b', pricing: { prompt: '0.000002', completion: '0.000004' } }] };
  const or = priceOf({ provider: 'openrouter', model: 'a/b', usage }, { table, openrouterCache });
  close(or.usd, 2 + 0.4);
  assert.equal(or.basis, 'openrouter');
  close(priceOf({ provider: 'openrouter', model: 'a/b', usage }, { table }).usd, 1 + 0.2);
});

test('local is 0, a free tier is 0 and marked free, subscriptions and unknown models are null (never 0)', () => {
  const table = {};
  assert.deepEqual(priceOf({ provider: 'local', model: 'qwen3-vl:8b', usage }, { table }), { usd: 0, free: false, basis: 'local' });
  assert.deepEqual(priceOf({ provider: 'groq', model: 'q', usage, freeTier: true }, { table }), { usd: 0, free: true, basis: 'free_tier' });
  assert.deepEqual(priceOf({ provider: 'gemini', model: 'g', usage, freeTier: true }, { table }), { usd: 0, free: true, basis: 'free_tier' });
  assert.deepEqual(priceOf({ provider: 'claude-code', model: '', usage }, { table }), { usd: null, free: false, basis: 'subscription' });
  assert.deepEqual(priceOf({ provider: 'codex', model: '', usage, freeTier: true }, { table }), { usd: null, free: false, basis: 'subscription' });
  assert.deepEqual(priceOf({ provider: 'openai-api', model: 'nope', usage }, { table }), { usd: null, free: false, basis: 'unknown' });
  assert.deepEqual(priceOf({ provider: 'scripted', model: 'scripted', usage }, { table }), { usd: 0, free: false, basis: 'none' });
});

test('bad usage numbers count as zero tokens; a bad OpenRouter price row falls back', () => {
  const table = { 'claude-api': { h: { in: 1, out: 1 } }, openrouter: { 'a/b': { in: 1, out: 1 } } };
  assert.equal(priceOf({ provider: 'claude-api', model: 'h', usage: { inputTokens: -5, outputTokens: NaN } }, { table }).usd, 0);
  assert.equal(priceOf({ provider: 'claude-api', model: 'h' }, { table }).usd, 0);
  const bad = { data: [{ id: 'a/b', pricing: { prompt: 'free!', completion: '-1' } }] };
  assert.equal(priceOf({ provider: 'openrouter', model: 'a/b', usage }, { table, openrouterCache: bad }).basis, 'table');
});
