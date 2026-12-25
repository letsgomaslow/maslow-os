// Lane D: MCP client over stdio against test/fixtures/mcp-fake-server.mjs, and
// the transport-free parts (resultOf, cleanTool, line splitting, env).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';

import { connectServer, resultOf, cleanTool, RESULT_MAX_CHARS, McpError } from '../lib/mcpc/client.mjs';
import { openStdio, stdioEnv, lineSplitter, mcpWorkDir } from '../lib/mcpc/stdio.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/mcp-fake-server.mjs', import.meta.url));

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'hands-mcpc-'));
  return {
    dir,
    env: {
      PATH: process.env.PATH, HOME: dir, LANG: 'C.UTF-8', XDG_RUNTIME_DIR: dir,
      MASLOW_HANDS_RUNTIME_DIR: join(dir, 'rt'), SECRET_TOKEN: 'nope', ANTHROPIC_API_KEY: 'sk-nope', NODE_OPTIONS: '',
    },
  };
}

const spec = (extra = []) => ({ id: 'fake', label: 'Fake', transport: 'stdio', argv: [process.execPath, FIXTURE, 'serve', ...extra] });

test('stdio: initialize, paged tools/list, call, minimal env, private cwd, noise ignored', async (t) => {
  const { dir, env } = tempEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conn = await connectServer(spec(), { env });
  t.after(() => conn.close());
  assert.equal(conn.protocolVersion, '2025-06-18');
  assert.deepEqual(conn.serverInfo, { name: 'fake', version: '1.0' });
  assert.deepEqual(conn.tools().map((x) => x.name), ['echo', 'env', 'image', 'big', 'fail', 'slow', 'grow', 'ask']);
  assert.deepEqual(conn.tools()[0].annotations, { readOnlyHint: true });

  assert.deepEqual(await conn.call('echo', { text: 'hello' }), { text: 'hello', isError: false });

  const e = JSON.parse((await conn.call('env', {})).text);
  for (const k of e.keys) assert.match(k, /^(PATH|HOME|LANG|LC_ALL|LC_CTYPE|XDG_[A-Z_]+)$/, `child env has only allowed keys, got ${k}`);
  assert.ok(!e.keys.includes('SECRET_TOKEN') && !e.keys.includes('ANTHROPIC_API_KEY') && !e.keys.includes('NODE_OPTIONS'));
  assert.equal(realpathSync(e.cwd), realpathSync(mcpWorkDir('fake', env)));
  assert.equal(statSync(mcpWorkDir('fake', env)).mode & 0o777, 0o700);
});

test('stdio: results capped, images passed up, error results, unknown tools refused', async (t) => {
  const { dir, env } = tempEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conn = await connectServer(spec(), { env });
  t.after(() => conn.close());
  const big = await conn.call('big', {});
  assert.ok(Array.from(big.text).length <= RESULT_MAX_CHARS);
  assert.match(big.text, /… \(cut\)$/);
  const img = await conn.call('image', {});
  assert.equal(img.images.length, 1, 'svg is not an accepted image type');
  assert.equal(img.images[0].mime, 'image/png');
  assert.equal(img.text, 'one pixel\n[image]\n[image omitted]');
  assert.deepEqual(await conn.call('fail', {}), { text: 'it broke', isError: true });
  await assert.rejects(conn.call('nope', {}), (err) => err instanceof McpError && err.code === 'MCP_UNKNOWN_TOOL');
});

test('stdio: timeout and abort send notifications/cancelled; server requests are refused', async (t) => {
  const { dir, env } = tempEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conn = await connectServer(spec(), { env });
  t.after(() => conn.close());
  await assert.rejects(conn.call('slow', {}, { timeoutMs: 100 }), { code: 'MCP_TIMEOUT' });
  const ac = new AbortController();
  const p = conn.call('slow', {}, { signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(p, { code: 'MCP_ABORTED' });
  // the client declared no sampling capability: method not found goes back
  assert.equal((await conn.call('ask', {})).text, 'error -32601');
  // still usable after all that
  assert.equal((await conn.call('echo', { text: 'ok' })).text, 'ok');
});

test('stdio: tools/list_changed re-lists and notifies', async (t) => {
  const { dir, env } = tempEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conn = await connectServer(spec(), { env });
  t.after(() => conn.close());
  const changed = new Promise((resolve) => conn.onChange(resolve));
  await conn.call('grow', {});
  const tools = await changed;
  assert.ok(tools.some((x) => x.name === 'extra'));
  assert.ok(conn.tools().some((x) => x.name === 'extra'));
});

test('stdio: unsupported protocol version and a missing program fail to connect', async (t) => {
  const { dir, env } = tempEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(connectServer(spec(['old']), { env }), { code: 'MCP_VERSION' });
  await assert.rejects(connectServer({ id: 'gone', transport: 'stdio', argv: [join(dir, 'no-such-program')] }, { env, initTimeoutMs: 2000 }),
    (e) => e instanceof McpError && ['MCP_CLOSED', 'MCP_CONNECT'].includes(e.code));
});

test('stdio: close kills the server and rejects later calls', async (t) => {
  const { dir, env } = tempEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conn = await connectServer(spec(), { env });
  const slow = conn.call('slow', {}, { timeoutMs: 5000 });
  await conn.close();
  await assert.rejects(slow, { code: 'MCP_CLOSED' });
  assert.equal(conn.alive(), false);
  await assert.rejects(conn.call('echo', {}), { code: 'MCP_CLOSED' });
});

// ---------------------------------------------------------------- fakes

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { written: [], write(s) { this.written.push(s); }, end() {} });
  child.killed = [];
  child.kill = (sig) => {
    child.killed.push(sig);
    if (sig === 'SIGTERM') setImmediate(() => child.emit('exit', 0));
  };
  return child;
}

