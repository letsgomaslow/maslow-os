// Lane D: MCP Streamable HTTP transport against a loopback server with JSON
// and SSE replies (no network beyond 127.0.0.1).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { checkMcpUrl, readSse } from '../lib/mcpc/http.mjs';
import { connectServer } from '../lib/mcpc/client.mjs';

function fakeHttpServer({ expireAfterInit = false } = {}) {
  const seen = [];
  let listChanged = false;
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const h = req.headers;
      seen.push({ method: req.method, h, body: body ? JSON.parse(body) : null });
      if (req.method === 'DELETE') {
        res.writeHead(204).end();
        return;
      }
      const m = JSON.parse(body);
      if (m.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (m.method !== 'initialize' && h['mcp-session-id'] !== 'sess-1') {
        res.writeHead(400).end();
        return;
      }
      if (expireAfterInit && m.method === 'tools/call') {
        res.writeHead(404).end();
        return;
      }
      const reply = (result) => ({ jsonrpc: '2.0', id: m.id, result });
      if (m.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
        res.end(JSON.stringify(reply({ protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'h', version: '2' } })));
        return;
      }
      // Everything else answers as an SSE stream that stays open after the reply.
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': keep-alive\n\n');
      if (m.method === 'tools/list') {
        const tools = [{ name: 'echo', inputSchema: { type: 'object' } }];
        if (listChanged) tools.push({ name: 'late', inputSchema: { type: 'object' } });
        res.write(`event: message\ndata: ${JSON.stringify(reply({ tools }))}\n\n`);
      } else if (m.method === 'tools/call') {
        if (m.params.name === 'grow') {
          listChanged = true;
          res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`);
        }
        const text = JSON.stringify(reply({ content: [{ type: 'text', text: `echo:${m.params.arguments.text ?? ''}` }] }));
        // split one event over two writes, data over two lines
        res.write(`data: ${text.slice(0, 20)}`);
        setTimeout(() => res.write(`${text.slice(20)}\n\n`), 10);
      }
      // never res.end(): the client must stop reading on its own
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${srv.address().port}/mcp`,
    seen,
    close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }),
  })));
}

test('http: initialize (JSON), tools/list and calls (SSE, left open), session id, DELETE on close', async (t) => {
  const s = await fakeHttpServer();
  t.after(() => s.close());
  const conn = await connectServer({ id: 'h', transport: 'http', url: s.url });
  assert.deepEqual(conn.serverInfo, { name: 'h', version: '2' });
  assert.deepEqual(conn.tools().map((x) => x.name), ['echo']);
  assert.deepEqual(await conn.call('echo', { text: 'hi' }), { text: 'echo:hi', isError: false });

  const changed = new Promise((r) => conn.onChange(r));
  conn.tools().push({ name: 'grow' }); // pretend it was listed, to send the call
  assert.equal((await conn.call('grow', { text: 'x' })).text, 'echo:x');
  assert.deepEqual((await changed).map((x) => x.name), ['echo', 'late']);

  await conn.close();
  const posts = s.seen.filter((x) => x.method === 'POST');
  assert.equal(posts[0].body.method, 'initialize');
  assert.equal(posts[0].h['mcp-session-id'], undefined);
  assert.equal(posts[1].body.method, 'notifications/initialized');
  for (const p of posts) {
    assert.equal(p.h.accept, 'application/json, text/event-stream');
    assert.equal(p.h.authorization, undefined);
    assert.equal(p.h.cookie, undefined);
  }
  for (const p of posts.slice(1)) {
    assert.equal(p.h['mcp-session-id'], 'sess-1');
    assert.equal(p.h['mcp-protocol-version'], '2025-06-18');
  }
  const del = s.seen.find((x) => x.method === 'DELETE');
  assert.ok(del, 'DELETE sent on close');
  assert.equal(del.h['mcp-session-id'], 'sess-1');
});

test('http: an expired session (404) fails the call and closes without DELETE', async (t) => {
  const s = await fakeHttpServer({ expireAfterInit: true });
  t.after(() => s.close());
  const conn = await connectServer({ id: 'h', transport: 'http', url: s.url });
  await assert.rejects(conn.call('echo', { text: 'x' }), (e) => ['MCP_ERROR', 'MCP_CLOSED'].includes(e.code));
  assert.equal(conn.alive(), false);
  assert.ok(!s.seen.some((x) => x.method === 'DELETE'));
});

test('http: refuses non-loopback http, user info and bad URLs before any request', async () => {
  assert.equal(checkMcpUrl('https://mcp.canva.com/mcp').ok, true);
  assert.equal(checkMcpUrl('http://127.0.0.1:3000/mcp').ok, true);
  assert.equal(checkMcpUrl('http://127.5.0.1/mcp').ok, true);
  assert.equal(checkMcpUrl('http://localhost:3000/').ok, true);
  assert.equal(checkMcpUrl('http://[::1]:3000/').ok, true);
  assert.equal(checkMcpUrl('http://example.com/mcp').ok, false);
  assert.equal(checkMcpUrl('http://127.0.0.1.evil.example/').ok, false);
  assert.equal(checkMcpUrl('https://user:pw@example.com/').ok, false);
  assert.equal(checkMcpUrl('https://example.com/#x').ok, false);
  assert.equal(checkMcpUrl('ftp://example.com/').ok, false);
  assert.equal(checkMcpUrl('not a url').ok, false);
  assert.equal(checkMcpUrl(42).ok, false);
  let fetched = false;
  await assert.rejects(connectServer({ id: 'x', transport: 'http', url: 'http://example.com/' }, { fetch: () => { fetched = true; } }), { code: 'MCP_CONNECT' });
  assert.equal(fetched, false);
});

test('readSse: comments, multi-line data, other events and batches', async () => {
  const enc = new TextEncoder();
  const chunks = [
    ': hello\n\n',
    'event: ping\ndata: {"jsonrpc":"2.0","id":9}\n\n',
    'data: [{"jsonrpc":"2.0","method":"a"},\n',
    'data: {"jsonrpc":"2.0","id":1,"result":{}}]\n\n',
    'data: not json\n\n',
    'data: {"jsonrpc":"2.0","id":2,"result":{}}\n\n',
  ].map((s) => enc.encode(s));
  const got = [];
  await readSse((async function* gen() { yield* chunks; }()), (m) => {
    got.push(m);
    return m.id === 2;
  });
  assert.deepEqual(got.map((m) => m.method ?? m.id), ['a', 1, 2]);
  await assert.rejects(readSse((async function* gen() { yield new Uint8Array(100); }()), () => false, 50), { code: 'MCP_TOO_LARGE' });
});
