// H11 Gemini adapter: fixed host, redirect refused, key never leaks, model id checked.
// Fake fetch and a fake key reader only; no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createGeminiProvider, toContents, parseResponse, GEMINI_HOST } from '../lib/providers/gemini.mjs';
import { ProviderError } from '../lib/providers/errors.mjs';
import { runLoop } from '../lib/agent/loop.mjs';
import { TOOL_DECLS } from '../lib/agent/tools.mjs';
import { setLogSink, info } from '../lib/log.mjs';
import { CHECK_PROVIDER_MIN_S } from '../lib/protocol.mjs';

const KEY = 'AIzaTEST-SECRET-KEY-0123456789';
const readyKey = async () => ({ state: 'ready', key: KEY });

function reply(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}
const fnReply = (name, args, extra = {}) => reply({
  candidates: [{ content: { role: 'model', parts: [{ functionCall: { name, args }, ...extra }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
});

test('request: fixed host, model in path, key only in x-goog-api-key, redirect:"error", ANY mode', async () => {
  const seen = [];
  const p = createGeminiProvider({ model: 'gemini-3.5-flash-lite' }, {
    readKey: readyKey,
    fetch: async (url, init) => {
      seen.push({ url, init });
      return fnReply('done', { say: 'ok' });
    },
  });
  const turn = await p.next({ system: 'sys', history: [{ role: 'user', text: 'hi' }], tools: TOOL_DECLS });
  assert.equal(seen.length, 1);
  const { url, init } = seen[0];
  assert.equal(new URL(url).host, GEMINI_HOST);
  assert.equal(new URL(url).pathname, '/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers['x-goog-api-key'], KEY);
  assert.doesNotMatch(url, new RegExp(KEY));
  assert.doesNotMatch(init.body, new RegExp(KEY));
  const body = JSON.parse(init.body);
  assert.equal(body.toolConfig.functionCallingConfig.mode, 'ANY');
  assert.equal(body.tools[0].functionDeclarations.length, TOOL_DECLS.length);
  assert.deepEqual(turn, { call: { name: 'done', args: { say: 'ok' } }, usage: { inputTokens: 100, outputTokens: 15 }, finish: 'tool' });
});

test('a redirect is refused: the fetch error becomes PROVIDER{TypeError} with no cause and no key', async () => {
  const p = createGeminiProvider({ model: 'gemini-x' }, {
    readKey: readyKey,
    fetch: async (url, init) => {
      assert.equal(init.redirect, 'error');
      // What undici throws for redirect:"error"; the cause carries request details.
      const e = new TypeError(`fetch failed for ${url} key=${KEY}`);
      e.cause = { headers: init.headers, url };
      throw e;
    },
  });
  await assert.rejects(p.next({ system: '', history: [], tools: [] }), (e) => {
    assert.ok(e instanceof ProviderError);
    assert.equal(e.code, 'PROVIDER');
    assert.equal(e.error, 'TypeError');
    assert.equal(e.cause, undefined);
    assert.equal(e.request, undefined);
    assert.equal(e.headers, undefined);
    assert.doesNotMatch(String(e.message) + String(e.stack) + JSON.stringify(e), new RegExp(KEY));
    return true;
  });
});

test('HTTP errors carry the status only; the body is not read', async () => {
  let bodyRead = false;
  const p = createGeminiProvider({ model: 'gemini-x' }, {
    readKey: readyKey,
    fetch: async () => ({ ok: false, status: 429, text: async () => { bodyRead = true; return `{"error":"${KEY}"}`; } }),
  });
  await assert.rejects(p.next({ history: [], tools: [] }), (e) => e.error === 429 && !JSON.stringify(e).includes(KEY));
  assert.equal(bodyRead, false);
});

test('bad model names are rejected before any request', () => {
  for (const m of ['../evil', 'gemini/../../x', 'Gemini-Pro', 'models/gemini', 'a b', 'x'.repeat(65), 'g?key=1', 'host.example.com:443']) {
    assert.throws(() => createGeminiProvider({ model: m }, { readKey: readyKey, fetch: async () => assert.fail('fetched') }),
      (e) => e instanceof ProviderError && e.error === 'bad_model', m);
  }
});

test('no key / locked keyring map to PROVIDER errors and never fetch', async () => {
  for (const state of ['no_key', 'keyring_locked']) {
    const p = createGeminiProvider({ model: 'gemini-x' }, { readKey: async () => ({ state }), fetch: async () => assert.fail('fetched') });
    await assert.rejects(p.next({ history: [], tools: [] }), (e) => e.code === 'PROVIDER' && e.error === state);
  }
});

test('check(): ready / no_key / keyring_locked / error, at most once per 30 s', async () => {
  let now = 1_000_000;
  let reads = 0;
  let fetches = 0;
  const p = createGeminiProvider({ model: 'gemini-x' }, {
    clock: { now: () => now },
    readKey: async () => {
      reads += 1;
      return { state: 'ready', key: KEY };
    },
    fetch: async (url, init) => {
      fetches += 1;
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      return reply({ name: 'models/gemini-x' });
    },
  });
  assert.equal(await p.check(), 'ready');
  assert.equal(await p.check(), 'ready');
  assert.equal(fetches, 1);
  now += CHECK_PROVIDER_MIN_S * 1000;
  assert.equal(await p.check(), 'ready');
  assert.equal(fetches, 2);
  assert.equal(reads, 1); // key held for the provider's life (one run)

  const locked = createGeminiProvider({ model: 'gemini-x' }, { readKey: async () => ({ state: 'keyring_locked' }), fetch: async () => assert.fail() });
  assert.equal(await locked.check(), 'keyring_locked');
  const bad = createGeminiProvider({ model: 'gemini-x' }, { readKey: readyKey, fetch: async () => reply({}, 403) });
  assert.equal(await bad.check(), 'error');
});

test('close() drops the key: the next call reads the keyring again', async () => {
  let reads = 0;
  const p = createGeminiProvider({ model: 'gemini-x' }, {
    readKey: async () => {
      reads += 1;
      return { state: 'ready', key: KEY };
    },
    fetch: async () => fnReply('done', { say: 'ok' }),
  });
  await p.next({ history: [], tools: [] });
  await p.next({ history: [], tools: [] });
  assert.equal(reads, 1);
  await p.close();
  await p.next({ history: [], tools: [] });
  assert.equal(reads, 2);
});

test('toContents merges roles and returns thought signatures; parseResponse maps finishes', () => {
  const c = toContents([
    { role: 'user', text: 'goal' },
    { role: 'user', text: 'page', obs: true },
    { role: 'assistant', call: { name: 'click', args: { i: 1, say: 's' }, signature: 'SIG' } },
    { role: 'tool', name: 'click', result: { ok: true } },
    { role: 'user', text: 'page 2', obs: true },
  ]);
  assert.deepEqual(c.map((x) => [x.role, x.parts.length]), [['user', 2], ['model', 1], ['user', 2]]);
  assert.equal(c[1].parts[0].thoughtSignature, 'SIG');
  assert.deepEqual(c[2].parts[0], { functionResponse: { name: 'click', response: { ok: true } } });

  assert.equal(parseResponse({ candidates: [{ content: { parts: [{ text: 'hm' }] }, finishReason: 'MAX_TOKENS' }] }).finish, 'length');
  assert.equal(parseResponse({ candidates: [{ finishReason: 'SAFETY' }] }).finish, 'safety');
  assert.equal(parseResponse({ promptFeedback: { blockReason: 'OTHER' } }).call, null);
  const withSig = parseResponse({ candidates: [{ content: { parts: [{ functionCall: { name: 'done', args: {} }, thoughtSignature: 'S2' }] } }] });
  assert.equal(withSig.call.signature, 'S2');
});

test('the key never appears in run events, logs, results or thrown errors of a whole run', async () => {
  const lines = [];
  const prevSink = setLogSink((l) => lines.push(l));
  const prevDebug = process.env.HANDS_DEBUG;
  process.env.HANDS_DEBUG = '1';
  const events = [];
  try {
    let n = 0;
    const p = createGeminiProvider({ model: 'gemini-x' }, {
      readKey: readyKey,
      fetch: async (url, init) => {
        n += 1;
        if (n === 1) return fnReply('click', { i: 1, say: 'Tapping it' }, { thoughtSignature: 'T1' });
        if (n === 2) {
          // the thought signature from turn 1 must come back unchanged
          const body = JSON.parse(init.body);
          const model = body.contents.find((x) => x.role === 'model');
          assert.equal(model.parts[0].thoughtSignature, 'T1');
          return reply({}, 500);
        }
        return assert.fail('no third call');
      },
    });
    const page = {
      url: 'http://127.0.0.1:8765/odoo', origin: 'http://127.0.0.1:8765', title: 'Odoo',
      viewport: { w: 1, h: 1, scrollY: 0, moreBelow: false }, canvas: false, login: false,
      elements: [[1, 'tab', 'Info', {}]],
      _index: new Map([[1, { backendNodeId: 5, rect: { x: 0, y: 0, w: 10, h: 10 }, attrs: { tag: 'a', class: 'nav-link', href: '#' } }]]),
      frame: {},
    };
    const r = await runLoop({
      goal: 'open info',
      mode: 'do',
      deps: {
        provider: p,
        observe: async () => page,
        assess: () => ({ level: 'auto', category: 'standardInput', reason: 'x', card: null, confirmBy: 'touch_only', permit: { writes: 0, methods: [], anyWrite: false } }),
        act: async () => ({ ok: true }),
        emit: (e) => {
          events.push(e);
          info('event', e);
        },
      },
    });
    info('result', r);
    assert.equal(r.code, 'PROVIDER');
    assert.equal(r.reason, '500');
    const all = JSON.stringify(events) + JSON.stringify(r) + lines.join('\n');
    assert.doesNotMatch(all, new RegExp(KEY));
    assert.ok(events.length > 0 && lines.length > 0);
  } finally {
    setLogSink(prevSink);
    if (prevDebug === undefined) delete process.env.HANDS_DEBUG;
    else process.env.HANDS_DEBUG = prevDebug;
  }
});
