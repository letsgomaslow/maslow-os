// H26/H27: claude-api and openai-api brains (API keys; public and staff use).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createClaudeApiProvider, toMessages, parseMessage, MESSAGES_URL, ANTHROPIC_VERSION } from '../lib/providers/claude-api.mjs';
import { createOpenAiApiProvider, OPENAI_CHAT_URL } from '../lib/providers/openai-api.mjs';
import { createProvider } from '../lib/providers/index.mjs';

const KEY = 'sk-SECRET-KEY-0123456789';
const readKey = async () => ({ state: 'ready', key: KEY });
const json = (obj, status = 200) => ({ ok: status < 300, status, text: async () => JSON.stringify(obj) });
const leaks = (e) => JSON.stringify(e).includes(KEY) || String(e?.message).includes(KEY) || e?.cause !== undefined;
const decls = [{ name: 'click', description: 'Tap', parameters: { type: 'object', properties: { i: { type: 'integer' } }, required: ['i'] } }];

// ---------------------------------------------------------------- claude-api

test('claude-api: fixed host, redirect:error, x-api-key header, one tool at a time', async () => {
  const seen = [];
  const p = createClaudeApiProvider({ model: 'claude-haiku-5-5' }, {
    readKey,
    fetch: async (url, init) => {
      seen.push({ url, init });
      return json({ content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'toolu_1', name: 'click', input: { i: 2, say: 'x' } }], stop_reason: 'tool_use', usage: { input_tokens: 50, output_tokens: 7 } });
    },
  });
  const turn = await p.next({ system: 'sys', history: [{ role: 'user', text: 'goal' }], tools: decls });
  assert.deepEqual(turn.call, { name: 'click', args: { i: 2, say: 'x' } });
  assert.deepEqual(turn.usage, { inputTokens: 50, outputTokens: 7 });
  const { url, init } = seen[0];
  assert.equal(url, MESSAGES_URL);
  assert.equal(new URL(url).host, 'api.anthropic.com');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers['x-api-key'], KEY);
  assert.equal(init.headers['anthropic-version'], ANTHROPIC_VERSION);
  const body = JSON.parse(init.body);
  assert.deepEqual(body.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
  assert.equal(body.system, 'sys');
  assert.deepEqual(body.tools[0].input_schema, decls[0].parameters);
  assert.equal(body.temperature, undefined);
  assert.doesNotMatch(init.body, new RegExp(KEY));
});

test('claude-api: redirect refused / HTTP error → reason only, key absent', async () => {
  const p = createClaudeApiProvider({}, { readKey, fetch: async () => { throw Object.assign(new TypeError(`redirect ${KEY}`), { cause: KEY }); } });
  await assert.rejects(p.next({ history: [], tools: [] }), (e) => e.error === 'TypeError' && !leaks(e));
  const q = createClaudeApiProvider({}, { readKey, fetch: async () => ({ ok: false, status: 403, text: async () => KEY }) });
  await assert.rejects(q.next({ history: [], tools: [] }), (e) => e.error === 403 && !leaks(e));
  assert.throws(() => createClaudeApiProvider({ model: 'Claude/../x' }, { readKey }), (e) => e.error === 'bad_model');
});

test('claude-api: tool_use/tool_result pairing; results lead their user turn; first turn is user', () => {
  const call = { name: 'click', args: { i: 1 } };
  const msgs = toMessages([
    { role: 'assistant', call },
    { role: 'tool', name: 'click', result: { ok: true } },
    { role: 'user', text: 'obs' },
  ]);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user']);
  const use = msgs[1].content[0];
  assert.equal(use.type, 'tool_use');
  assert.deepEqual(msgs[2].content.map((b) => b.type), ['tool_result', 'text']);
  assert.equal(msgs[2].content[0].tool_use_id, use.id);
});

test('claude-api: refusal → safety; text only → stop with no call', () => {
  assert.equal(parseMessage({ stop_reason: 'refusal', content: [] }).finish, 'safety');
  const t = parseMessage({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'hm' }] });
  assert.equal(t.call, null);
  assert.equal(t.finish, 'stop');
});

// ---------------------------------------------------------------- openai-api

test('openai-api: fixed host, redirect:error, bearer, required single tool call, store:false', async () => {
  const seen = [];
  const p = createOpenAiApiProvider({ model: 'gpt-6-luna' }, {
    readKey,
    fetch: async (url, init) => {
      seen.push({ url, init });
      return json({ choices: [{ message: { tool_calls: [{ function: { name: 'done', arguments: '{"say":"ok"}' } }] } }] });
    },
  });
  assert.equal((await p.next({ system: 's', history: [], tools: decls })).call.name, 'done');
  const { url, init } = seen[0];
  assert.equal(url, OPENAI_CHAT_URL);
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.authorization, `Bearer ${KEY}`);
  const body = JSON.parse(init.body);
  assert.equal(body.tool_choice, 'required');
  assert.equal(body.parallel_tool_calls, false);
  assert.equal(body.store, false);
  const e = await createOpenAiApiProvider({}, { readKey, fetch: async () => { throw new TypeError(KEY); } }).next({}).catch((x) => x);
  assert.equal(leaks(e), false);
  assert.throws(() => createOpenAiApiProvider({ model: 'gpt/../../x' }, { readKey }), (x) => x.error === 'bad_model');
});

test('index: API brains read their own keyring account and are allowed in public', async () => {
  for (const [name, account, model] of [['claude-api', 'anthropic', 'claude-haiku-5-5'], ['openai-api', 'openai', 'gpt-6-luna']]) {
    const asked = [];
    const keyring = { readKey: async (w) => { asked.push(w); return { state: 'no_key' }; } };
    const p = createProvider({ name, model }, { keyring, fetch: async () => assert.fail('fetched') });
    await assert.rejects(p.next({ history: [], tools: [] }), (e) => e.error === 'no_key');
    assert.deepEqual(asked, [{ account }]);
    assert.equal(await p.check(), 'no_key');
  }
});
