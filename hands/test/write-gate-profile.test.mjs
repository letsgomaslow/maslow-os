// Lane R2 (WAVE3.md §2.1): the write gate per profile, through the real netgate.
// The review's three examples (a Canva-style autosave, a GraphQL read sent as a
// POST and a Sentry error report) against desktop and kiosk profiles.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { gateProfile, stepPermit, quietBlock, siteRoot, GATES } from '../lib/access/write-gate.mjs';
import { attach, check } from '../lib/cdp/netgate.mjs';
import { permitFor } from '../lib/risk/policy.mjs';

const ERP = 'http://127.0.0.1:8765';
const CANVA = 'https://www.canva.com';
const SENTRY = 'https://o4504.ingest.sentry.io/api/4505/envelope/?sentry_key=x';
const APPS = JSON.parse(readFileSync(new URL('../config/apps.json', import.meta.url), 'utf8'));
const MAIN = 'F-MAIN';

const AUTOSAVE = { url: `${CANVA}/_ajax/documents/DAF1/save`, method: 'POST', body: '{"ops":[1]}', type: 'XHR' };
const GRAPHQL = { url: `${CANVA}/graphql`, method: 'POST', body: '{"query":"query { me { id } }"}', type: 'Fetch' };
const REPORT = { url: SENTRY, method: 'POST', body: '{"event_id":"x"}', type: 'Fetch' };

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

let n = 0;
function paused(s, { url, method = 'GET', body, type = 'XHR', frameId = MAIN }) {
  const requestId = `W${++n}`;
  const request = { url, method };
  if (body !== undefined) {
    request.postData = body;
    request.hasPostData = true;
  }
  s.emit('Fetch.requestPaused', { requestId, request, resourceType: type, frameId });
  const last = s.sent.filter((m) => m.params.requestId === requestId).at(-1);
  return last?.method === 'Fetch.continueRequest' ? 'continue' : last?.method === 'Fetch.failRequest' ? last.params.errorReason : 'none';
}

/** A gate on `page` (the pinned origin), with the run's profile and settings. */
async function run({ page = CANVA, profile, settings = {}, granted = true, taint = null } = {}) {
  const s = fakeSession();
  const blocked = [];
  const frames = [];
  const g = await attach(s, {
    allow: [ERP, CANVA], apps: APPS, onBlocked: (b) => blocked.push(b), pageOrigin: () => page,
    taint: taint ? () => taint : null, onWsFrame: (f) => frames.push(f),
  });
  const gate = gateProfile({ profile, settings });
  const erp = APPS[page]?.erp === true;
  /** Open the act window of a step whose assessment is `level`. */
  const step = (level, methods = []) => g.openWindow(stepPermit(permitFor({ level }, methods, { erp }), { gate, erp, granted, origin: page }));
  return { s, g, blocked, frames, step, gate };
}

test('gateProfile: desktop is same_site; kiosk only with the owner flag; anything unknown is strict', () => {
  assert.deepEqual(GATES, ['strict', 'same_site']);
  assert.equal(gateProfile({ profile: 'desktop' }), 'same_site');
  assert.equal(gateProfile({ profile: 'desktop', settings: { writeGate: { kioskSameSite: false } } }), 'same_site', 'the flag is ignored on desktop');
  assert.equal(gateProfile({ profile: 'kiosk' }), 'strict');
  assert.equal(gateProfile({ profile: 'kiosk', settings: { writeGate: { kioskSameSite: true } } }), 'same_site');
  assert.equal(gateProfile({ profile: 'kiosk', settings: { writeGate: { kioskSameSite: 'yes' } } }), 'strict');
  assert.equal(gateProfile({}), 'strict');
  assert.equal(gateProfile({ profile: 'Desktop' }), 'strict');
  assert.equal(gateProfile({ profile: 'laptop', settings: { writeGate: { kioskSameSite: true } } }), 'strict');
  assert.equal(gateProfile(), 'strict');
});

