// Wave 3 P1: Groq brain (design/WAVE3.md §3.1). Fake fetch only; no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createGroqProvider, groqModels, loadGroqTable, estimateTokens, GROQ_CHAT_URL, GROQ_MODELS_URL, GROQ_HOST,
  GROQ_MODEL_RE, PACE_MAX_MS, RETRY_MAX_MS, DEFAULT_GROQ_MODEL,
  FREE_PACE_MAX_MS, FREE_RETRY_MAX_MS, WAIT_NOTICE_MS,
} from '../lib/providers/groq.mjs';
import { parseRateHeaders, parseDuration } from '../lib/providers/http.mjs';
import { ProviderError } from '../lib/providers/errors.mjs';

const KEY = 'gsk_TESTKEY_not_real';
const readKey = async () => ({ state: 'ready', key: KEY });
const TABLE = [
  { id: 'qwen/qwen3.8-27b', tools: true, vision: true, imageTokens: 2048, freeTier: true },
  { id: 'openai/gpt-oss-20b', tools: true, vision: false, freeTier: true },
];
const TOOL_REPLY = { choices: [{ message: { tool_calls: [{ function: { name: 'done', arguments: '{"say":"ok"}' } }] } }], usage: { prompt_tokens: 120, completion_tokens: 9 } };

function reply(status, body, headers = {}) {
  return new Response(status === 200 ? JSON.stringify(body) : 'busy body is never read', { status, headers });
}

/** A fake Groq: answers from a queue; records every request. */
function fakeGroq(queue) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const next = queue.shift();
    if (!next) throw new Error('unexpected request');
    return typeof next === 'function' ? next(url, init) : next;
  };
  return { fetch, calls };
}

function clockAt(t0 = 1_000_000) {
  const c = { t: t0, now: () => c.t };
  return c;
}

