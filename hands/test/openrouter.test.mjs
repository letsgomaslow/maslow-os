// H26/H27: OpenRouter brain, plus the shared Chat Completions and HTTP helpers.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createOpenRouterProvider, validModelId, modelListed, modelReasoning, reasoningField,
  OPENROUTER_CHAT_URL, OPENROUTER_KEY_URL, PROVIDER_GUARD, MAX_TOKENS,
} from '../lib/providers/openrouter.mjs';
import { probeOpenRouter } from '../lib/providers/probe.mjs';
import { toChatMessages, parseChatResponse, MAX_REASONING_CHARS } from '../lib/providers/openai-compat.mjs';
import { pairToolCalls } from '../lib/providers/http.mjs';
import { createProvider } from '../lib/providers/index.mjs';
import { TOOL_DECLS } from '../lib/agent/tools.mjs';

const KEY = 'sk-or-v1-SECRETSECRETSECRET';
const readKey = async () => ({ state: 'ready', key: KEY });
const json = (obj, status = 200) => ({ ok: status < 300, status, text: async () => JSON.stringify(obj) });
const toolReply = (name, args) => json({
  choices: [{ message: { content: null, tool_calls: [{ id: 'x', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 120, completion_tokens: 9 },
});
const leaks = (e) => JSON.stringify(e).includes(KEY) || String(e?.message).includes(KEY) || String(e?.stack).includes(KEY) || e?.cause !== undefined;

test('model ids: vendor/model[:variant], no :free, no URLs', () => {
  assert.equal(validModelId('anthropic/claude-haiku-5.5'), true);
  assert.equal(validModelId('openai/gpt-6-luna:nitro'), true);
  for (const bad of ['claude-haiku', 'anthropic/claude:free', '../x/y', 'https://evil/x', 'A/B', '', null]) {
    assert.equal(validModelId(bad), false, String(bad));
  }
  assert.throws(() => createOpenRouterProvider({ model: 'evil.example/x?y' }, { readKey }), (e) => e.error === 'bad_model');
  assert.throws(() => createOpenRouterProvider({ model: 'meta/llama:free' }, { readKey }), (e) => e.error === 'bad_model');
});

test('request: fixed host, redirect:error, bearer key only in the header, privacy guard and one forced tool call', async () => {
  const seen = [];
  const p = createOpenRouterProvider({ model: 'anthropic/claude-haiku-5.5' }, {
    readKey, fetch: async (url, init) => { seen.push({ url, init }); return toolReply('click', { i: 3, say: 'Tap' }); },
  });
  const turn = await p.next({ system: 'sys', history: [{ role: 'user', text: 'goal' }], tools: TOOL_DECLS });
  assert.deepEqual(turn.call, { name: 'click', args: { i: 3, say: 'Tap' } });
  assert.equal(turn.finish, 'tool');
  assert.deepEqual(turn.usage, { inputTokens: 120, outputTokens: 9 });
  const { url, init } = seen[0];
  assert.equal(url, OPENROUTER_CHAT_URL);
  assert.equal(new URL(url).host, 'openrouter.ai');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.authorization, `Bearer ${KEY}`);
  const body = JSON.parse(init.body);
  assert.doesNotMatch(init.body, new RegExp(KEY));
  assert.deepEqual(body.provider, { ...PROVIDER_GUARD });
  assert.equal(body.provider.data_collection, 'deny');
  assert.equal(body.provider.zdr, true);
  // NYC 2026-12-23: ZDR + require_parameters endpoints reject "required" and parallel_tool_calls (404).
  assert.equal(body.tool_choice, 'auto');
  assert.equal('parallel_tool_calls' in body, false);
  assert.equal(body.model, 'anthropic/claude-haiku-5.5');
  assert.equal(body.tools.length, TOOL_DECLS.length);
  assert.equal(body.tools[0].type, 'function');
  assert.deepEqual(body.messages[0], { role: 'system', content: 'sys' });
});

test('a redirect is refused and the error carries no key, URL or cause', async () => {
  const p = createOpenRouterProvider({}, {
    readKey,
    fetch: async (url, init) => {
      assert.equal(init.redirect, 'error');
      // What undici throws for redirect:"error"; the message here even holds the key.
      throw Object.assign(new TypeError(`fetch failed ${url} Bearer ${KEY}`), { cause: new Error('redirect') });
    },
  });
  await assert.rejects(p.next({ history: [], tools: [] }), (e) => {
    assert.equal(e.code, 'PROVIDER');
    assert.equal(e.error, 'TypeError');
    assert.equal(leaks(e), false);
    return true;
  });
});

test('HTTP errors keep only the status; the body (which may echo the request) is never read', async () => {
  let bodyRead = false;
  const p = createOpenRouterProvider({}, {
    readKey,
    fetch: async () => ({ ok: false, status: 401, text: async () => { bodyRead = true; return KEY; } }),
  });
  await assert.rejects(p.next({ history: [], tools: [] }), (e) => e.error === 401 && !leaks(e));
  assert.equal(bodyRead, false);
});

test('OpenRouter always asks with tool_choice "auto" (a 400 is not retried into a different choice)', async () => {
  const choices = [];
  let n = 0;
  const p = createOpenRouterProvider({}, {
    readKey,
    fetch: async (url, init) => {
      choices.push(JSON.parse(init.body).tool_choice);
      n += 1;
      return toolReply('done', { say: 'ok' });
    },
  });
  assert.equal((await p.next({ history: [], tools: [] })).call.name, 'done');
  await p.next({ history: [], tools: [] });
  assert.deepEqual(choices, ['auto', 'auto']);
});

test('key: read lazily, once per run, dropped by close(); keyring states pass through', async () => {
  let reads = 0;
  const p = createOpenRouterProvider({}, { readKey: async () => { reads += 1; return { state: 'ready', key: KEY }; }, fetch: async () => toolReply('done', { say: 'x' }) });
  assert.equal(reads, 0);
  await p.next({ history: [], tools: [] });
  await p.next({ history: [], tools: [] });
  assert.equal(reads, 1);
  await p.close();
  await p.next({ history: [], tools: [] });
  assert.equal(reads, 2);

  const locked = createOpenRouterProvider({}, { readKey: async () => ({ state: 'keyring_locked' }), fetch: async () => assert.fail('fetched') });
  await assert.rejects(locked.next({ history: [], tools: [] }), (e) => e.error === 'keyring_locked');
  assert.equal(await locked.check(), 'keyring_locked');
});

test('check(): key accepted and model listed; at most once per 30 s', async () => {
  let now = Date.parse("2026-12-21T12:00:00Z");
  const urls = [];
  const list = { data: [{ id: 'anthropic/claude-haiku-5.5' }, { id: 'old/model', expiration_date: '2020-01-01' }] };
  const fetch = async (url) => { urls.push(url); return url === OPENROUTER_KEY_URL ? json({ data: {} }) : json(list); };
  const p = createOpenRouterProvider({}, { readKey, fetch, clock: { now: () => now } });
  assert.equal(await p.check(), 'ready');
  assert.equal(await p.check(), 'ready');
  assert.equal(urls.length, 2);
  now += 31_000;
  await p.check();
  assert.equal(urls.length, 4);
  assert.ok(urls.every((u) => new URL(u).host === 'openrouter.ai'));

  const gone = createOpenRouterProvider({ model: 'old/model' }, { readKey, fetch, clock: { now: () => now } });
  assert.equal(await gone.check(), 'error');
  assert.equal(modelListed(list, 'old/model', Date.now()), false);
  assert.equal(modelListed(list, 'nope/x', Date.now()), false);
});

test('index: openrouter is built, public, and reads account openrouter', async () => {
  const asked = [];
  const keyring = { readKey: async (w) => { asked.push(w); return { state: 'ready', key: KEY }; } };
  const p = createProvider({ name: 'openrouter', model: 'anthropic/claude-haiku-5.5', dataTier: 'paid' }, { keyring, fetch: async () => toolReply('done', { say: 'x' }) });
  await p.next({ history: [], tools: [] });
  assert.deepEqual(asked, [{ account: 'openrouter' }]);
});

test('history pairing: every call gets a result, orphans become text', () => {
  const call = { name: 'click', args: { i: 1, say: 's' } };
  const h = [
    { role: 'user', text: 'goal' },
    { role: 'assistant', call },
    { role: 'tool', name: 'click', result: { ok: true } },
    { role: 'user', text: 'obs' },
    { role: 'assistant', call: { name: 'scroll', args: { dir: 'down', say: 's' } } },
    { role: 'user', text: 'obs2' },
    { role: 'tool', name: 'x', result: 1 },
  ];
  const m = toChatMessages('sys', h);
  assert.deepEqual(m.map((x) => x.role), ['system', 'user', 'assistant', 'tool', 'user', 'assistant', 'tool', 'user', 'user']);
  assert.equal(m[2].tool_calls[0].id, m[3].tool_call_id);
  assert.equal(m[5].tool_calls[0].id, m[6].tool_call_id);
  assert.match(m[6].content, /no result/);
  assert.match(m[8].content, /^Result of x/);
  assert.equal(pairToolCalls([]).length, 0);
});

test('parse: bad JSON arguments → no call; text-only → stop; content_filter → safety', () => {
  const bad = parseChatResponse({ choices: [{ message: { tool_calls: [{ function: { name: 'click', arguments: '{oops' } }] } }] });
  assert.equal(bad.call, null);
  assert.equal(bad.finish, 'error');
  assert.equal(parseChatResponse({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }] }).finish, 'stop');
  assert.equal(parseChatResponse({ choices: [{ message: {}, finish_reason: 'content_filter' }] }).finish, 'safety');
  assert.deepEqual(parseChatResponse({}).usage, { inputTokens: 0, outputTokens: 0 });
});

test('probeOpenRouter (Hub Check of one model): one guarded chat request with only ping; errors propagate', async () => {
  const seen = [];
  const r = await probeOpenRouter({ model: 'openai/gpt-6-luna' }, {
    readKey, fetch: async (url, init) => { seen.push({ url, init }); return toolReply('ping', {}); },
  });
  assert.deepEqual(r, { model: 'openai/gpt-6-luna', tools: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, OPENROUTER_CHAT_URL);
  const body = JSON.parse(seen[0].init.body);
  assert.deepEqual(body.provider, { ...PROVIDER_GUARD });
  assert.deepEqual(body.tools.map((t) => t.function.name), ['ping']);
  assert.equal(body.max_tokens, MAX_TOKENS);
  assert.deepEqual(await probeOpenRouter({ model: 'openai/gpt-6-luna' }, { readKey, fetch: async () => json({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }] }) }),
    { model: 'openai/gpt-6-luna', tools: false });
  // no request for a refused id or a missing key
  const none = async () => assert.fail('fetched');
  for (const model of [undefined, 'meta/llama:free', 'https://evil/x']) {
    await assert.rejects(probeOpenRouter({ model }, { readKey, fetch: none }), (e) => e.error === 'bad_model');
  }
  await assert.rejects(probeOpenRouter({ model: 'openai/gpt-6-luna' }, { readKey: async () => ({ state: 'no_key' }), fetch: none }),
    (e) => e.error === 'no_key');
  await assert.rejects(probeOpenRouter({ model: 'openai/gpt-6-luna' }, { readKey, fetch: async () => json({}, 429) }),
    (e) => e.code === 'PROVIDER' && !leaks(e));
});