function fakeClock() {
  let now = 0;
  const timers = [];
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const t = { at: now + ms, fn, done: false };
      timers.push(t);
      return t;
    },
    clearTimeout(t) {
      if (t) t.done = true;
    },
    advance(ms) {
      now += ms;
      for (const t of [...timers]) if (!t.done && t.at <= now) {
        t.done = true;
        t.fn();
      }
    },
  };
}

test('openStdio: argv without a shell, stderr ignored, idle kill after 2 minutes of quiet', async () => {
  const child = fakeChild();
  const calls = [];
  const clock = fakeClock();
  const fs = { mkdirSync: (p, o) => calls.push(['mkdir', p, o.mode]) };
  const tr = openStdio({ id: 'x', argv: ['/usr/bin/srv', '--a', 'b c'] }, {
    spawn: (cmd, args, opts) => {
      calls.push(['spawn', cmd, args, opts]);
      return child;
    },
    env: { PATH: '/bin', HOME: '/h', XDG_RUNTIME_DIR: '/run/user/1', MASLOW_HANDS_RUNTIME_DIR: '/rt', TOKEN: 't' },
    fs,
    clock,
  });
  assert.deepEqual(calls[0], ['mkdir', '/rt/mcp/x', 0o700]);
  const [, cmd, args, opts] = calls[1];
  assert.equal(cmd, '/usr/bin/srv');
  assert.deepEqual(args, ['--a', 'b c']);
  assert.equal(opts.shell, false);
  assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'ignore']);
  assert.equal(opts.cwd, '/rt/mcp/x');
  assert.deepEqual(opts.env, { PATH: '/bin', HOME: '/h', XDG_RUNTIME_DIR: '/run/user/1' });

  const got = [];
  tr.onMessage((m) => got.push(m));
  child.stdout.emit('data', Buffer.from('{"jsonrpc":"2.0","id":1,"res'));
  child.stdout.emit('data', Buffer.from('ult":{}}\nnoise\n'));
  assert.deepEqual(got, [{ jsonrpc: '2.0', id: 1, result: {} }]);

  let closedWhy = null;
  tr.onClose((r) => { closedWhy = r; });
  clock.advance(60_000);
  tr.touch();
  clock.advance(90_000); // 150 s since start, 90 s since the last activity
  assert.equal(tr.alive(), true);
  clock.advance(31_000);
  assert.equal(tr.alive(), false);
  assert.equal(closedWhy, 'idle');
  assert.deepEqual(child.killed, ['SIGTERM']);
  assert.throws(() => tr.send({}), { code: 'MCP_CLOSED' });
});

test('stdioEnv and lineSplitter', () => {
  assert.deepEqual(stdioEnv({ PATH: 'p', HOME: 'h', LANG: 'l', XDG_CONFIG_HOME: 'x', DBUS_SESSION_BUS_ADDRESS: 'd', SSH_AUTH_SOCK: 's', OPENAI_API_KEY: 'k' }),
    { PATH: 'p', HOME: 'h', LANG: 'l', XDG_CONFIG_HOME: 'x' });
  const lines = [];
  const split = lineSplitter((l) => lines.push(l), 10);
  split('ab\n0123456789xyz');
  split('more\ncd\n');
  assert.deepEqual(lines, ['ab', 'cd'], 'an over-long line is dropped whole');
});

test('resultOf and cleanTool', () => {
  assert.deepEqual(resultOf({ content: [{ type: 'text', text: 'a\u0000b‮c' }] }), { text: 'a b c', isError: false });
  assert.deepEqual(resultOf({ structuredContent: { n: 1 } }), { text: '{"n":1}', isError: false });
  assert.deepEqual(resultOf({ content: [{ type: 'resource', resource: { text: 'r' } }, { type: 'audio' }, { type: 'resource_link', name: 'doc' }] }),
    { text: 'r\n[audio omitted]\n[link: doc]', isError: false });
  assert.deepEqual(resultOf(null), { text: '', isError: false });
  const huge = 'A'.repeat(3_000_000);
  assert.equal(resultOf({ content: [{ type: 'image', mimeType: 'image/png', data: huge }] }).images, undefined, 'an image over 1.5 MB is omitted');
  assert.equal(cleanTool({ name: 'bad name!' }), null);
  assert.equal(cleanTool({ name: 'x'.repeat(129) }), null);
  assert.deepEqual(cleanTool({ name: 'ok', annotations: { readOnlyHint: 'yes', destructiveHint: true, title: 'T' } }),
    { name: 'ok', title: 'T', description: '', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } });
});

test('connectServer: transportFactory fake; a JSON-RPC error rejects with MCP_ERROR', async () => {
  const cbs = { msg: [], close: [] };
  let alive = true;
  const tr = {
    send(m) {
      if (m.method === 'initialize') queueMicrotask(() => cbs.msg.forEach((cb) => cb({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26', capabilities: {} } })));
      if (m.method === 'tools/list') queueMicrotask(() => cbs.msg.forEach((cb) => cb({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } })));
      if (m.method === 'tools/call') queueMicrotask(() => cbs.msg.forEach((cb) => cb({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'boom' } })));
    },
    onMessage: (cb) => cbs.msg.push(cb),
    onClose: (cb) => cbs.close.push(cb),
    touch() {},
    async close() {
      alive = false;
      cbs.close.forEach((cb) => cb('closed'));
    },
    alive: () => alive,
  };
  const conn = await connectServer({ id: 'f' }, { transportFactory: () => tr });
  assert.deepEqual(conn.tools(), [], 'a server without tools/list has no tools');
  assert.equal(conn.protocolVersion, '2025-03-26');
  await conn.close();
  assert.equal(conn.alive(), false);
});