test('stepPermit: adds sameSite only for a granted non-ERP app on a same_site gate; null stays null', () => {
  const auto = { writes: 0, methods: [], anyWrite: false };
  const confirm = { writes: 1, methods: [], anyWrite: true };
  assert.deepEqual(stepPermit(auto, { gate: 'same_site', erp: false, granted: true, origin: `${CANVA}/design/x?y=1` }), { ...auto, sameSite: CANVA });
  assert.deepEqual(stepPermit(confirm, { gate: 'same_site', erp: false, granted: true, origin: CANVA }), { ...confirm, sameSite: CANVA });
  assert.equal(stepPermit(null, { gate: 'same_site', erp: false, granted: true, origin: CANVA }), null);
  assert.equal(stepPermit(undefined, { gate: 'same_site', erp: false, granted: true, origin: CANVA }), null);
  for (const o of [
    { gate: 'strict', erp: false, granted: true, origin: CANVA },
    { gate: 'same_site', erp: true, granted: true, origin: CANVA },
    { gate: 'same_site', erp: undefined, granted: true, origin: CANVA },
    { gate: 'same_site', erp: false, granted: false, origin: CANVA },
    { gate: 'same_site', erp: false, granted: 'yes', origin: CANVA },
    { gate: 'same_site', erp: false, granted: true, origin: '' },
    { gate: 'same_site', erp: false, granted: true, origin: 'chrome://settings' },
    { gate: 'same_site', erp: false, granted: true, origin: 'file:///etc/passwd' },
  ]) assert.deepEqual(stepPermit(auto, o), auto, JSON.stringify(o));
  // an ERP permit (RPC methods) never gains sameSite, whatever the caller says
  const erpPermit = permitFor({ level: 'confirm' }, ['web_save'], { erp: true, model: 'sale.order' });
  assert.equal(stepPermit(erpPermit, { gate: 'same_site', erp: true, granted: true, origin: ERP }).sameSite, undefined);
  assert.equal(stepPermit(erpPermit, { gate: 'same_site', erp: false, granted: true, origin: ERP }).sameSite, undefined);
  // a sameSite smuggled in from elsewhere is dropped; the input is not changed
  const smuggled = { ...auto, sameSite: 'https://evil.example' };
  assert.equal(stepPermit(smuggled, { gate: 'strict' }).sameSite, undefined);
  assert.equal(smuggled.sameSite, 'https://evil.example');
  const out = stepPermit(confirm, { gate: 'same_site', erp: false, granted: true, origin: CANVA });
  out.methods.push('x');
  assert.deepEqual(confirm.methods, []);
});

test('quietBlock: cross-site non-document writes off the ERP only', () => {
  const page = CANVA;
  assert.equal(quietBlock({ url: SENTRY, method: 'POST', resourceType: 'Fetch' }, { pageOrigin: page, erp: false }), true);
  assert.equal(quietBlock({ url: 'https://www.google-analytics.com/g/collect', method: 'POST', resourceType: 'Ping' }, { pageOrigin: page, erp: false }), true);
  assert.equal(quietBlock({ url: `${CANVA}/save`, method: 'POST', resourceType: 'XHR' }, { pageOrigin: page, erp: false }), false, 'same host');
  assert.equal(quietBlock({ url: 'https://api.www.canva.com/x', method: 'POST', resourceType: 'XHR' }, { pageOrigin: page, erp: false }), false, 'subdomain is same site');
  assert.equal(quietBlock({ url: 'http://www.canva.com/x', method: 'POST', resourceType: 'XHR' }, { pageOrigin: page, erp: false }), true, 'another scheme is another site');
  assert.equal(quietBlock({ url: SENTRY, method: 'POST', resourceType: 'Document' }, { pageOrigin: page, erp: false }), false, 'a form post to another site still ends the run');
  assert.equal(quietBlock({ url: SENTRY, method: 'POST', resourceType: 'Fetch' }, { pageOrigin: page, erp: true }), false, 'on the ERP every block ends the run');
  assert.equal(quietBlock({ url: SENTRY, method: 'POST', resourceType: 'Fetch' }, { pageOrigin: page }), false, 'erp unknown is ERP');
  assert.equal(quietBlock({ url: SENTRY, method: 'POST', resourceType: 'Fetch' }, { pageOrigin: null, erp: false }), false, 'no page origin, no quiet');
  assert.equal(quietBlock({ url: 'not a url', method: 'POST' }, { pageOrigin: page, erp: false }), false);
  assert.equal(quietBlock({ url: SENTRY, method: 'GET' }, { pageOrigin: page, erp: false }), false, 'reads are not writes');
  assert.equal(quietBlock(null, { pageOrigin: page, erp: false }), false);
});