test('host, URLs and model ids', () => {
  assert.equal(GROQ_HOST, 'api.groq.com');
  assert.equal(GROQ_CHAT_URL, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(GROQ_MODELS_URL, 'https://api.groq.com/openai/v1/models');
  for (const ok of ['qwen/qwen3.8-27b', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b']) assert.ok(GROQ_MODEL_RE.test(ok), ok);
  for (const bad of ['', 'Qwen/X', '../x', 'a/b/c', 'x y', 'https://evil/x']) assert.ok(!GROQ_MODEL_RE.test(bad), bad);
  assert.throws(() => createGroqProvider({ model: 'a/b/c' }, { readKey, table: TABLE }), (e) => e.error === 'bad_model');
  assert.equal(createGroqProvider({}, { readKey, table: TABLE }).model, DEFAULT_GROQ_MODEL);
});

test('the pinned table parses, and every row is a tool model with a checked date', () => {
  const t = loadGroqTable();
  assert.ok(t.length >= 3);
  for (const m of t) {
    assert.ok(GROQ_MODEL_RE.test(m.id), m.id);
    assert.equal(typeof m.tools, 'boolean');
    assert.equal(typeof m.vision, 'boolean');
    assert.match(m.checked, /^\d{4}-\d{2}-\d{2}$/);
  }
  assert.ok(t.some((m) => m.id === DEFAULT_GROQ_MODEL && m.tools && m.vision));
  // judge P1-J1: free only for the rows in Groq's rate-limits table (read 2026-12-22); the
  // Enterprise "contact sales" rows and the limited preview are not free.
  assert.deepEqual(t.filter((m) => m.freeTier === true).map((m) => m.id).sort(),
    ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b']);
  for (const id of ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'minimaxai/minimax-m2.7', 'meta-models/muse-spark-open']) {
    assert.equal(t.find((m) => m.id === id)?.freeTier, false, id);
  }
});

test('chat: one tool call, bearer key, redirect error, max_completion_tokens, tool_choice required', async () => {
  const g = fakeGroq([reply(200, TOOL_REPLY)]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b' }, { readKey, fetch: g.fetch, table: TABLE });
  const turn = await p.next({ system: 'sys', history: [{ role: 'user', text: 'hi' }], tools: [{ name: 'done', description: 'd', parameters: { type: 'object', properties: {} } }] });
  assert.deepEqual(turn.call, { name: 'done', args: { say: 'ok' } });
  assert.deepEqual(turn.usage, { inputTokens: 120, outputTokens: 9 });
  const [c] = g.calls;
  assert.equal(c.url, GROQ_CHAT_URL);
  assert.equal(c.init.redirect, 'error');
  assert.equal(c.init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(c.body.model, 'openai/gpt-oss-20b');
  assert.equal(c.body.tool_choice, 'required');
  assert.equal(c.body.parallel_tool_calls, false);
  assert.equal(c.body.max_completion_tokens, 1024);
  assert.equal(p.name, 'groq');
});

test('vision comes from the table, never the network', async () => {
  const g = fakeGroq([]);
  const v = createGroqProvider({ model: 'qwen/qwen3.8-27b' }, { readKey, fetch: g.fetch, table: TABLE });
  assert.deepEqual(await v.visionCaps(), { images: true });
  const n = createGroqProvider({ model: 'openai/gpt-oss-20b' }, { readKey, fetch: g.fetch, table: TABLE });
  assert.deepEqual(await n.visionCaps(), { images: false });
  const u = createGroqProvider({ model: 'some-new-model' }, { readKey, fetch: g.fetch, table: TABLE });
  assert.deepEqual(await u.visionCaps(), { images: false });
  assert.equal(g.calls.length, 0);
});

test('rate-limit headers: Groq duration format, retry-after seconds, missing and malformed values', () => {
  assert.equal(parseDuration('2m59.56s'), 179_560);
  assert.equal(parseDuration('7.66s'), 7660);
  assert.equal(parseDuration('120ms'), 120);
  assert.equal(parseDuration('1h2m'), 3_720_000);
  assert.equal(parseDuration('2'), 2000);
  for (const bad of ['', 'soon', '-1s', '5x', null, undefined, '1'.repeat(40)]) assert.equal(parseDuration(bad), null, String(bad));
  const h = new Headers({
    'x-ratelimit-limit-requests': '14400', 'x-ratelimit-limit-tokens': '18000',
    'x-ratelimit-remaining-requests': '14370', 'x-ratelimit-remaining-tokens': '17997',
    'x-ratelimit-reset-requests': '2m59.56s', 'x-ratelimit-reset-tokens': '7.66s', 'retry-after': '2',
  });
  assert.deepEqual(parseRateHeaders(h), {
    limitRequests: 14400, limitTokens: 18000, remainingRequests: 14370, remainingTokens: 17997,
    resetRequestsMs: 179_560, resetTokensMs: 7660, retryAfterMs: 2000,
  });
  assert.deepEqual(Object.values(parseRateHeaders(new Headers())), [null, null, null, null, null, null, null]);
  assert.equal(parseRateHeaders({ 'x-ratelimit-remaining-tokens': '-5' }).remainingTokens, null);
});

test('limits(): null before the first reply, then the latest headers with their time', async () => {
  const clock = clockAt();
  const g = fakeGroq([reply(200, TOOL_REPLY, { 'x-ratelimit-remaining-tokens': '5000', 'x-ratelimit-reset-tokens': '3s' })]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b' }, { readKey, fetch: g.fetch, clock, table: TABLE });
  assert.equal(p.limits(), null);
  await p.next({ history: [], tools: [] });
  const l = p.limits();
  assert.equal(l.remainingTokens, 5000);
  assert.equal(l.resetTokensMs, 3000);
  assert.equal(l.at, clock.t);
});

test('429 with retry-after: one wait, one retry', async () => {
  const slept = [];
  const g = fakeGroq([reply(429, null, { 'retry-after': '3' }), reply(200, TOOL_REPLY)]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b' }, {
    readKey, fetch: g.fetch, table: TABLE, sleep: async (ms) => { slept.push(ms); },
  });
  const turn = await p.next({ history: [], tools: [] });
  assert.equal(turn.call.name, 'done');
  assert.deepEqual(slept, [3000]);
  assert.equal(g.calls.length, 2);
});

test('429 twice, a retry-after over 20 s, none at all, or past the run budget: PROVIDER rate_limited (paid plan limits)', async () => {
  const cases = [
    { queue: [reply(429, null, { 'retry-after': '1' }), reply(429, null, { 'retry-after': '1' })], calls: 2, slept: [1000] },
    { queue: [reply(429, null, { 'retry-after': String(RETRY_MAX_MS / 1000 + 1) })], calls: 1, slept: [] },
    { queue: [reply(429, null, {})], calls: 1, slept: [] },
    { queue: [reply(429, null, { 'retry-after': '5' })], calls: 1, slept: [], budget: 4000 },
  ];
  for (const c of cases) {
    const slept = [];
    const g = fakeGroq(c.queue);
    const p = createGroqProvider({ model: 'openai/gpt-oss-20b', dataTier: 'paid' }, {
      readKey, fetch: g.fetch, table: TABLE, sleep: async (ms) => { slept.push(ms); },
      ...(c.budget ? { budgetLeftMs: () => c.budget } : {}),
    });
    await assert.rejects(p.next({ history: [], tools: [] }), (e) => e instanceof ProviderError && e.code === 'PROVIDER' && e.error === 'rate_limited');
    assert.equal(g.calls.length, c.calls);
    assert.deepEqual(slept, c.slept);
  }
});

test('pacing: waits for the token reset when short and the reset is near; not when far, or past the budget (paid plan limits)', async () => {
  const short = { 'x-ratelimit-remaining-tokens': '10', 'x-ratelimit-reset-tokens': '4s' };
  // near reset: waits the rest of it
  {
    const clock = clockAt();
    const slept = [];
    const g = fakeGroq([reply(200, TOOL_REPLY, short), reply(200, TOOL_REPLY)]);
    const p = createGroqProvider({ model: 'openai/gpt-oss-20b', dataTier: 'paid' }, { readKey, fetch: g.fetch, clock, table: TABLE, sleep: async (ms) => { slept.push(ms); } });
    await p.next({ history: [], tools: [] });
    clock.t += 1000;
    await p.next({ history: [], tools: [] });
    assert.deepEqual(slept, [3000]);
  }
  // reset already passed: no wait
  {
    const clock = clockAt();
    const slept = [];
    const g = fakeGroq([reply(200, TOOL_REPLY, short), reply(200, TOOL_REPLY)]);
    const p = createGroqProvider({ model: 'openai/gpt-oss-20b', dataTier: 'paid' }, { readKey, fetch: g.fetch, clock, table: TABLE, sleep: async (ms) => { slept.push(ms); } });
    await p.next({ history: [], tools: [] });
    clock.t += 5000;
    await p.next({ history: [], tools: [] });
    assert.deepEqual(slept, []);
  }
  // reset more than PACE_MAX_MS away, or past the run budget: send anyway
  for (const [hdr, budget] of [[{ ...short, 'x-ratelimit-reset-tokens': `${PACE_MAX_MS / 1000 + 5}s` }, Infinity], [short, 1000]]) {
    const slept = [];
    const g = fakeGroq([reply(200, TOOL_REPLY, hdr), reply(200, TOOL_REPLY)]);
    const p = createGroqProvider({ model: 'openai/gpt-oss-20b', dataTier: 'paid' }, {
      readKey, fetch: g.fetch, clock: clockAt(), table: TABLE, budgetLeftMs: () => budget, sleep: async (ms) => { slept.push(ms); },
    });
    await p.next({ history: [], tools: [] });
    await p.next({ history: [], tools: [] });
    assert.deepEqual(slept, []);
    assert.equal(g.calls.length, 2);
  }
  // enough tokens left: no wait
  {
    const slept = [];
    const g = fakeGroq([reply(200, TOOL_REPLY, { 'x-ratelimit-remaining-tokens': '100000', 'x-ratelimit-reset-tokens': '4s' }), reply(200, TOOL_REPLY)]);
    const p = createGroqProvider({ model: 'openai/gpt-oss-20b', dataTier: 'paid' }, { readKey, fetch: g.fetch, clock: clockAt(), table: TABLE, sleep: async (ms) => { slept.push(ms); } });
    await p.next({ history: [], tools: [] });
    await p.next({ history: [], tools: [] });
    assert.deepEqual(slept, []);
  }
});

test('a stop during a pacing wait aborts the request (real sleep, real AbortSignal)', async () => {
  const clock = clockAt();
  const g = fakeGroq([reply(200, TOOL_REPLY, { 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '9s' })]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b' }, { readKey, fetch: g.fetch, clock, table: TABLE });
  await p.next({ history: [], tools: [] });
  const ac = new AbortController();
  const pending = p.next({ history: [], tools: [], signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(pending, (e) => e instanceof ProviderError && e.error === 'aborted');
  assert.equal(g.calls.length, 1);
});

test('judge P1-J2: a pacing wait plus a 429 wait do not eat the retry\'s time limit (real timers, real AbortSignal.timeout)', async () => {
  // The judge's case, scaled down: tokens run out with a near reset, the next call is a 429 with a
  // retry-after, the retry then succeeds. Waits plus attempts are longer than one attempt's limit.
  const delayed = (ms, r) => (url, init) => new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(r), ms);
    init.signal?.addEventListener('abort', () => { clearTimeout(t); reject(init.signal.reason); }, { once: true });
  });
  const g = fakeGroq([
    reply(200, TOOL_REPLY, { 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '0.25s' }),
    delayed(20, reply(429, null, { 'retry-after': '0.25' })),
    delayed(100, reply(200, TOOL_REPLY)),
  ]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b' }, { readKey, fetch: g.fetch, table: TABLE, attemptTimeoutMs: 300 });
  await p.next({ history: [], tools: [] });
  const t0 = Date.now();
  const turn = await p.next({ history: [], tools: [] });
  const took = Date.now() - t0;
  assert.equal(turn.call.name, 'done');
  assert.equal(g.calls.length, 3);
  assert.ok(took > 300, `the whole turn (${took} ms) outlasted one attempt's limit and still finished`);
});

test('judge P1-J2: each attempt still has its own time limit; a hung attempt is PROVIDER timeout', async () => {
  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  });
  const g = fakeGroq([hang]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b' }, { readKey, fetch: g.fetch, table: TABLE, attemptTimeoutMs: 80 });
  await assert.rejects(p.next({ history: [], tools: [] }), (e) => e instanceof ProviderError && e.error === 'timeout');
});

test('judge P1-J2: a deadline reached during a rate-limit wait is rate_limited, not timeout', async () => {
  const g = fakeGroq([reply(429, null, { 'retry-after': '5' })]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b' }, { readKey, fetch: g.fetch, table: TABLE });
  await assert.rejects(p.next({ history: [], tools: [], signal: AbortSignal.timeout(60) }),
    (e) => e instanceof ProviderError && e.code === 'PROVIDER' && e.error === 'rate_limited');
  assert.equal(g.calls.length, 1);
});

test('judge P1-J8: rows with reasoningEffort send reasoning_effort; others do not', async () => {
  const table = [...TABLE, { id: 'openai/gpt-oss-120b', tools: true, vision: false, freeTier: true, reasoningEffort: 'low' },
    { id: 'odd/model', tools: true, vision: false, reasoningEffort: 'none' }];
  for (const [model, want] of [['openai/gpt-oss-120b', 'low'], ['qwen/qwen3.8-27b', undefined], ['odd/model', undefined]]) {
    const g = fakeGroq([reply(200, TOOL_REPLY)]);
    await createGroqProvider({ model }, { readKey, fetch: g.fetch, table }).next({ history: [], tools: [] });
    assert.equal(g.calls[0].body.reasoning_effort, want, model);
    assert.equal(g.calls[0].body.max_completion_tokens, 1024, model);
  }
  // the pinned table: both gpt-oss rows reason low
  for (const id of ['openai/gpt-oss-20b', 'openai/gpt-oss-120b']) {
    assert.equal(loadGroqTable().find((m) => m.id === id)?.reasoningEffort, 'low', id);
  }
});

test('estimateTokens counts an inline image as a fixed number of tokens, not its base64 length', () => {
  const img = `data:image/png;base64,${'A'.repeat(400_000)}`;
  const body = JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: img } }] }], max_completion_tokens: 1024 });
  const est = estimateTokens(body, 2048);
  assert.ok(est > 2048 + 1024 && est < 2048 + 1024 + 200, String(est));
});

