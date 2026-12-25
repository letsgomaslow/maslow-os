// Lane connectors (WAVE2.md §4.2): sign-in through the bridge with the URL catcher,
// the auth-host check, the timeout, per-operator folders on a kiosk, and run time
// through the registry (signed out → CONNECTOR_SIGNED_OUT; signed in → tools offered
// by pattern; expired → CONNECTOR_SIGNED_OUT). Uses test/fixtures/fake-bridge.mjs and
// mcp-fake-vendor.mjs on 127.0.0.1 only; no browser is ever opened.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { signIn, signOut, signOutOperator, sweepOperators, signedIn, checkAuthUrl } from '../lib/mcpc/signin.mjs';
import { authDir, catchPath } from '../lib/mcpc/bridge.mjs';
import { loadCatalog, reconcileTools } from '../lib/mcpc/catalog.mjs';
import { createMcpRegistry } from '../lib/mcpc/registry.mjs';
import { startFakeVendor, CANVA_TOOLS, MIRO_TOOLS } from './fixtures/mcp-fake-vendor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_BRIDGE = join(HERE, 'fixtures', 'fake-bridge.mjs');
const bridge = { ok: true, bin: FAKE_BRIDGE, client: FAKE_BRIDGE, version: '0.19.0' };
const cat = loadCatalog();
let vendor;
const outputs = []; // every result and error message, scanned for token text at the end

before(async () => { vendor = await startFakeVendor(); });
after(async () => { await vendor.close(); });

const tmp = () => mkdtempSync(join(tmpdir(), 'hands-signin-'));
const envIn = (d) => ({ HOME: d, PATH: process.env.PATH, MASLOW_HANDS_STATE_DIR: join(d, 'state'), MASLOW_HANDS_RUNTIME_DIR: join(d, 'run') });
/** A test entry: the real catalog entry pointed at the fake vendor; `auth` sets the sign-in page. */
const entryFor = (id, auth) => ({ ...cat[id], url: `${vendor.base}/${id}${auth ? `?auth=${encodeURIComponent(auth)}` : ''}` });
/** Stand-in for the person: finishes the sign-in at the redirect_uri the page carries. */
const person = (opened) => async (url) => {
  opened.push(url);
  const redirect = new URL(url).searchParams.get('redirect_uri');
  const r = await fetch(`${redirect}?code=abc&state=s1`);
  assert.equal(r.status, 200);
};

test('checkAuthUrl: https on an auth host (or under it) only', () => {
  assert.ok(checkAuthUrl('https://www.canva.com/api/oauth/authorize?x=1', cat.canva));
  assert.ok(checkAuthUrl('https://canva.com/a', cat.canva));
  assert.ok(checkAuthUrl('https://miro.com/oauth/authorize', cat.miro));
  for (const u of ['http://www.canva.com/', 'https://evilcanva.com/', 'https://canva.com.evil.net/', 'https://u:p@canva.com/',
    'https://canva.com:8443/', 'javascript:alert(1)', 'https://miro.com/', '', null, `https://canva.com/${'a'.repeat(5000)}`]) {
    assert.equal(checkAuthUrl(u, cat.canva), false, String(u).slice(0, 40));
  }
});

test('signIn (desktop): the bridge asks for a browser, the catcher catches it, Hands opens it, tools are counted', async () => {
  const d = tmp();
  const env = envIn(d);
  const opened = [];
  const r = await signIn('canva', { entry: entryFor('canva'), bridge, env, open: person(opened), timeoutMs: 15000 });
  outputs.push(JSON.stringify(r));
  assert.deepEqual({ ok: r.ok, tools: r.tools }, { ok: true, tools: CANVA_TOOLS.length });
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^https:\/\/www\.canva\.com\/api\/oauth\/authorize\?/);
  assert.ok(signedIn('canva', { env }));
  assert.equal(statSync(authDir('canva', { env })).mode & 0o777, 0o700);
  assert.ok(!existsSync(catchPath('canva', env)), 'the caught URL is not left behind');
  // Hub then saves reconcileTools(spec, names): Canva's unmatched names wait for the owner
  const rec = reconcileTools({ catalog: 'canva', tools: {} }, r.names, { catalog: cat });
  assert.deepEqual(rec.pendingTools, ['import-design-from-url', 'resolve-shortlink']);

  // already signed in: no page is opened again
  const again = [];
  const r2 = await signIn('canva', { entry: entryFor('canva'), bridge, env, open: person(again), timeoutMs: 15000 });
  assert.equal(r2.ok, true);
  assert.equal(again.length, 0);

  assert.deepEqual(await signOut('canva', { env }), { removed: true });
  assert.equal(signedIn('canva', { env }), false);
  assert.ok(!existsSync(authDir('canva', { env })));
  assert.deepEqual(await signOut('canva', { env }), { removed: false });
  rmSync(d, { recursive: true });
});

