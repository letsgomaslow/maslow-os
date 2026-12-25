import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { attach, check, requestOf, appRulesFor, RESET_PATH } from '../lib/cdp/netgate.mjs';

const MOCK = 'http://127.0.0.1:8765';
const SHOP = 'https://shop.example.com';
const APPS = JSON.parse(readFileSync(new URL('../config/apps.json', import.meta.url), 'utf8'));
APPS[SHOP] = { pointer: 'mouse', startUrl: `${SHOP}/`, denyPaths: ['/admin/'] };
const ALLOW = [MOCK, SHOP];
const MAIN = 'F-MAIN';

function fakeSession() {
  const sent = [];
  const listeners = new Map();
  return {
    targetId: 'T1',
    sent,
    send(method, params = {}) {
      sent.push({ method, params });
      if (method === 'Page.getFrameTree') return Promise.resolve({ frameTree: { frame: { id: MAIN } } });
      return Promise.resolve({});
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev).delete(fn);
    },
    emit(ev, params) {
      for (const fn of listeners.get(ev) ?? []) fn(params);
    },
  };
}

let reqId = 0;
function paused(s, { url, method = 'GET', body, type = 'XHR', frameId = MAIN, hasPostData }) {
  const requestId = `R${++reqId}`;
  const request = { url, method };
  if (body !== undefined) {
    request.postData = typeof body === 'string' ? body : JSON.stringify(body);
    request.hasPostData = true;
  }
  if (hasPostData) request.hasPostData = true;
  s.emit('Fetch.requestPaused', { requestId, request, resourceType: type, frameId });
  const last = s.sent.filter((m) => m.params.requestId === requestId).at(-1);
  return last?.method === 'Fetch.continueRequest' ? 'continue' : last?.method === 'Fetch.failRequest' ? last.params.errorReason : 'none';
}

const kw = (model, method) => ({ url: `${MOCK}/web/dataset/call_kw/${model}/${method}`, method: 'POST', body: { jsonrpc: '2.0', method: 'call', params: { model, method, args: [], kwargs: {} } } });

/** A full netgate tally (wave 3 added quietBlocked, sameSiteWrites and wsFrames; review R2-2 quietWrites). */
const tally = (o = {}) => ({ writes: 0, blocked: 0, quietBlocked: 0, quietWrites: 0, sameSiteWrites: 0, wsFrames: 0, ...o });

async function gate(opts = {}) {
  const s = fakeSession();
  const blocked = [];
  const g = await attach(s, { allow: ALLOW, apps: APPS, onBlocked: (b) => blocked.push(b), ...opts });
  return { s, g, blocked };
}

test('attach enables Fetch for every URL at the Request stage', async () => {
  const { s } = await gate();
  const en = s.sent.find((m) => m.method === 'Fetch.enable');
  assert.deepEqual(en.params, { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
});

test('POST outside an act window passes (the visitor\'s own touches)', async () => {
  const { s, g, blocked } = await gate();
  assert.equal(paused(s, { url: `${SHOP}/cart`, method: 'POST', body: 'a=1' }), 'continue');
  assert.equal(paused(s, kw('sale.order', 'action_confirm')), 'continue');
  assert.equal(blocked.length, 0);
  assert.deepEqual(g.stats(), tally({ writes: 0, blocked: 0 }));
});

test('POST inside a window with no permit is blocked with BlockedByClient and reported', async () => {
  const { s, g, blocked } = await gate();
  g.openWindow(null);
  assert.equal(paused(s, { url: `${SHOP}/cart`, method: 'POST', body: 'a=1' }), 'BlockedByClient');
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].code, 'NET_BLOCKED');
  assert.equal(blocked[0].host, 'shop.example.com');
  assert.deepEqual(g.stats(), tally({ writes: 0, blocked: 1 }));
});

test('auto step (zero-write permit): Odoo autosave is blocked, reads pass', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 0, methods: [], anyWrite: false });
  assert.equal(paused(s, kw('sale.order', 'web_search_read')), 'continue');
  assert.equal(paused(s, { url: `${MOCK}/odoo/sales`, type: 'Document' }), 'continue');
  assert.equal(paused(s, kw('sale.order', 'web_save')), 'BlockedByClient');
});