test('bin/hands-recipes: probe --provider openrouter parses', async () => {
  const { parseArgs } = await import('../bin/hands-recipes');
  const o = parseArgs(['probe', '--provider', 'openrouter', '--model', 'openai/gpt-6-luna']);
  assert.deepEqual([o.cmd, o.provider, o.model], ['probe', 'openrouter', 'openai/gpt-6-luna']);
});

// HUB-PLAN-2026-12-24 Phase 3 (m1): reasoning_details kept per call and sent back to the same model.
const DETAILS = [{ type: 'reasoning.encrypted', data: 'OPAQUE-SIG', id: 'r1', format: 'google-gemini-v1', index: 0 }];
const reasoningReply = (name, args, details = DETAILS, id = 'x') => json({
  choices: [{ message: { content: null, reasoning_details: details,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 50, completion_tokens: 30 },
});

test('reasoning_details: kept as turn.reasoning and echoed unchanged on the next request', async () => {
  const bodies = [];
  const model = 'google/gemini-3.8-flash';
  const p = createOpenRouterProvider({ model }, {
    readKey, fetch: async (url, init) => { bodies.push(JSON.parse(init.body)); return reasoningReply('click', { i: 1, say: 'Tap' }); },
  });
  const t1 = await p.next({ system: 's', history: [{ role: 'user', text: 'goal' }], tools: TOOL_DECLS });
  assert.deepEqual(t1.reasoning, { model, details: DETAILS, callId: 'x' });
  assert.equal(JSON.stringify(t1.call).includes('OPAQUE'), false);
  // the loop's history item for that call
  const history = [{ role: 'user', text: 'goal' }, { role: 'assistant', call: t1.call, reasoning: t1.reasoning },
    { role: 'tool', name: 'click', result: { ok: true } }, { role: 'user', text: 'obs' }];
  await p.next({ system: 's', history, tools: TOOL_DECLS });
  const asst = bodies[1].messages.find((m) => m.role === 'assistant');
  assert.deepEqual(asst.reasoning_details, DETAILS);
  assert.equal(asst.tool_calls[0].function.name, 'click');
  assert.equal(bodies[0].messages.some((m) => 'reasoning_details' in m), false);
});

test('reasoning_details: the echo reuses the reply\'s own tool call id for the call and its result', async () => {
  const bodies = [];
  const model = 'google/gemini-3.8-flash';
  const gem = [{ type: 'reasoning.encrypted', data: 'SIG', id: 'tool_abc', format: 'google-gemini-v1', index: 0 }];
  const p = createOpenRouterProvider({ model }, {
    readKey, fetch: async (url, init) => { bodies.push(JSON.parse(init.body)); return reasoningReply('click', { i: 1, say: 'Tap' }, gem, 'tool_abc'); },
  });
  const t1 = await p.next({ system: 's', history: [{ role: 'user', text: 'goal' }], tools: TOOL_DECLS });
  const history = [{ role: 'user', text: 'goal' }, { role: 'assistant', call: t1.call, reasoning: t1.reasoning },
    { role: 'tool', name: 'click', result: { ok: true } }, { role: 'user', text: 'obs' }];
  await p.next({ system: 's', history, tools: TOOL_DECLS });
  const msgs = bodies[1].messages;
  const asst = msgs.find((m) => m.role === 'assistant');
  assert.equal(asst.tool_calls[0].id, 'tool_abc');
  assert.equal(asst.tool_calls[0].id, asst.reasoning_details[0].id);
  assert.equal(msgs.find((m) => m.role === 'tool').tool_call_id, 'tool_abc');
});

test('reasoning_details: calls not echoed keep synthetic ids; a repeated provider id is not reused', () => {
  const r = (model, callId) => ({ model, details: DETAILS, callId });
  const h = [{ role: 'user', text: 'g' },
    { role: 'assistant', call: { name: 'click', args: { i: 1 } }, reasoning: r('a/b', 'id1') },
    { role: 'tool', name: 'click', result: { ok: true } },
    { role: 'assistant', call: { name: 'click', args: { i: 2 } }, reasoning: r('a/b', 'id1') },
    { role: 'tool', name: 'click', result: { ok: true } },
    { role: 'assistant', call: { name: 'click', args: { i: 3 } }, reasoning: r('c/d', 'id3') },
    { role: 'tool', name: 'click', result: { ok: true } },
    { role: 'assistant', call: { name: 'click', args: { i: 4 } }, reasoning: r('a/b', 'bad id') }];
  const ids = (msgs) => msgs.filter((m) => m.role !== 'system' && m.role !== 'user').map((m) => m.tool_calls?.[0].id ?? m.tool_call_id);
  assert.deepEqual(ids(toChatMessages('s', h, { reasoningModel: 'a/b' })),
    ['id1', 'id1', 'call_hands_2', 'call_hands_2', 'call_hands_3', 'call_hands_3', 'call_hands_4', 'call_hands_4']);
  // without echo (other brains, or reasoning off) every id is synthetic, as before
  assert.deepEqual(ids(toChatMessages('s', h)),
    ['call_hands_1', 'call_hands_1', 'call_hands_2', 'call_hands_2', 'call_hands_3', 'call_hands_3', 'call_hands_4', 'call_hands_4']);
});

test('reasoning_details: another model\'s are not sent; bad or huge ones are not kept', () => {
  const other = [{ role: 'user', text: 'g' },
    { role: 'assistant', call: { name: 'done', args: { say: 'x' } }, reasoning: { model: 'openai/gpt-6-luna', details: DETAILS } }];
  assert.equal('reasoning_details' in toChatMessages('s', other, { reasoningModel: 'google/gemini-3.8-flash' })[2], false);
  assert.equal('reasoning_details' in toChatMessages('s', other)[2], false);
  assert.deepEqual(toChatMessages('s', other, { reasoningModel: 'openai/gpt-6-luna' })[2].reasoning_details, DETAILS);

  const parse = (details) => parseChatResponse({ choices: [{ message: { reasoning_details: details,
    tool_calls: [{ function: { name: 'done', arguments: '{"say":"x"}' } }] } }] }, { reasoningModel: 'a/b' });
  assert.deepEqual(parse(DETAILS).reasoning, { model: 'a/b', details: DETAILS }); // reply had no call id
  assert.equal(parse('text').reasoning, undefined);
  assert.equal(parse([]).reasoning, undefined);
  assert.equal(parse(['s']).reasoning, undefined);
  assert.equal(parse([{ type: 'reasoning.text', text: 'x'.repeat(MAX_REASONING_CHARS) }]).reasoning, undefined);
  // without the option (openai-api, groq, local) nothing is kept
  assert.equal(parseChatResponse({ choices: [{ message: { reasoning_details: DETAILS,
    tool_calls: [{ function: { name: 'done', arguments: '{}' } }] } }] }).reasoning, undefined);
});

// m2: max_tokens per model, and a reasoning effort only when set or when the model says it is mandatory.
const listWith = (entry) => ({ data: [{ id: 'anthropic/claude-haiku-5.5' }, entry] });
async function bodyOf(settings, list) {
  let body = null;
  const p = createOpenRouterProvider(settings, {
    readKey,
    fetch: async (url, init) => {
      if (url === OPENROUTER_KEY_URL) return json({ data: {} });
      if (init.method === 'GET') return json(list);
      body = JSON.parse(init.body);
      return toolReply('done', { say: 'ok' });
    },
  });
  if (list) assert.equal(await p.check(), 'ready');
  await p.next({ history: [], tools: [] });
  return body;
}

test('default request is unchanged: max_tokens 1024 and no reasoning field (Haiku on the kiosks)', async () => {
  assert.equal(MAX_TOKENS, 1024);
  const b = await bodyOf({ model: 'anthropic/claude-haiku-5.5' });
  assert.equal(b.max_tokens, 1024);
  assert.equal('reasoning' in b, false);
  // after check() read the model list, an optional-reasoning model still gets nothing
  const listed = await bodyOf({ model: 'anthropic/claude-haiku-5.5' }, listWith({ id: 'x/y', reasoning: { mandatory: true } }));
  assert.equal(listed.max_tokens, 1024);
  assert.equal('reasoning' in listed, false);
});

test('maxTokens and reasoning settings reach the request', async () => {
  const b = await bodyOf({ model: 'google/gemini-3.8-flash', maxTokens: 4096, reasoning: 'medium' });
  assert.equal(b.max_tokens, 4096);
  assert.deepEqual(b.reasoning, { effort: 'medium' });
  assert.deepEqual((await bodyOf({ model: 'google/gemini-3.8-flash', reasoning: 'none' })).reasoning, { effort: 'none' });
  // out of range is ignored here (settings.mjs refuses it first)
  assert.equal((await bodyOf({ model: 'google/gemini-3.8-flash', maxTokens: 10 ** 9 })).max_tokens, 1024);
});

test('mandatory reasoning from the model list: the lowest listed effort, even over "none"', async () => {
  const model = 'google/gemini-3.8-flash';
  const entry = { id: model, supported_parameters: ['tools', 'reasoning'], reasoning: { mandatory: true, supported_efforts: ['high', 'medium'] } };
  assert.deepEqual((await bodyOf({ model }, listWith(entry))).reasoning, { effort: 'medium' });
  assert.deepEqual((await bodyOf({ model, reasoning: 'none' }, listWith(entry))).reasoning, { effort: 'medium' });
  assert.deepEqual((await bodyOf({ model, reasoning: 'low' }, listWith(entry))).reasoning, { effort: 'medium' });
  assert.deepEqual((await bodyOf({ model, reasoning: 'high' }, listWith(entry))).reasoning, { effort: 'high' });
  // a model that does not take `reasoning` never gets it (require_parameters would find no endpoint)
  const noParam = { id: model, supported_parameters: ['tools'] };
  assert.equal('reasoning' in (await bodyOf({ model, reasoning: 'high' }, listWith(noParam))), false);
});

test('modelReasoning and reasoningField', () => {
  assert.equal(modelReasoning({ data: [] }, 'a/b'), null);
  assert.deepEqual(modelReasoning({ data: [{ id: 'a/b' }] }, 'a/b'), { supported: true, mandatory: false, efforts: null });
  assert.deepEqual(modelReasoning({ data: [{ id: 'a/b', supported_efforts: ['low', 3] }] }, 'a/b').efforts, ['low']);
  assert.equal(reasoningField(undefined, null), null);
  assert.equal(reasoningField('bogus', null), null);
  assert.deepEqual(reasoningField(undefined, { supported: true, mandatory: true, efforts: null }), { effort: 'low' });
  assert.equal(reasoningField(undefined, { supported: true, mandatory: true, efforts: ['minimal'] }), null);
});
