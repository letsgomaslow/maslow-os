import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { CdpClient, CdpError } from '../lib/cdp/client.mjs';
import { CDP_MAX_MESSAGE } from '../lib/protocol.mjs';

/** Fake transport: records what was sent, lets the test push frames in. */
function fakeTransport() {
  const t = {
    sent: [],
    closed: false,
    msg: () => {},
    closeFn: () => {},
    send(text) { t.sent.push(JSON.parse(text)); },
    close() { t.closed = true; },
    onMessage(fn) { t.msg = fn; },
    onClose(fn) { t.closeFn = fn; },
    push(obj) { t.msg(typeof obj === 'string' ? obj : JSON.stringify(obj)); },
  };
  return t;
}

test('cdp-client: ids increase and replies resolve the matching call', async () => {
  const t = fakeTransport();
  const c = await CdpClient.connect('ws://unused', { transport: t });
  const a = c.send('Target.getTargets');
  const b = c.send('Browser.getVersion', { x: 1 });
  assert.deepEqual(t.sent.map((m) => [m.id, m.method]), [[1, 'Target.getTargets'], [2, 'Browser.getVersion']]);
  assert.deepEqual(t.sent[1].params, { x: 1 });
  t.push({ id: 2, result: { product: 'Chrome' } });
  t.push({ id: 1, result: { targetInfos: [] } });
  assert.deepEqual(await a, { targetInfos: [] });
  assert.deepEqual(await b, { product: 'Chrome' });
});

test('cdp-client: a CDP error rejects with CDP_ERROR and no params in the message', async () => {
  const t = fakeTransport();
  const c = new CdpClient(t);
  const p = c.send('Runtime.evaluate', { expression: 'secret-ish' });
  t.push({ id: 1, error: { code: -32000, message: 'Cannot find context with "secret-ish"' } });
  await assert.rejects(p, (e) => e instanceof CdpError && e.code === 'CDP_ERROR' && e.cdpCode === -32000 && !e.message.includes('secret'));
});

test('cdp-client: calls time out with CDP_TIMEOUT', async () => {
  const t = fakeTransport();
  const c = new CdpClient(t, { timeoutMs: 20 });
  await assert.rejects(c.send('Page.enable'), (e) => e.code === 'CDP_TIMEOUT');
  assert.equal(c.pending.size, 0);
});

test('cdp-client: default timeout is 10 s', () => {
  const c = new CdpClient(fakeTransport());
  assert.equal(c.timeoutMs, 10_000);
});

test('cdp-client: flattened sessions carry sessionId and only see their events', async () => {
  const t = fakeTransport();
  const c = new CdpClient(t);
  const pa = c.attach('T1');
  assert.deepEqual(t.sent[0], { id: 1, method: 'Target.attachToTarget', params: { targetId: 'T1', flatten: true } });
  t.push({ id: 1, result: { sessionId: 'S1' } });
  const s = await pa;
  assert.equal(s.id, 'S1');
  assert.equal(s.targetId, 'T1');

  const q = s.send('Page.getFrameTree');
  assert.equal(t.sent[1].sessionId, 'S1');
  t.push({ id: 2, sessionId: 'S1', result: { frameTree: {} } });
  await q;

  const seen = [];
  const browserSeen = [];
  const off = s.on('Page.loadEventFired', (p) => seen.push(p.ts));
  c.on('Page.loadEventFired', (p) => browserSeen.push(p.ts));
  t.push({ method: 'Page.loadEventFired', sessionId: 'S1', params: { ts: 1 } });
  t.push({ method: 'Page.loadEventFired', sessionId: 'S2', params: { ts: 2 } });
  t.push({ method: 'Page.loadEventFired', params: { ts: 3 } });
  off();
  t.push({ method: 'Page.loadEventFired', sessionId: 'S1', params: { ts: 4 } });
  assert.deepEqual(seen, [1]);
  assert.deepEqual(browserSeen, [3]);
});

test('cdp-client: a listener that throws does not break dispatch', () => {
  const t = fakeTransport();
  const c = new CdpClient(t);
  const got = [];
  c.on('X.y', () => { throw new Error('boom'); });
  c.on('X.y', (p) => got.push(p.n));
  t.push({ method: 'X.y', params: { n: 1 } });
  assert.deepEqual(got, [1]);
});

test('cdp-client: an oversize frame closes the connection with CDP_OVERSIZE', async () => {
  const t = fakeTransport();
  const c = new CdpClient(t);
  const pending = c.send('DOMSnapshot.captureSnapshot');
  const disc = [];
  c.on('disconnected', (p) => disc.push(p.code));
  // One byte over the 16 MB cap, as a real string frame.
  const big = '{"id":1,"result":{"x":"' + 'a'.repeat(CDP_MAX_MESSAGE) + '"}}';
  assert.ok(big.length > CDP_MAX_MESSAGE);
  t.push(big);
  await assert.rejects(pending, (e) => e.code === 'CDP_OVERSIZE');
  assert.equal(t.closed, true);
  assert.equal(c.closedReason, 'CDP_OVERSIZE');
  assert.deepEqual(disc, ['CDP_OVERSIZE']);
  await assert.rejects(c.send('Page.enable'), (e) => e.code === 'CDP_OVERSIZE');
});

test('cdp-client: binary frames are size-checked too', async () => {
  const t = fakeTransport();
  const c = new CdpClient(t, { maxMessage: 64 });
  const p = c.send('A.b');
  t.msg(new Uint8Array(65));
  await assert.rejects(p, (e) => e.code === 'CDP_OVERSIZE');
});

test('cdp-client: a frame at the limit is accepted', async () => {
  const t = fakeTransport();
  const c = new CdpClient(t, { maxMessage: 64 });
  const p = c.send('A.b');
  const frame = JSON.stringify({ id: 1, result: { s: '' } });
  t.push(frame.replace('""', '"' + 'x'.repeat(64 - frame.length) + '"'));
  assert.deepEqual(Object.keys(await p), ['s']);
});

test('cdp-client: transport close fails pending calls with CDP_CLOSED', async () => {
  const t = fakeTransport();
  const c = new CdpClient(t);
  const p = c.send('Page.enable');
  t.closeFn();
  await assert.rejects(p, (e) => e.code === 'CDP_CLOSED');
});

test('cdp-client: Node global WebSocket sends no Origin header (no --remote-allow-origins needed)', async () => {
  const headers = await new Promise((resolve) => {
    const srv = http.createServer();
    srv.on('upgrade', (req, sock) => {
      resolve(req.headers);
      sock.destroy();
      srv.close();
    });
    srv.listen(0, '127.0.0.1', () => {
      CdpClient.connect(`ws://127.0.0.1:${srv.address().port}/devtools/browser/x`, { timeoutMs: 2000 }).catch(() => {});
    });
  });
  assert.equal(headers.origin, undefined);
});