test('non-ERP permit is used up: first write passes, second is blocked', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 1, methods: [], anyWrite: true });
  assert.equal(paused(s, { url: `${SHOP}/form`, method: 'POST', body: 'x=1' }), 'continue');
  assert.equal(paused(s, { url: `${SHOP}/form`, method: 'POST', body: 'x=2' }), 'BlockedByClient');
  assert.deepEqual(g.stats(), tally({ writes: 1, blocked: 1 }));
});

test('ERP permit: each approved method once; swapped handler (second call) blocked', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 2, methods: ['web_save', 'action_confirm'], anyWrite: false });
  assert.equal(paused(s, kw('sale.order', 'web_save')), 'continue');
  assert.equal(paused(s, kw('sale.order', 'action_confirm')), 'continue');
  assert.equal(paused(s, kw('sale.order', 'action_confirm')), 'BlockedByClient');
  assert.equal(paused(s, kw('sale.order', 'web_save')), 'BlockedByClient');
});

test('ERP permit: a different method than approved is blocked (relabelled button)', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 1, methods: ['web_save'], anyWrite: false });
  assert.equal(paused(s, kw('sale.order', 'action_quotation_send')), 'BlockedByClient');
});

test('ERP permit bound to a model refuses another model', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 1, methods: ['web_save'], anyWrite: false, model: 'sale.order' });
  assert.equal(paused(s, kw('res.users', 'web_save')), 'BlockedByClient');
  assert.equal(paused(s, kw('sale.order', 'web_save')), 'continue');
});

test('call_kw whose body is missing or disagrees with the path is a write', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 0, methods: [], anyWrite: false });
  assert.equal(paused(s, { url: `${MOCK}/web/dataset/call_kw/sale.order/search_read`, method: 'POST', hasPostData: true }), 'BlockedByClient');
  const lying = kw('sale.order', 'search_read');
  lying.body.params.method = 'unlink';
  assert.equal(paused(s, lying), 'BlockedByClient');
});

test('anyWrite never admits a non-RPC write on an ERP origin, nor an RPC', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 1, methods: [], anyWrite: true });
  assert.equal(paused(s, { url: `${MOCK}/some/form`, method: 'POST', body: 'a=1' }), 'BlockedByClient');
  assert.equal(paused(s, kw('sale.order', 'web_save')), 'BlockedByClient');
});

test('an expired permit is no permit', async () => {
  let now = 1000;
  const { s, g } = await gate({ clock: { now: () => now } });
  g.openWindow({ writes: 1, methods: [], anyWrite: true, expiresAt: 1500 });
  now = 2000;
  assert.equal(paused(s, { url: `${SHOP}/form`, method: 'POST', body: 'x=1' }), 'BlockedByClient');
});

test('top-level Document to an off-list origin is blocked; a subframe one is not', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 0, methods: [], anyWrite: false });
  assert.equal(paused(s, { url: 'https://example.com/', type: 'Document' }), 'BlockedByClient');
  assert.equal(paused(s, { url: 'https://accounts.google.com/', type: 'Document' }), 'BlockedByClient');
  assert.equal(paused(s, { url: 'https://example.com/embed', type: 'Document', frameId: 'F-CHILD' }), 'continue');
  assert.equal(paused(s, { url: `${SHOP}/next`, type: 'Document' }), 'continue');
});

test('deny paths are blocked in a window, however the path is spelt', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 0, methods: [], anyWrite: false });
  assert.equal(paused(s, { url: `${MOCK}/web/content/42?download=true` }), 'BlockedByClient');
  assert.equal(paused(s, { url: `${MOCK}/WEB/session/%6Cogout`, type: 'Document' }), 'BlockedByClient');
  assert.equal(paused(s, { url: `${MOCK}/odoo/settings/general`, type: 'Document' }), 'BlockedByClient');
  assert.equal(paused(s, { url: `${MOCK}/web%2Fcontent/1` }), 'BlockedByClient');
  g.closeWindow();
  assert.equal(paused(s, { url: `${MOCK}/web/content/42` }), 'continue');
});