test('check(): key accepted and the model on the live list; an unlisted model is bad_model', async () => {
  const list = { data: [{ id: 'openai/gpt-oss-20b', context_window: 131072 }, { id: 'retired-x', active: false }] };
  const g = fakeGroq([reply(200, list)]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b' }, { readKey, fetch: g.fetch, table: TABLE, clock: clockAt() });
  assert.equal(await p.check(), 'ready');
  assert.equal(g.calls[0].url, GROQ_MODELS_URL);
  assert.equal(g.calls[0].init.redirect, 'error');
  const g2 = fakeGroq([reply(200, list)]);
  const p2 = createGroqProvider({ model: 'retired-x' }, { readKey, fetch: g2.fetch, table: TABLE, clock: clockAt() });
  assert.equal(await p2.check(), 'error');
});

test('groqModels: live list joined with the table; unknown models are not checked; inactive ones dropped', async () => {
  const list = { data: [
    { id: 'qwen/qwen3.8-27b', context_window: 131072 },
    { id: 'brand-new-model', context_window: 8192 },
    { id: 'openai/gpt-oss-20b', active: false },
    { id: '../etc', context_window: 1 },
  ] };
  const g = fakeGroq([reply(200, list)]);
  const out = await groqModels({ fetch: g.fetch, readKey, table: TABLE });
  assert.deepEqual(out, [
    { id: 'qwen/qwen3.8-27b', tools: true, vision: true, freeTier: true, contextWindow: 131072, checked: true },
    { id: 'brand-new-model', tools: null, vision: null, freeTier: false, contextWindow: 8192, checked: false },
  ]);
  assert.equal(g.calls[0].init.headers.authorization, `Bearer ${KEY}`);
  await assert.rejects(groqModels({ fetch: g.fetch, readKey: async () => ({ state: 'no_key' }), table: TABLE }), (e) => e.error === 'no_key');
});

test('errors never carry the key or a reply body', async () => {
  const g = fakeGroq([reply(500, null)]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b' }, { readKey, fetch: g.fetch, table: TABLE });
  const e = await p.next({ history: [], tools: [] }).catch((x) => x);
  assert.equal(e.error, 500);
  assert.ok(!JSON.stringify(e).includes(KEY) && !String(e.message).includes(KEY));
});

// ---------------------------------------------------------------- final judge F2 (2026-12-22)
// Groq's free rows: 8K tokens and 10 requests a minute, 100 a day (console.groq.com/docs/rate-limits).

test('F2: free plan waits up to a full minute for the token reset and tells the bar; paid keeps 10 s', async () => {
  assert.equal(FREE_PACE_MAX_MS, 60_000);
  assert.equal(FREE_RETRY_MAX_MS, 60_000);
  const short = { 'x-ratelimit-remaining-tokens': '10', 'x-ratelimit-reset-tokens': '45s' };
  for (const [tier, expectSlept] of [['free', [45_000]], [undefined, [45_000]], ['paid', []]]) {
    const slept = [];
    const heard = [];
    const g = fakeGroq([reply(200, TOOL_REPLY, short), reply(200, TOOL_REPLY)]);
    const p = createGroqProvider({ model: 'openai/gpt-oss-20b', ...(tier ? { dataTier: tier } : {}) },
      { readKey, fetch: g.fetch, clock: clockAt(), table: TABLE, sleep: async (ms) => { slept.push(ms); } });
    await p.next({ history: [], tools: [] });
    await p.next({ history: [], tools: [], onWait: (ms) => heard.push(ms) });
    assert.deepEqual(slept, expectSlept, String(tier));
    assert.deepEqual(heard, expectSlept, String(tier));
    assert.equal(g.calls.length, 2);
  }
});

test('F2: free plan honours a retry-after up to 60 s once; short waits are not announced', async () => {
  const slept = [];
  const heard = [];
  const g = fakeGroq([reply(429, null, { 'retry-after': '50' }), reply(200, TOOL_REPLY)]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b', dataTier: 'free' },
    { readKey, fetch: g.fetch, clock: clockAt(), table: TABLE, sleep: async (ms) => { slept.push(ms); } });
  assert.equal((await p.next({ history: [], tools: [], onWait: (ms) => heard.push(ms) })).call.name, 'done');
  assert.deepEqual(slept, [50_000]);
  assert.deepEqual(heard, [50_000]);
  // over a minute: still busy
  const g2 = fakeGroq([reply(429, null, { 'retry-after': '61' })]);
  const p2 = createGroqProvider({ model: 'openai/gpt-oss-20b', dataTier: 'free' },
    { readKey, fetch: g2.fetch, clock: clockAt(), table: TABLE, sleep: async () => {} });
  await assert.rejects(p2.next({ history: [], tools: [] }), (e) => e.error === 'rate_limited');
  // a one-second wait is not worth a line
  const heard3 = [];
  const g3 = fakeGroq([reply(429, null, { 'retry-after': '1' }), reply(200, TOOL_REPLY)]);
  const p3 = createGroqProvider({ model: 'openai/gpt-oss-20b', dataTier: 'free' },
    { readKey, fetch: g3.fetch, clock: clockAt(), table: TABLE, sleep: async () => {} });
  await p3.next({ history: [], tools: [], onWait: (ms) => heard3.push(ms) });
  assert.ok(1000 < WAIT_NOTICE_MS);
  assert.deepEqual(heard3, []);
});

test('F2: HTTP 413 is too_large (not the generic error), and a request over the per-minute limit is not sent', async () => {
  const g = fakeGroq([reply(413, null)]);
  const p = createGroqProvider({ model: 'openai/gpt-oss-20b', dataTier: 'free' }, { readKey, fetch: g.fetch, clock: clockAt(), table: TABLE });
  await assert.rejects(p.next({ history: [], tools: [] }), (e) => e.code === 'PROVIDER' && e.error === 'too_large');
  // the first reply says the minute holds 2,000 tokens; the next request needs more (1,024 completion + text)
  const g2 = fakeGroq([reply(200, TOOL_REPLY, { 'x-ratelimit-limit-tokens': '2000', 'x-ratelimit-remaining-tokens': '1990' })]);
  const p2 = createGroqProvider({ model: 'openai/gpt-oss-20b', dataTier: 'free' }, { readKey, fetch: g2.fetch, clock: clockAt(), table: TABLE });
  await p2.next({ history: [], tools: [] });
  await assert.rejects(p2.next({ history: [{ role: 'user', text: 'x'.repeat(8000) }], tools: [] }), (e) => e.error === 'too_large');
  assert.equal(g2.calls.length, 1);
});
