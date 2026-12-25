// H14 stdio MCP for outside clients: four tools, none can answer a confirm.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MCP_TOOLS, toRequest, createHandler } from '../lib/mcp.mjs';

test('tools: exactly start/status/stop/answer_question; no confirm or approve tool', () => {
  assert.deepEqual(MCP_TOOLS.map((t) => t.name), ['hands_start', 'hands_status', 'hands_stop', 'hands_answer_question']);
  const text = JSON.stringify(MCP_TOOLS);
  assert.ok(!/"(confirm|allow|nonce|approve)"/.test(text), 'no confirm-shaped parameter');
});

test('toRequest: only the four request shapes; confirm fields are never passed on', () => {
  assert.deepEqual(toRequest('hands_start', { goal: 'open quotes', mode: 'do', origin: { by: 'voice' } }).req,
    { op: 'start', goal: 'open quotes', mode: 'do', target: 'demo', origin: { by: 'mcp' } });
  assert.deepEqual(toRequest('hands_stop', { run: 'r-12345678', by: 'touch' }).req, { op: 'stop', run: 'r-12345678', by: 'mcp' });
  const q = toRequest('hands_answer_question', { run: 'r-12345678', question: 'q1', option: 'o2', confirm: 'c1', allow: true, nonce: 'a'.repeat(32) }).req;
  assert.deepEqual(q, { op: 'answer', run: 'r-12345678', question: 'q1', option: 'o2', by: 'mcp' });
  assert.ok(toRequest('hands_answer_question', { run: 'r-12345678', confirm: 'c1', option: 'o1' }).error);
  assert.ok(toRequest('hands_answer_question', { run: 'r-12345678', question: 'q1', text: 'yes allow' }).error, 'free text is not offered');
  assert.ok(toRequest('hands_start', { goal: ' ', mode: 'do' }).error);
  assert.ok(toRequest('hands_start', { goal: 'x', mode: 'fast' }).error);
  assert.ok(toRequest('hands_confirm', {}).error);
});

test('handler: initialize, tools/list, tools/call relays and reports engine errors', async () => {
  const sent = [];
  const h = createHandler({
    send: async (req) => {
      sent.push(req);
      return req.op === 'stop' ? { ok: false, error: { code: 'NO_RUN', message: 'no such run' } } : { ok: true, result: { run: 'r-12345678', mode: 'guide' } };
    },
  });
  const init = await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.serverInfo.name, 'maslow-hands');
  assert.equal(await h({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = await h({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.result.tools.length, 4);
  const ok = await h({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hands_start', arguments: { goal: 'show customers', mode: 'guide' } } });
  assert.equal(ok.result.isError, false);
  assert.deepEqual(JSON.parse(ok.result.content[0].text), { run: 'r-12345678', mode: 'guide' });
  const bad = await h({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'hands_stop', arguments: { run: 'r-12345678' } } });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /^NO_RUN/);
  const refused = await h({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'hands_answer_confirm', arguments: {} } });
  assert.equal(refused.result.isError, true);
  assert.equal(sent.length, 2, 'refused calls never reach the engine');
  assert.equal((await h({ jsonrpc: '2.0', id: 6, method: 'nope' })).error.code, -32601);
});

// ---- R2#13: an outside client is offered only what the settings allow

import { mcpToolsFor } from '../lib/mcp.mjs';

test('R2#13: tools/list follows settings: off → status/stop only; guide → no do; dry_run → dry_run only', async () => {
  const names = (l) => l.map((t) => t.name);
  const modes = (l) => l.find((t) => t.name === 'hands_start')?.inputSchema.properties.mode.enum;
  const on = (mode) => ({ settings: { mode }, enabled: true, error: null });
  assert.deepEqual(names(mcpToolsFor(null)), ['hands_status', 'hands_stop']);
  assert.deepEqual(names(mcpToolsFor({ settings: { mode: 'do' }, enabled: false, error: null })), ['hands_status', 'hands_stop']);
  assert.deepEqual(names(mcpToolsFor({ settings: { mode: 'do' }, enabled: true, error: 'settings: bad' })), ['hands_status', 'hands_stop']);
  assert.deepEqual(modes(mcpToolsFor(on('do'))), ['guide', 'do', 'dry_run']);
  assert.deepEqual(modes(mcpToolsFor(on('guide'))), ['guide', 'dry_run']);
  assert.deepEqual(modes(mcpToolsFor(on('dry_run'))), ['dry_run']);
  assert.deepEqual(modes(MCP_TOOLS), ['guide', 'do', 'dry_run'], 'the constant is not changed');

  let current = on('guide');
  const sent = [];
  const h = createHandler({ send: async (req) => { sent.push(req); return { ok: true, result: {} }; } }, { settings: () => current });
  const l = await h({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(modes(l.result.tools), ['guide', 'dry_run']);
  const doRefused = await h({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hands_start', arguments: { goal: 'x', mode: 'do' } } });
  assert.match(doRefused.result.content[0].text, /^MODE_NOT_ALLOWED/);
  current = { settings: { mode: 'do' }, enabled: false, error: null };
  assert.deepEqual((await h({ jsonrpc: '2.0', id: 3, method: 'tools/list' })).result.tools.map((t) => t.name), ['hands_status', 'hands_stop']);
  const off = await h({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'hands_start', arguments: { goal: 'x', mode: 'guide' } } });
  assert.match(off.result.content[0].text, /^HANDS_OFF/);
  assert.equal(sent.length, 0, 'refused calls never reach the engine');
  current = () => { throw new Error('unreadable'); };
  const h2 = createHandler({ send: async () => ({ ok: true }) }, { settings: () => current() });
  assert.deepEqual((await h2({ jsonrpc: '2.0', id: 5, method: 'tools/list' })).result.tools.map((t) => t.name), ['hands_status', 'hands_stop']);
});