test('signIn: a sign-in page off the auth hosts is never opened (AUTH_HOST) and nothing is kept', async () => {
  const d = tmp();
  const env = envIn(d);
  const opened = [];
  const r = await signIn('canva', { entry: entryFor('canva', 'https://canva.com.evil.example/authorize'), bridge, env, open: person(opened), timeoutMs: 15000 });
  outputs.push(JSON.stringify(r));
  assert.deepEqual(r, { ok: false, code: 'AUTH_HOST' });
  assert.equal(opened.length, 0);
  assert.equal(signedIn('canva', { env }), false);
  assert.ok(!existsSync(authDir('canva', { env })), 'a failed first sign-in leaves no folder');
  rmSync(d, { recursive: true });
});

test('signIn: nobody finishes the sign-in → SIGN_IN_TIMEOUT, bridge stopped, folder removed', async () => {
  const d = tmp();
  const env = envIn(d);
  const opened = [];
  const r = await signIn('miro', { entry: entryFor('miro', 'https://miro.com/oauth/authorize'), bridge, env, open: async (u) => { opened.push(u); }, timeoutMs: 1500 });
  outputs.push(JSON.stringify(r));
  assert.deepEqual(r, { ok: false, code: 'SIGN_IN_TIMEOUT' });
  assert.equal(opened.length, 1);
  assert.ok(!existsSync(authDir('miro', { env })));
  rmSync(d, { recursive: true });
});

test('signIn: no bridge → NO_BRIDGE; kiosk without the on-site opener → refused', async () => {
  const d = tmp();
  const env = envIn(d);
  assert.deepEqual(await signIn('canva', { entry: cat.canva, env }), { ok: false, code: 'NO_BRIDGE', why: 'NOT_INSTALLED' });
  assert.deepEqual(await signIn('canva', { entry: cat.canva, env, profile: 'kiosk', operator: 'aaaa1111' }),
    { ok: false, code: 'SIGN_IN_FAILED', why: 'KIOSK_ON_SITE' });
  rmSync(d, { recursive: true });
});

test('kiosk: one token folder per operator; staff Done removes all of that operator only; stale ones swept', async () => {
  const d = tmp();
  const env = envIn(d);
  const opA = 'aaaa1111bbbb';
  const opB = 'cccc2222dddd';
  for (const [id, op] of [['canva', opA], ['miro', opA], ['canva', opB]]) {
    const r = await signIn(id, { entry: entryFor(id, id === 'miro' ? 'https://miro.com/oauth/authorize' : undefined), bridge, env, profile: 'kiosk', operator: op, open: person([]), timeoutMs: 15000 });
    outputs.push(JSON.stringify(r));
    assert.equal(r.ok, true, `${id} ${op}`);
  }
  assert.ok(signedIn('canva', { env, profile: 'kiosk', operator: opA }));
  assert.ok(signedIn('canva', { env, profile: 'kiosk', operator: opB }));
  assert.equal(signedIn('canva', { env }), false, 'a kiosk login is not a desktop login');
  assert.ok(authDir('canva', { env, profile: 'kiosk', operator: opA }).startsWith(join(d, 'run')), 'kiosk tokens live in the runtime dir');

  const killed = [];
  const out = await signOutOperator({ env, operator: opA, kill: (id) => killed.push(id) });
  assert.deepEqual(out.removed.sort(), ['canva', 'miro']);
  assert.deepEqual(killed.sort(), ['canva', 'miro']);
  assert.equal(signedIn('canva', { env, profile: 'kiosk', operator: opA }), false);
  assert.ok(signedIn('canva', { env, profile: 'kiosk', operator: opB }), 'the other operator is untouched');

  mkdirSync(join(d, 'run', 'mcp-auth', 'op-eeee3333'), { recursive: true });
  assert.deepEqual(sweepOperators({ env, keep: [opB] }), ['eeee3333']);
  assert.deepEqual(readdirSync(join(d, 'run', 'mcp-auth')), [`op-${opB}`]);
  rmSync(d, { recursive: true });
});

const connSpec = (id, o = {}) => ({ id, label: cat[id].label, transport: 'stdio', argv: ['/usr/bin/node', FAKE_BRIDGE], enabled: true, tools: {}, audience: 'staff', catalog: id, authScope: 'self', pendingTools: [], ...o });
const testCatalog = () => ({ canva: entryFor('canva'), miro: entryFor('miro', 'https://miro.com/oauth/authorize') });