test('desktop, granted app: autosave and GraphQL POST pass free during a typing step; Sentry fails quietly', async () => {
  const { s, g, blocked, step } = await run({ profile: 'desktop' });
  step('auto');
  assert.equal(paused(s, AUTOSAVE), 'continue');
  assert.equal(paused(s, AUTOSAVE), 'continue', 'a same-site write never uses the permit up');
  assert.equal(paused(s, GRAPHQL), 'continue');
  assert.equal(paused(s, REPORT), 'BlockedByClient');
  assert.equal(blocked.length, 0, 'nothing ended the run');
  const t = g.closeWindow();
  assert.deepEqual(t, { writes: 0, blocked: 1, quietBlocked: 1, quietWrites: 1, sameSiteWrites: 3, wsFrames: 0 });
  assert.deepEqual(g.stats(), t);
  assert.equal(g.closeWindow(), null, 'no window, no tally');
});

test('kiosk (strict): autosave and GraphQL POST end the run as before; Sentry now fails quietly', async () => {
  for (const req of [AUTOSAVE, GRAPHQL]) {
    const { s, blocked, step } = await run({ profile: 'kiosk' });
    step('auto');
    assert.equal(paused(s, req), 'BlockedByClient');
    assert.equal(blocked.length, 1, req.url);
    assert.equal(blocked[0].why, 'no_permit');
  }
  const { s, g, blocked, step } = await run({ profile: 'kiosk' });
  step('auto');
  assert.equal(paused(s, REPORT), 'BlockedByClient');
  assert.equal(blocked.length, 0);
  assert.equal(g.stats().quietBlocked, 1);
});

test('kiosk with writeGate.kioskSameSite behaves as a desktop', async () => {
  const { s, blocked, step } = await run({ profile: 'kiosk', settings: { writeGate: { kioskSameSite: true } } });
  step('auto');
  assert.equal(paused(s, AUTOSAVE), 'continue');
  assert.equal(paused(s, GRAPHQL), 'continue');
  assert.equal(paused(s, REPORT), 'BlockedByClient');
  assert.equal(blocked.length, 0);
});

test('desktop, app not granted: strict (the same-site pass needs the person\'s grant)', async () => {
  const { s, blocked, step } = await run({ profile: 'desktop', granted: false });
  step('auto');
  assert.equal(paused(s, AUTOSAVE), 'BlockedByClient');
  assert.equal(blocked.length, 1);
});

test('confirm step on desktop: same-site writes free, one cross-site write, then quiet', async () => {
  const { s, g, blocked, step } = await run({ profile: 'desktop' });
  step('confirm');
  assert.equal(paused(s, AUTOSAVE), 'continue');
  assert.equal(paused(s, { url: 'https://upload.canva-assets.example/put', method: 'PUT', body: 'x' }), 'continue', 'the step\'s own write');
  assert.equal(paused(s, AUTOSAVE), 'continue');
  assert.equal(paused(s, REPORT), 'BlockedByClient', 'the one write is used up');
  assert.equal(blocked.length, 0);
  assert.deepEqual(g.closeWindow(), { writes: 1, blocked: 1, quietBlocked: 1, quietWrites: 1, sameSiteWrites: 2, wsFrames: 0 });
});

test('a refused step (no permit) still blocks same-site writes and ends the run, on desktop too', async () => {
  const { s, blocked, step } = await run({ profile: 'desktop' });
  step('block');
  assert.equal(paused(s, AUTOSAVE), 'BlockedByClient');
  assert.equal(blocked.length, 1);
  assert.equal(paused(s, REPORT), 'BlockedByClient');
  assert.equal(blocked.length, 1, 'cross-site with no permit is quiet even then');
});

test('ERP stays strict on every profile: no sameSite, autosave and beacons from the ERP page end the run', async () => {
  for (const profile of ['desktop', 'kiosk']) {
    const { s, g, blocked, step } = await run({ page: ERP, profile, settings: { writeGate: { kioskSameSite: true } } });
    step('auto');
    const autosave = { url: `${ERP}/web/dataset/call_kw/sale.order/web_save`, method: 'POST', body: JSON.stringify({ params: { model: 'sale.order', method: 'web_save' } }) };
    assert.equal(paused(s, autosave), 'BlockedByClient', profile);
    assert.equal(paused(s, { url: `${ERP}/some/upload`, method: 'POST', body: 'x' }), 'BlockedByClient');
    assert.equal(paused(s, REPORT), 'BlockedByClient');
    assert.equal(blocked.length, 3, `${profile}: every ERP-page block ends the run`);
    assert.equal(g.stats().sameSiteWrites, 0);
    assert.equal(g.stats().quietBlocked, 0);
  }
});

