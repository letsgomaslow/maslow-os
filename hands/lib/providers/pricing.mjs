// What a brain's tokens cost (design/WAVE3.md §3.3, §3.4). Used by the recipe
// bench report and, through the same files, by Hub's capability matrix.
//
// Sources, in order:
//   - local brains cost 0 (the machine's own electricity is not counted);
//   - a brain on a free tier costs 0 and is marked `free` (Groq or Gemini free keys);
//   - subscription brains (claude-code, codex) have no per-token price: null;
//   - OpenRouter: the live /models list (`pricing.prompt`/`completion`, USD per token) when given;
//   - Groq: config/groq-models.json `priceIn`/`priceOut`;
//   - everything else: config/prices.json.
// A model with no known price is `usd:null`, never 0.

import { readFileSync } from 'node:fs';
import { configPath } from '../paths.mjs';
import { loadGroqTable } from './groq.mjs';

/**
 * `{provider: {model: {in, out}}}` from config/prices.json plus Groq's pinned table (USD per million tokens).
 * @param {{pricesPath?:string, groqTable?:object[]}} [o]
 */
export function loadPriceTable({ pricesPath = configPath('prices.json'), groqTable } = {}) {
  const doc = JSON.parse(readFileSync(pricesPath, 'utf8'));
  const table = {};
  for (const [prov, rows] of Object.entries(doc?.prices ?? {})) {
    table[prov] = {};
    for (const [model, r] of Object.entries(rows ?? {})) {
      if (Number.isFinite(r?.in) && Number.isFinite(r?.out)) table[prov][model] = { in: r.in, out: r.out };
    }
  }
  table.groq = {};
  for (const m of groqTable ?? loadGroqTable()) {
    if (Number.isFinite(m.priceIn) && Number.isFinite(m.priceOut)) table.groq[m.id] = { in: m.priceIn, out: m.priceOut };
  }
  return table;
}

const SUBSCRIPTION = new Set(['claude-code', 'codex']);
const num = (x) => (Number.isFinite(x) && x >= 0 ? x : 0);

/** USD per token from an OpenRouter /models entry, or null. */
function openRouterRate(cache, model) {
  const row = Array.isArray(cache?.data) ? cache.data.find((m) => m?.id === model) : null;
  const p = Number(row?.pricing?.prompt);
  const c = Number(row?.pricing?.completion);
  return row && Number.isFinite(p) && Number.isFinite(c) && p >= 0 && c >= 0 ? { in: p * 1e6, out: c * 1e6 } : null;
}

/**
 * @param {{provider:string, model:string, usage?:{inputTokens?:number, outputTokens?:number}, freeTier?:boolean}} brain
 * @param {{table?:object, openrouterCache?:object}} [o]  `table` from loadPriceTable (loaded when absent)
 * @returns {{usd:number|null, free:boolean, basis:'local'|'free_tier'|'subscription'|'none'|'openrouter'|'table'|'unknown'}}
 */
export function priceOf({ provider, model, usage, freeTier = false }, { table, openrouterCache } = {}) {
  if (provider === 'local') return { usd: 0, free: false, basis: 'local' };
  if (provider === 'scripted') return { usd: 0, free: false, basis: 'none' };
  if (SUBSCRIPTION.has(provider)) return { usd: null, free: false, basis: 'subscription' };
  if (freeTier) return { usd: 0, free: true, basis: 'free_tier' };
  const tin = num(usage?.inputTokens);
  const tout = num(usage?.outputTokens);
  let rate = null;
  let basis = 'unknown';
  if (provider === 'openrouter') {
    rate = openRouterRate(openrouterCache, model);
    if (rate) basis = 'openrouter';
  }
  if (!rate) {
    const t = table ?? loadPriceTable();
    const r = t?.[provider]?.[model];
    if (r) {
      rate = r;
      basis = 'table';
    }
  }
  if (!rate) return { usd: null, free: false, basis: 'unknown' };
  return { usd: (tin * rate.in + tout * rate.out) / 1e6, free: false, basis };
}