test('reset window lets Hands\' own sign-out through exactly once', async () => {
  const { s, g } = await gate();
  g.openResetWindow();
  assert.equal(paused(s, { url: `${MOCK}${RESET_PATH}`, type: 'Document' }), 'continue');
  assert.equal(paused(s, { url: `${MOCK}${RESET_PATH}`, type: 'Document' }), 'BlockedByClient');
  g.openResetWindow();
  assert.equal(paused(s, { url: `${MOCK}${RESET_PATH}`, method: 'POST', body: 'x', type: 'XHR' }), 'BlockedByClient');
});

test('taint: a Document to another origin is blocked after an ERP read', async () => {
  const { s, g } = await gate({ taint: () => ({ tainted: true, origin: MOCK }) });
  g.openWindow({ writes: 0, methods: [], anyWrite: false });
  assert.equal(paused(s, { url: `${SHOP}/`, type: 'Document' }), 'BlockedByClient');
  assert.equal(paused(s, { url: `${MOCK}/odoo`, type: 'Document' }), 'continue');
});

test('requestOf decodes postDataEntries (newer Chrome)', () => {
  const body = JSON.stringify({ params: { model: 'sale.order', method: 'web_save' } });
  const req = requestOf({ request: { url: `${MOCK}/web/dataset/call_kw`, method: 'POST', hasPostData: true,
    postDataEntries: [{ bytes: Buffer.from(body).toString('base64') }] }, resourceType: 'XHR' });
  assert.equal(req.postData, body);
});

test('check is pure for decisions outside a window', () => {
  assert.equal(check({ url: 'javascript:alert(1)', method: 'GET' }, { inWindow: false }), 'continue');
  const d = check({ url: 'data:text/html,x', method: 'GET', resourceType: 'Document' }, { inWindow: true, allow: () => true, permit: null });
  assert.deepEqual(d, { fail: 'NET_BLOCKED', why: 'deny_scheme' });
});

test('apps.json: deny paths and start URLs per origin', () => {
  const app = appRulesFor(APPS, `${MOCK}/odoo/sales`);
  assert.equal(app.erp, true);
  assert.equal(app.startUrl, `${MOCK}/odoo`);
  for (const p of ['/img_kiosk/leave', '/web/session/logout', '/odoo/settings*', '/report/', '/web/export/', '/web/database/']) {
    assert.ok(app.denyPaths.includes(p), p);
  }
  assert.equal(appRulesFor(APPS, 'https://unknown.example/'), null);
});

test('detach disables Fetch and stops deciding', async () => {
  const { s, g } = await gate();
  await g.detach();
  assert.ok(s.sent.some((m) => m.method === 'Fetch.disable'));
  g.openWindow(null);
  assert.equal(paused(s, { url: `${SHOP}/x`, method: 'POST', body: 'a' }), 'none');
});

test('stats count permitted writes only, not reads', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 1, methods: ['web_save'], anyWrite: false });
  paused(s, kw('sale.order', 'web_search_read'));
  paused(s, kw('sale.order', 'web_save'));
  paused(s, kw('sale.order', 'web_save'));
  assert.deepEqual(g.stats(), tally({ writes: 1, blocked: 1 }));
});

test('call_kw runs the body model: a body naming another model than the path is blocked', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 1, methods: ['web_save'], anyWrite: false, model: 'sale.order' });
  const swapped = kw('sale.order', 'web_save');
  swapped.body.params.model = 'res.users';
  assert.equal(paused(s, swapped), 'BlockedByClient');
  // the path spelt another way is still the same path
  const odd = kw('res.users', 'web_save');
  odd.url = `${MOCK}//web/dataset/call_kw/sale.order/web_save`;
  assert.equal(paused(s, odd), 'BlockedByClient');
});

test('a permit with no model is bound to the model of its first write', async () => {
  const { s, g } = await gate();
  g.openWindow({ writes: 2, methods: ['web_save', 'action_confirm'], anyWrite: false });
  assert.equal(paused(s, kw('sale.order', 'web_save')), 'continue');
  assert.equal(paused(s, kw('res.users', 'action_confirm')), 'BlockedByClient');
});