test('netgate check: sameSite never covers an ERP request, an ERP origin, a tainted run or an RPC path', () => {
  const st = (permit, o = {}) => ({ inWindow: true, permit, allow: () => true, apps: APPS, now: 0, ...o });
  const p = () => ({ writes: 0, methods: [], anyWrite: false, sameSite: CANVA });
  assert.equal(check({ url: `${CANVA}/save`, method: 'POST', postData: 'x' }, st(p())), 'continue');
  // a sibling of www. is covered (review R2-2: www.canva.com covers api.canva.com) ...
  assert.equal(check({ url: 'https://api.canva.com/save', method: 'POST', postData: 'x' }, st(p())), 'continue');
  // ... but other siblings are not merged (no Public Suffix List; never merges unrelated sites)
  const app = () => ({ ...p(), sameSite: 'https://app.example.com' });
  assert.deepEqual(check({ url: 'https://api.example.com/save', method: 'POST', postData: 'x' }, st(app())), { fail: 'NET_BLOCKED', why: 'no_permit' });
  // an ERP origin as sameSite is ignored
  assert.deepEqual(check({ url: `${ERP}/x`, method: 'POST', postData: 'x' }, st({ ...p(), sameSite: ERP })).fail, 'NET_BLOCKED');
  // after an ERP read nothing goes free
  assert.deepEqual(check({ url: `${CANVA}/save`, method: 'POST', postData: 'x' }, st(p(), { taint: { tainted: true, origin: ERP } })).why, 'no_permit');
  // an Odoo-shaped RPC off the ERP is still refused
  assert.equal(check({ url: `${CANVA}/web/dataset/call_kw/x/y`, method: 'POST', postData: '{}' }, st(p())).why, 'rpc_off_erp');
  // an expired permit covers nothing
  assert.equal(check({ url: `${CANVA}/save`, method: 'POST', postData: 'x' }, st({ ...p(), expiresAt: 1 }, { now: 2 })).why, 'permit_expired');
  // reported back for the tally
  const s = st(p());
  check({ url: `${CANVA}/save`, method: 'POST', postData: 'x' }, s);
  assert.equal(s.passed, 'same_site');
});

test('tainted desktop run: same-site writes need the permit again', async () => {
  const { s, blocked, step } = await run({ profile: 'desktop', taint: { tainted: true, origin: ERP } });
  step('auto');
  assert.equal(paused(s, AUTOSAVE), 'BlockedByClient');
  assert.equal(blocked.length, 1);
});

test('WebSocket frames are counted per act window, never blocked or read', async () => {
  const { s, g, frames, step } = await run({ profile: 'desktop' });
  s.emit('Network.webSocketFrameSent', { requestId: 'ws1', response: { payloadData: 'outside' } });
  step('auto');
  s.emit('Network.webSocketFrameSent', { requestId: 'ws1', response: { payloadData: 'secret' } });
  s.emit('Network.webSocketFrameSent', { requestId: 'ws1', response: { payloadData: 'secret' } });
  assert.equal(g.closeWindow().wsFrames, 2);
  step('auto');
  s.emit('Network.webSocketFrameSent', { requestId: 'ws1', response: { payloadData: 'x' } });
  assert.equal(g.closeWindow().wsFrames, 1, 'each window has its own count');
  assert.equal(g.stats().wsFrames, 3);
  assert.deepEqual(frames, [{ inWindow: false }, { inWindow: true }, { inWindow: true }, { inWindow: true }]);
  assert.ok(!JSON.stringify(frames).includes('secret'), 'no payload passed on');
  assert.ok(!s.sent.some((m) => /webSocket|Network\.(enable|disable)/.test(m.method)), 'the gate does not touch the Network domain');
  await g.detach();
  s.emit('Network.webSocketFrameSent', {});
  assert.equal(frames.length, 4, 'detach removes the listener');
});

test('a throwing onWsFrame or pageOrigin never stalls the page', async () => {
  const s = fakeSession();
  const blocked = [];
  const g = await attach(s, {
    allow: [CANVA], apps: APPS, onBlocked: (b) => blocked.push(b),
    pageOrigin: () => { throw new Error('boom'); }, onWsFrame: () => { throw new Error('boom'); },
  });
  g.openWindow(null);
  s.emit('Network.webSocketFrameSent', {});
  assert.equal(g.stats().wsFrames, 1);
  assert.equal(paused(s, REPORT), 'BlockedByClient');
  assert.equal(blocked.length, 1, 'no page origin known: the old rule (only Ping/CSP quiet)');
});

