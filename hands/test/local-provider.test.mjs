// Wave 3 P1: local brains and probes (design/WAVE3.md §3.2). Fake fetch with
// fixture replies per server kind; no server is contacted.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { localBase, localOrigin, createLocalProvider, LOCAL_KINDS, LOCAL_MODEL_RE, LOCAL_MIN_AVAIL_MB, ollamaRemote, cloudModelName } from '../lib/providers/local.mjs';
import { probeLocal, probeToolCall, PING_TOOL } from '../lib/providers/probe.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const TOOL_REPLY = { choices: [{ message: { tool_calls: [{ function: { name: 'done', arguments: '{"say":"ok"}' } }] } }], usage: { prompt_tokens: 50, completion_tokens: 5 } };

/** A fake server: routes "METHOD path" to a reply; anything else is a connection error. */
function fakeServer(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method ?? 'GET'} ${u.pathname}`;
    calls.push({ url, key, init, body: init.body ? JSON.parse(init.body) : null });
    const r = routes[key];
    if (!r) throw Object.assign(new TypeError('fetch failed'), { name: 'TypeError' });
    return typeof r === 'function' ? r(init) : json(r);
  };
  return { fetch, calls };
}

test('loopback only: 127.0.0.1, [::1], localhost mapped to 127.0.0.1; default ports per kind', () => {
  assert.deepEqual(LOCAL_KINDS, { ollama: 11434, llamacpp: 8080, lmstudio: 1234 });
  assert.equal(localBase({ kind: 'ollama' }), 'http://127.0.0.1:11434/v1');
  assert.equal(localBase({ kind: 'llamacpp' }), 'http://127.0.0.1:8080/v1');
  assert.equal(localBase({ kind: 'lmstudio', port: 4321 }), 'http://127.0.0.1:4321/v1');
  assert.equal(localBase({ kind: 'ollama', host: '::1' }), 'http://[::1]:11434/v1');
  assert.equal(localBase({ kind: 'ollama', host: 'localhost' }), 'http://127.0.0.1:11434/v1');
  assert.equal(LOCAL_MIN_AVAIL_MB, 6144);
});

test('refused: other hosts, bad kinds and ports, reserved local ports', () => {
  const bad = [
    { kind: 'ollama', host: '10.0.0.5' }, { kind: 'ollama', host: 'example.com' }, { kind: 'ollama', host: '0.0.0.0' },
    { kind: 'ollama', host: '127.0.0.2' }, { kind: 'ollama', host: 'localhost.evil.com' }, { kind: 'ollama', host: '' },
    { kind: 'vllm' }, { kind: 'ollama', port: 0 }, { kind: 'ollama', port: 70000 }, { kind: 'ollama', port: 1.5 },
    { kind: 'ollama', port: 8673 }, { kind: 'ollama', port: 3000 }, {}, { kind: '__proto__' },
    // judge P1-J4: inherited names of a plain object are not loopback hosts
    { kind: 'ollama', host: 'constructor' }, { kind: 'ollama', host: '__proto__' }, { kind: 'ollama', host: 'toString' },
    { kind: 'ollama', host: 'hasOwnProperty' }, { kind: 'ollama', host: 'Constructor' },
  ];
  for (const ep of bad) assert.throws(() => localOrigin(ep), (e) => e.error === 'bad_endpoint', JSON.stringify(ep));
  assert.throws(() => createLocalProvider({ model: 'm', endpoint: { kind: 'ollama', host: 'evil.com' } }), (e) => e.error === 'bad_endpoint');
  for (const host of ['constructor', '__proto__']) {
    assert.throws(() => createLocalProvider({ model: 'm', endpoint: { kind: 'ollama', host } }), (e) => e.error === 'bad_endpoint', host);
  }
});

test('model ids: Ollama tags, paths and GGUF names; nothing that could break a URL or a header', () => {
  for (const ok of ['qwen3-vl:8b', 'llama3.2', 'lmstudio-community/Qwen2.5-VL-7B-Instruct-GGUF', 'model.gguf']) assert.ok(LOCAL_MODEL_RE.test(ok), ok);
  for (const bad of ['', ' x', 'x y', 'a\nb', '-lead', 'a?b', 'a#b']) assert.ok(!LOCAL_MODEL_RE.test(bad), bad);
  assert.throws(() => createLocalProvider({ model: '', endpoint: { kind: 'ollama' } }), (e) => e.error === 'bad_model');
});

test('chat goes to the loopback /v1/chat/completions with no key and redirect error', async () => {
  const s = fakeServer({ 'POST /v1/chat/completions': TOOL_REPLY, 'POST /api/show': { capabilities: ['tools'] } });
  const p = createLocalProvider({ name: 'local', model: 'qwen3-vl:8b', endpoint: { kind: 'ollama' } }, { fetch: s.fetch });
  const t = await p.next({ system: 's', history: [{ role: 'user', text: 'hi' }], tools: [PING_TOOL] });
  assert.deepEqual(t.call, { name: 'done', args: { say: 'ok' } });
  // Ollama: /api/show first (is the model on this machine?), then the chat
  assert.deepEqual(s.calls.map((c) => c.key), ['POST /api/show', 'POST /v1/chat/completions']);
  const chat = s.calls[1];
  assert.equal(chat.url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(chat.init.redirect, 'error');
  assert.equal(chat.init.headers.authorization, undefined);
  assert.equal(chat.body.max_tokens, 1024);
  // asked once per provider
  await p.next({ system: 's', history: [{ role: 'user', text: 'hi' }], tools: [PING_TOOL] });
  assert.equal(s.calls.filter((c) => c.key === 'POST /api/show').length, 1);
  assert.equal(p.name, 'local');
});

test('optional bearer token: sent when stored, skipped when there is none, a locked keyring still fails', async () => {
  const s = fakeServer({ 'POST /v1/chat/completions': TOOL_REPLY });
  const withToken = createLocalProvider({ model: 'm', endpoint: { kind: 'lmstudio' } }, { fetch: s.fetch, readKey: async () => ({ state: 'ready', key: 'lm-token' }) });
  await withToken.next({ history: [], tools: [] });
  assert.equal(s.calls[0].init.headers.authorization, 'Bearer lm-token');
  const none = createLocalProvider({ model: 'm', endpoint: { kind: 'lmstudio' } }, { fetch: s.fetch, readKey: async () => ({ state: 'no_key' }) });
  await none.next({ history: [], tools: [] });
  assert.equal(s.calls[1].init.headers.authorization, undefined);
  const locked = createLocalProvider({ model: 'm', endpoint: { kind: 'lmstudio' } }, { fetch: s.fetch, readKey: async () => ({ state: 'keyring_locked' }) });
  await assert.rejects(locked.next({ history: [], tools: [] }), (e) => e.error === 'keyring_locked');
});

test('check(): the model must be listed (Ollama, LM Studio); llama.cpp serves one model whatever its name', async () => {
  const list = { data: [{ id: 'qwen3-vl:8b' }] };
  const s = fakeServer({ 'GET /v1/models': list, 'POST /api/show': { capabilities: ['tools'] } });
  assert.equal(await createLocalProvider({ model: 'qwen3-vl:8b', endpoint: { kind: 'ollama' } }, { fetch: s.fetch }).check(), 'ready');
  assert.equal(await createLocalProvider({ model: 'other', endpoint: { kind: 'ollama' } }, { fetch: s.fetch }).check(), 'error');
  assert.equal(await createLocalProvider({ model: 'anything', endpoint: { kind: 'llamacpp' } }, { fetch: s.fetch }).check(), 'ready');
  const down = fakeServer({});
  assert.equal(await createLocalProvider({ model: 'm', endpoint: { kind: 'ollama' } }, { fetch: down.fetch }).check(), 'error');
});

test('probe Ollama: /api/show capabilities say tools and vision', async () => {
  const s = fakeServer({
    'GET /v1/models': { data: [{ id: 'qwen3-vl:8b' }, { id: 'llama3.2' }] },
    'POST /api/show': (init) => json(JSON.parse(init.body).model === 'qwen3-vl:8b'
      ? { capabilities: ['completion', 'tools', 'vision'] } : { capabilities: ['completion'] }),
  });
  assert.deepEqual(await probeLocal({ kind: 'ollama', model: 'qwen3-vl:8b' }, { fetch: s.fetch }),
    { reachable: true, tools: true, vision: true, models: ['qwen3-vl:8b', 'llama3.2'] });
  assert.deepEqual(await probeLocal({ kind: 'ollama', model: 'llama3.2' }, { fetch: s.fetch }),
    { reachable: true, tools: false, vision: false, models: ['qwen3-vl:8b', 'llama3.2'] });
  assert.equal(s.calls.find((c) => c.key === 'POST /api/show').url, 'http://127.0.0.1:11434/api/show');
  // an old Ollama without `capabilities`: unknown, not false
  const old = fakeServer({ 'GET /v1/models': { data: [] }, 'POST /api/show': { details: {} } });
  assert.deepEqual(await probeLocal({ kind: 'ollama', model: 'x' }, { fetch: old.fetch }), { reachable: true, tools: null, vision: null, models: [] });
});

test('probe LM Studio: type vlm is documented; tools stay null without the (undocumented) capabilities field', async () => {
  // LM Studio's documented /api/v0/models row (lmstudio.ai/docs/developer/rest/endpoints): no capabilities.
  const s = fakeServer({
    'GET /v1/models': { data: [{ id: 'qwen2.5-vl-7b' }] },
    'GET /api/v0/models': { data: [{ id: 'qwen2.5-vl-7b', object: 'model', type: 'vlm', publisher: 'q', arch: 'qwen2_vl',
      compatibility_type: 'gguf', quantization: 'Q4_K_M', state: 'loaded', max_context_length: 32768 }] },
  });
  assert.deepEqual(await probeLocal({ kind: 'lmstudio', model: 'qwen2.5-vl-7b' }, { fetch: s.fetch }),
    { reachable: true, tools: null, vision: true, models: ['qwen2.5-vl-7b'] });
});

test('probe LM Studio: a capabilities list with tool_use is read if a server ever sends one', async () => {
  const s = fakeServer({
    'GET /v1/models': { data: [{ id: 'qwen2.5-vl-7b' }, { id: 'phi' }] },
    'GET /api/v0/models': { data: [{ id: 'qwen2.5-vl-7b', type: 'vlm', capabilities: ['tool_use'] }, { id: 'phi', type: 'llm' }] },
  });
  assert.deepEqual(await probeLocal({ kind: 'lmstudio', model: 'qwen2.5-vl-7b' }, { fetch: s.fetch }),
    { reachable: true, tools: true, vision: true, models: ['qwen2.5-vl-7b', 'phi'] });
  assert.deepEqual(await probeLocal({ kind: 'lmstudio', model: 'phi' }, { fetch: s.fetch }),
    { reachable: true, tools: null, vision: false, models: ['qwen2.5-vl-7b', 'phi'] });
});

test('probe llama.cpp: /props modalities.vision and a chat template that mentions tools', async () => {
  const s = fakeServer({
    'GET /v1/models': { data: [{ id: 'model.gguf' }] },
    'GET /props': { modalities: { vision: true }, chat_template: '{% if tools %}...{% endif %}' },
  });
  assert.deepEqual(await probeLocal({ kind: 'llamacpp', port: 8081 }, { fetch: s.fetch }),
    { reachable: true, tools: true, vision: true, models: ['model.gguf'] });
  assert.equal(s.calls[0].url, 'http://127.0.0.1:8081/v1/models');
  const plain = fakeServer({ 'GET /v1/models': { data: [] }, 'GET /props': { chat_template: 'plain' } });
  assert.deepEqual(await probeLocal({ kind: 'llamacpp' }, { fetch: plain.fetch }), { reachable: true, tools: null, vision: null, models: [] });
});

test('probe keeps the endpoint host: a brain on [::1] is probed on [::1], not 127.0.0.1 (judge P1-J6)', async () => {
  const s = fakeServer({ 'GET /v1/models': { data: [] }, 'POST /api/show': { capabilities: ['tools', 'vision'] } });
  await probeLocal({ kind: 'ollama', host: '::1', model: 'x' }, { fetch: s.fetch });
  assert.deepEqual(s.calls.map((c) => c.url), ['http://[::1]:11434/v1/models', 'http://[::1]:11434/api/show']);
  const v = fakeServer({ 'GET /v1/models': { data: [] }, 'POST /api/show': { capabilities: ['tools', 'vision'] } });
  await createLocalProvider({ model: 'qwen3-vl:8b', endpoint: { kind: 'ollama', host: '[::1]' } }, { fetch: v.fetch }).visionCaps();
  assert.ok(v.calls.length > 0);
  for (const c of v.calls) assert.ok(c.url.startsWith('http://[::1]:11434/'), c.url);
  await assert.rejects(probeLocal({ kind: 'ollama', host: 'constructor' }, { fetch: s.fetch }), (e) => e.error === 'bad_endpoint');
});

test('probe: an unreachable server is reachable:false; a non-loopback endpoint throws before any request', async () => {
  const s = fakeServer({});
  assert.deepEqual(await probeLocal({ kind: 'ollama', model: 'x' }, { fetch: s.fetch }), { reachable: false, tools: null, vision: null, models: [] });
  await assert.rejects(probeLocal({ kind: 'ollama', port: 3000 }, { fetch: s.fetch }), (e) => e.error === 'bad_endpoint');
  assert.equal(s.calls.length, 1);
});

test('vision for a local brain is on only when the server says so', async () => {
  const s = fakeServer({ 'GET /v1/models': { data: [] }, 'POST /api/show': { capabilities: ['tools', 'vision'] } });
  assert.deepEqual(await createLocalProvider({ model: 'qwen3-vl:8b', endpoint: { kind: 'ollama' } }, { fetch: s.fetch }).visionCaps(), { images: true });
  const q = fakeServer({ 'GET /v1/models': { data: [] }, 'POST /api/show': { capabilities: ['tools'] } });
  assert.deepEqual(await createLocalProvider({ model: 'x', endpoint: { kind: 'ollama' } }, { fetch: q.fetch }).visionCaps(), { images: false });
});

test('probeToolCall: true only when the model calls ping; provider errors propagate', async () => {
  assert.equal(await probeToolCall(createScriptedProvider({ calls: [{ name: 'ping', args: {} }] })), true);
  assert.equal(await probeToolCall(createScriptedProvider({ calls: [{ name: 'done', args: { say: 'hi' } }] })), false);
  const s = fakeServer({ 'POST /v1/chat/completions': { choices: [{ message: { content: 'pong' } }] }, 'POST /api/show': {} });
  const p = createLocalProvider({ model: 'm', endpoint: { kind: 'ollama' } }, { fetch: s.fetch });
  assert.equal(await probeToolCall(p), false);
  assert.deepEqual(s.calls.find((c) => c.key === 'POST /v1/chat/completions').body.tools.map((t) => t.function.name), ['ping']);
  const down = createLocalProvider({ model: 'm', endpoint: { kind: 'ollama' } }, { fetch: fakeServer({}).fetch });
  await assert.rejects(probeToolCall(down), (e) => e.code === 'PROVIDER');
});

// ---------------------------------------------------------------- final judge F1 (2026-12-22)
// Ollama's local server can also serve Ollama cloud models (docs.ollama.com/cloud), whose
// prompts go to ollama.com. Those are never a local brain.

test('F1: Ollama cloud model names are refused before any request', () => {
  for (const m of ['gpt-oss:120b-cloud', 'qwen3-coder:480b-cloud', 'glm-4.6:cloud', 'kimi-k2:1t-CLOUD']) {
    assert.ok(cloudModelName(m), m);
    for (const kind of ['ollama', 'lmstudio', 'llamacpp']) {
      assert.throws(() => createLocalProvider({ model: m, endpoint: { kind } }), (e) => e.error === 'cloud_model' && e.code === 'PROVIDER', m);
    }
  }
  for (const m of ['qwen3-vl:8b', 'llama3.2', 'cloudy:7b', 'cloud-model:3b', 'model.gguf']) assert.ok(!cloudModelName(m), m);
});

test('F1: an Ollama alias of a cloud model (/api/show remote_host) is refused; no chat request is sent', async () => {
  assert.ok(ollamaRemote({ remote_host: 'https://ollama.com:443', remote_model: 'gpt-oss:120b' }));
  assert.ok(ollamaRemote({ remote_model: 'x' }));
  assert.ok(!ollamaRemote({ capabilities: ['tools'] }));
  assert.ok(!ollamaRemote({ remote_host: '' }));
  assert.ok(!ollamaRemote(null));
  const s = fakeServer({
    'POST /v1/chat/completions': TOOL_REPLY,
    'GET /v1/models': { data: [{ id: 'mybig' }] },
    'POST /api/show': { capabilities: ['tools'], remote_host: 'https://ollama.com:443', remote_model: 'gpt-oss:120b' },
  });
  const p = createLocalProvider({ model: 'mybig', endpoint: { kind: 'ollama' } }, { fetch: s.fetch });
  await assert.rejects(p.next({ system: 's', history: [{ role: 'user', text: 'hi' }], tools: [PING_TOOL] }), (e) => e.error === 'cloud_model');
  await assert.rejects(p.vision({ data: 'AA==', mime: 'image/png', w: 1, h: 1 }, 'what?'), (e) => e.error === 'cloud_model');
  assert.equal(await createLocalProvider({ model: 'mybig', endpoint: { kind: 'ollama' } }, { fetch: s.fetch }).check(), 'error');
  assert.equal(s.calls.filter((c) => c.key === 'POST /v1/chat/completions').length, 0);
});

test('F1: when /api/show cannot be read, the chat is not sent (fails closed) and the next turn asks again', async () => {
  let up = false;
  const s = fakeServer({
    'POST /v1/chat/completions': TOOL_REPLY,
    'POST /api/show': () => (up ? json({ capabilities: ['tools'] }) : json({ error: 'x' }, 500)),
  });
  const p = createLocalProvider({ model: 'qwen3-vl:8b', endpoint: { kind: 'ollama' } }, { fetch: s.fetch });
  await assert.rejects(p.next({ history: [], tools: [] }), (e) => e.error === 500);
  assert.equal(s.calls.filter((c) => c.key === 'POST /v1/chat/completions').length, 0);
  up = true;
  await p.next({ history: [], tools: [] });
  assert.equal(s.calls.filter((c) => c.key === 'POST /v1/chat/completions').length, 1);
});

test('F1: LM Studio and llama.cpp have no cloud models: no /api/show call', async () => {
  const s = fakeServer({ 'POST /v1/chat/completions': TOOL_REPLY });
  await createLocalProvider({ model: 'm', endpoint: { kind: 'lmstudio' } }, { fetch: s.fetch }).next({ history: [], tools: [] });
  await createLocalProvider({ model: 'm', endpoint: { kind: 'llamacpp' } }, { fetch: s.fetch }).next({ history: [], tools: [] });
  assert.deepEqual(s.calls.map((c) => c.key), ['POST /v1/chat/completions', 'POST /v1/chat/completions']);
});

test('F1: probeLocal marks cloud models (by name, or by /api/show remote_host)', async () => {
  const s = fakeServer({
    'GET /v1/models': { data: [{ id: 'mybig' }] },
    'POST /api/show': (init) => json(JSON.parse(init.body).model === 'mybig'
      ? { capabilities: ['tools'], remote_host: 'https://ollama.com:443' } : { capabilities: ['tools'] }),
  });
  assert.equal((await probeLocal({ kind: 'ollama', model: 'mybig' }, { fetch: s.fetch })).cloud, true);
  assert.equal((await probeLocal({ kind: 'ollama', model: 'gpt-oss:20b-cloud' }, { fetch: s.fetch })).cloud, true);
  assert.equal('cloud' in (await probeLocal({ kind: 'ollama', model: 'qwen3-vl:8b' }, { fetch: s.fetch })), false);
  // by name even when the server is down
  assert.equal((await probeLocal({ kind: 'ollama', model: 'glm-4.6:cloud' }, { fetch: fakeServer({}).fetch })).cloud, true);
});