test('registry: a signed-out connector is not started (CONNECTOR_SIGNED_OUT); no bridge → NO_BRIDGE', async () => {
  const d = tmp();
  const env = envIn(d);
  let spawned = 0;
  const spawn = () => { spawned += 1; throw new Error('must not spawn'); };
  const reg = createMcpRegistry({ servers: [connSpec('canva')], audience: 'staff', profile: 'desktop', deps: { env, spawn }, connectors: { catalog: testCatalog(), bridge } });
  const s = await reg.start();
  assert.deepEqual(s, { connected: [], errors: [{ id: 'canva', code: 'CONNECTOR_SIGNED_OUT' }] });
  assert.equal(spawned, 0);
  await reg.close();

  const reg2 = createMcpRegistry({ servers: [connSpec('canva')], audience: 'staff', profile: 'desktop', deps: { env, spawn } });
  assert.deepEqual((await reg2.start()).errors, [{ id: 'canva', code: 'NO_BRIDGE' }]);
  // visitors on a kiosk never get a connector
  const reg3 = createMcpRegistry({ servers: [connSpec('canva')], audience: 'public', profile: 'kiosk', deps: { env, spawn }, connectors: { catalog: testCatalog(), bridge } });
  assert.deepEqual(await reg3.start(), { connected: [], errors: [] });
  rmSync(d, { recursive: true });
});

test('registry: signed in → tools offered by pattern, owner classes win, pending held, calls go through', async () => {
  const d = tmp();
  const env = envIn(d);
  const r = await signIn('miro', { entry: testCatalog().miro, bridge, env, open: person([]), timeoutMs: 15000 });
  assert.equal(r.ok, true);
  assert.equal(r.tools, MIRO_TOOLS.length);
  const spec = connSpec('miro', { tools: { board_show: 'block' }, pendingTools: [] });
  const reg = createMcpRegistry({ servers: [spec], audience: 'staff', profile: 'desktop', deps: { env }, connectors: { catalog: testCatalog(), bridge } });
  const s = await reg.start();
  assert.deepEqual(s, { connected: ['miro'], errors: [] });
  const names = reg.decls().map((x) => x.name);
  assert.ok(names.includes('m_miro_canvas_create_from_svg'));
  assert.ok(names.includes('m_miro_content_search'));
  assert.ok(!names.includes('m_miro_board_show'), 'owner block wins over the read pattern');
  assert.ok(!names.includes('m_miro_image_get_upload_url'), 'pattern block is not offered');
  assert.ok(!names.includes('m_miro_canvas_load_format_skill'), 'unmatched is not offered');
  assert.equal(reg.resolve('m_miro_canvas_create_from_svg').level, 'confirm');
  assert.equal(reg.resolve('m_miro_content_search').level, 'auto');
  assert.equal(reg.resolve('m_miro_board_share').category, 'outboundSend');
  assert.equal(reg.resolve('m_miro_section_delete').level, 'block', 'the floor blocks deletion');
  assert.deepEqual(reg.unclassed(), { miro: ['canvas_load_format_skill'] });
  const res = await reg.call('m_miro_content_search', { q: 'x' });
  outputs.push(JSON.stringify(res));
  assert.equal(res.text, 'miro did content_search');
  await reg.close();
  rmSync(d, { recursive: true });
});

test('registry: an expired sign-in (the bridge asks for a browser at run time) → CONNECTOR_SIGNED_OUT; nothing opens', async () => {
  const d = tmp();
  const env = envIn(d);
  const store = join(authDir('canva', { env }), 'mcp-remote-v1');
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, 'fake_tokens.json'), 'expired');
  const reg = createMcpRegistry({ servers: [connSpec('canva')], audience: 'staff', profile: 'desktop', deps: { env, initTimeoutMs: 1500 }, connectors: { catalog: testCatalog(), bridge } });
  const s = await reg.start();
  assert.deepEqual(s.errors, [{ id: 'canva', code: 'CONNECTOR_SIGNED_OUT' }]);
  assert.ok(!existsSync(catchPath('canva', env)), 'the caught URL is consumed, never opened');
  await reg.close();
  rmSync(d, { recursive: true });
});

test('no token text reaches any result, error, or file Hands writes', () => {
  const all = outputs.join('\n');
  assert.ok(outputs.length >= 6);
  assert.ok(!/SECRET-TOKEN/.test(all), 'a token leaked into an output');
  // the engine source never opens the bridge's token files
  for (const f of ['signin.mjs', 'bridge.mjs', 'registry.mjs', 'catalog.mjs']) {
    const src = readFileSync(join(HERE, '..', 'lib', 'mcpc', f), 'utf8');
    assert.ok(!/readFileSync\([^)]*(tokens|dir\b|authDir)/.test(src), `${f} reads inside the token folder`);
  }
});