test('without pageOrigin the gate keeps the pre-wave-3 rule (only Ping and CSP reports are quiet)', async () => {
  const s = fakeSession();
  const blocked = [];
  const g = await attach(s, { allow: [CANVA], apps: APPS, onBlocked: (b) => blocked.push(b) });
  g.openWindow({ writes: 0, methods: [], anyWrite: false });
  assert.equal(paused(s, REPORT), 'BlockedByClient');
  assert.equal(blocked.length, 1);
  assert.equal(paused(s, { ...REPORT, type: 'Ping' }), 'BlockedByClient');
  assert.equal(blocked.length, 1);
  assert.equal(g.stats().quietBlocked, 1);
});

test('a cross-site write from a child target (third-party iframe) is quiet; a same-site one on a kiosk is not', async () => {
  const s = fakeSession();
  s.id = 'S-PIN';
  const listeners = new Map();
  s.client = {
    send: () => Promise.resolve({}),
    on(ev, fn, sid) {
      const k = `${sid}:${ev}`;
      if (!listeners.has(k)) listeners.set(k, new Set());
      listeners.get(k).add(fn);
      return () => listeners.get(k).delete(fn);
    },
    emit(ev, p, sid) {
      for (const fn of listeners.get(`${sid}:${ev}`) ?? []) fn(p);
    },
  };
  const blocked = [];
  const g = await attach(s, { allow: [CANVA], apps: APPS, onBlocked: (b) => blocked.push(b), pageOrigin: () => CANVA });
  s.client.emit('Target.attachedToTarget', { sessionId: 'S-IF', targetInfo: { targetId: 'IF1', type: 'iframe' }, waitingForDebugger: true }, 'S-PIN');
  await new Promise((r) => setImmediate(r));
  g.openWindow({ writes: 0, methods: [], anyWrite: false });
  s.client.emit('Fetch.requestPaused', { requestId: 'C1', request: { url: 'https://www.youtube.com/api/stats', method: 'POST', postData: 'x' }, resourceType: 'XHR', frameId: 'IF' }, 'S-IF');
  assert.equal(blocked.length, 0);
  s.client.emit('Fetch.requestPaused', { requestId: 'C2', request: { url: `${CANVA}/save`, method: 'POST', postData: 'x' }, resourceType: 'XHR', frameId: 'IF' }, 'S-IF');
  assert.equal(blocked.length, 1);
  assert.equal(g.stats().quietBlocked, 1);
});

// Review R2-1: the same-site pass is per port. frames.sameSite ignores ports
// (right for frames); a write gate must not let a grant for one local app write
// to every other service on that host.
test('R2-1: sameSite covers only the permit\'s own port (localhost, IP and named hosts)', () => {
  const st = (sameSite) => ({ inWindow: true, permit: { writes: 0, methods: [], anyWrite: false, sameSite }, allow: () => true, apps: APPS, now: 0 });
  const post = (url) => ({ url, method: 'POST', postData: 'x' });
  const blocked = { fail: 'NET_BLOCKED', why: 'no_permit' };
  // the judge's probe: a grant for localhost:3000 does not free localhost:9000
  assert.equal(check(post('http://localhost:3000/save'), st('http://localhost:3000')), 'continue');
  assert.deepEqual(check(post('http://localhost:9000/x'), st('http://localhost:3000')), blocked);
  assert.deepEqual(check(post('http://localhost/x'), st('http://localhost:3000')), blocked, 'default port is another port');
  assert.deepEqual(check(post('http://10.0.0.5:11434/api/generate'), st('http://10.0.0.5:8080')), blocked);
  // named hosts: another port is another service; the scheme's default port is the same as none
  assert.deepEqual(check(post('https://a.com:8443/x'), st('https://a.com')), blocked);
  assert.deepEqual(check(post('https://api.a.com:8443/x'), st('https://a.com')), blocked);
  assert.equal(check(post('https://a.com:443/x'), st('https://a.com')), 'continue');
  assert.equal(check(post('https://api.a.com/x'), st('https://a.com:443')), 'continue');
  assert.equal(check(post('https://a.com:8443/x'), st('https://a.com:8443')), 'continue');
  // a malformed sameSite covers nothing
  assert.deepEqual(check(post('https://a.com/x'), st('not an origin')), blocked);
});