test('taint never blocks Hands\' own sign-out, and an off-ERP beacon fails quietly', async () => {
  const { s, g, blocked } = await gate({ taint: () => ({ tainted: true, origin: SHOP }) });
  g.openResetWindow();
  assert.equal(paused(s, { url: `${MOCK}${RESET_PATH}`, type: 'Document' }), 'continue');
  g.openWindow({ writes: 0, methods: [], anyWrite: false });
  const before = blocked.length;
  assert.equal(paused(s, { url: `${SHOP}/collect`, method: 'POST', body: 'x', type: 'Ping' }), 'BlockedByClient');
  assert.equal(blocked.length, before, 'no NET_BLOCKED for a beacon');
  assert.equal(paused(s, { url: `${MOCK}/collect`, method: 'POST', body: 'x', type: 'Ping' }), 'BlockedByClient');
  assert.equal(blocked.length, before + 1, 'on the ERP every blocked write ends the run');
});

test('a failed Fetch.enable leaves no listener behind', async () => {
  const s = fakeSession();
  let n = 0;
  const on = s.on;
  s.on = (ev, fn) => {
    n += 1;
    const off = on(ev, fn);
    return () => { n -= 1; off(); };
  };
  const send = s.send;
  s.send = (m, p) => (m === 'Fetch.enable' ? Promise.reject(new Error('gone')) : send(m, p));
  await assert.rejects(attach(s, { allow: ALLOW, apps: APPS }), /gone/);
  assert.equal(n, 0);
});

test('cross-origin iframes and workers get the same gate before they run', async () => {
  const s = fakeSession();
  const clientSent = [];
  const listeners = new Map();
  s.id = 'S-PIN';
  s.client = {
    send(method, params = {}, sessionId) {
      clientSent.push({ method, params, sessionId });
      return Promise.resolve({});
    },
    on(ev, fn, sessionId) {
      const k = `${ev}@${sessionId ?? ''}`;
      if (!listeners.has(k)) listeners.set(k, new Set());
      listeners.get(k).add(fn);
      return () => listeners.get(k).delete(fn);
    },
    emit(ev, p, sessionId) {
      for (const fn of listeners.get(`${ev}@${sessionId ?? ''}`) ?? []) fn(p);
    },
  };
  const blocked = [];
  const g = await attach(s, { allow: ALLOW, apps: APPS, onBlocked: (b) => blocked.push(b) });
  assert.deepEqual(s.sent.find((m) => m.method === 'Target.setAutoAttach').params, { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

  s.client.emit('Target.attachedToTarget', { sessionId: 'S-IF', targetInfo: { targetId: 'IF1', type: 'iframe' }, waitingForDebugger: true }, 'S-PIN');
  await new Promise((r) => setImmediate(r));
  const mine = clientSent.filter((m) => m.sessionId === 'S-IF').map((m) => m.method);
  assert.deepEqual(mine, ['Fetch.enable', 'Runtime.runIfWaitingForDebugger'], 'gated before it runs');

  g.openWindow({ writes: 0, methods: [], anyWrite: false });
  s.client.emit('Fetch.requestPaused', { requestId: 'C1', request: { url: `${SHOP}/buy`, method: 'POST', postData: 'x' }, resourceType: 'XHR', frameId: 'IFRAME' }, 'S-IF');
  const fail = clientSent.find((m) => m.sessionId === 'S-IF' && m.params.requestId === 'C1');
  assert.equal(fail.method, 'Fetch.failRequest');
  assert.equal(blocked.length, 1);
  // a subframe document is not a top-level load
  s.client.emit('Fetch.requestPaused', { requestId: 'C2', request: { url: 'https://other.example/', method: 'GET' }, resourceType: 'Document', frameId: 'IFRAME' }, 'S-IF');
  assert.equal(clientSent.find((m) => m.params.requestId === 'C2').method, 'Fetch.continueRequest');
  g.closeWindow();

  await g.detach();
  assert.ok(clientSent.some((m) => m.sessionId === 'S-IF' && m.method === 'Fetch.disable'), 'child released at detach');
});