test('R2-1 through the gate: a desktop grant for one local app ends the run on a write to another local port', async () => {
  const page = 'http://localhost:3000';
  const s = fakeSession();
  const blocked = [];
  const g = await attach(s, { allow: [page], apps: APPS, onBlocked: (b) => blocked.push(b), pageOrigin: () => page });
  g.openWindow(stepPermit(permitFor({ level: 'auto' }, [], { erp: false }), { gate: 'same_site', erp: false, granted: true, origin: page }));
  assert.equal(paused(s, { url: `${page}/api/save`, method: 'POST', body: 'x' }), 'continue');
  assert.equal(paused(s, { url: 'http://localhost:9000/x', method: 'POST', body: 'x' }), 'BlockedByClient');
  assert.equal(blocked.length, 1, 'same host, other port: loud, never free and never quiet');
  assert.deepEqual(g.closeWindow(), { writes: 0, blocked: 1, quietBlocked: 0, quietWrites: 0, sameSiteWrites: 1, wsFrames: 0 });
});

// Review R2-2: a save from www.x.com to its sibling api.x.com was neither free
// nor loud (quiet), so a lost save could read as done.
test('R2-2: siteRoot drops a leading www. only where that leaves a dotted name', () => {
  assert.equal(siteRoot('https://www.canva.com'), 'https://canva.com');
  assert.equal(siteRoot('https://WWW.Canva.com/design/x?y=1'), 'https://canva.com');
  assert.equal(siteRoot('https://www.example.co.uk:8443/x'), 'https://example.co.uk:8443');
  assert.equal(siteRoot('https://app.canva.com'), 'https://app.canva.com');
  assert.equal(siteRoot('https://www.com'), 'https://www.com', 'www.<one label> is kept');
  assert.equal(siteRoot('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(siteRoot('http://127.0.0.1:8765'), 'http://127.0.0.1:8765');
  assert.equal(siteRoot('https://wwwfoo.com'), 'https://wwwfoo.com');
  for (const bad of ['', null, 'chrome://settings', 'file:///x', 'nope']) assert.equal(siteRoot(bad), null, String(bad));
});

test('R2-2: quietBlock treats www.x.com and api.x.com as one site (never a quiet drop)', () => {
  const xhr = (url) => ({ url, method: 'POST', resourceType: 'XHR' });
  assert.equal(quietBlock(xhr('https://api.canva.com/save'), { pageOrigin: CANVA, erp: false }), false);
  assert.equal(quietBlock(xhr('https://canva.com/save'), { pageOrigin: CANVA, erp: false }), false);
  assert.equal(quietBlock(xhr('https://mail.google.com/sync'), { pageOrigin: 'https://www.google.com', erp: false }), false);
  // unrelated sites and other siblings stay quiet
  assert.equal(quietBlock(xhr(SENTRY), { pageOrigin: CANVA, erp: false }), true);
  assert.equal(quietBlock(xhr('https://api.example.com/x'), { pageOrigin: 'https://app.example.com', erp: false }), true);
});

test('R2-2 through the gate: desktop frees the sibling save; a strict kiosk ends the run loudly', async () => {
  const SIBLING = { url: 'https://api.canva.com/save', method: 'POST', body: '{"ops":[1]}', type: 'Fetch' };
  {
    const { s, g, blocked, step } = await run({ profile: 'desktop' });
    step('auto');
    assert.equal(paused(s, SIBLING), 'continue');
    assert.equal(blocked.length, 0);
    assert.equal(g.closeWindow().sameSiteWrites, 1);
  }
  {
    const { s, g, blocked, step } = await run({ profile: 'kiosk' });
    step('auto');
    assert.equal(paused(s, SIBLING), 'BlockedByClient');
    assert.equal(blocked.length, 1, 'not quiet: the run ends and says why');
    assert.equal(blocked[0].why, 'no_permit');
    assert.equal(g.stats().quietBlocked, 0);
  }
});

test('R2-2: quiet blocks that could be a save are counted apart from beacons (quietWrites)', async () => {
  const { s, g, blocked, step } = await run({ profile: 'desktop' });
  step('auto');
  assert.equal(paused(s, { ...REPORT, type: 'Ping' }), 'BlockedByClient');
  assert.equal(paused(s, { ...REPORT, type: 'CSPViolationReport' }), 'BlockedByClient');
  assert.equal(paused(s, { url: 'https://saves.othersite.example/put', method: 'POST', body: 'x', type: 'XHR' }), 'BlockedByClient');
  assert.equal(paused(s, REPORT), 'BlockedByClient');
  assert.equal(blocked.length, 0);
  const t = g.closeWindow();
  assert.equal(t.quietBlocked, 4);
  assert.equal(t.quietWrites, 2, 'XHR and Fetch only; Ping and CSP reports are not saves');
  assert.equal(g.stats().quietWrites, 2);
});
