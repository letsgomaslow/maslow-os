// Connections v1: Maslow Connect entries in the MCP registry, the read-only tool rule, the
// owner/kiosk/staff matrix, the dark launcher, the one merged list and the stub launcher.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validateMcpServers, serversFor, offeredTools, createMcpRegistry } from '../lib/mcpc/registry.mjs';
import { specEnv } from '../lib/mcpc/stdio.mjs';
import { connectServer } from '../lib/mcpc/client.mjs';
import { validate as validateSettings } from '../lib/settings.mjs';
import {
  connectReadTool, connectState, composioStatus, parseConnectList, mergedConnections, launcherArgv, connectServerId, NEEDS_TIER, ID_TOO_LONG,
  isConnectName, CONNECT_BIN, LAUNCHER_VERIFIED, NEEDS_LAUNCHER, trustedBinary,
} from '../lib/connect/connect.mjs';

const cx = (o = {}) => ({
  id: 'cx-gdrive', label: 'Google Drive', transport: 'stdio', argv: launcherArgv('gdrive'), enabled: true,
  tools: { GOOGLEDRIVE_LIST_FILES: 'read', GOOGLEDRIVE_DELETE_FILE: 'read' }, audience: 'owner', source: 'connect', connectId: 'gdrive', ...o,
});
const local = (o = {}) => ({ id: 'docs', label: 'Docs', transport: 'stdio', argv: ['/usr/bin/docs-mcp'], enabled: true, tools: { search: 'read' }, audience: 'all', ...o });
const RO = { readOnlyHint: true };

test('read-only rule: readOnlyHint true AND a read name; unknown, unhinted or write words are not offered', () => {
  for (const n of ['GOOGLEDRIVE_LIST_FILES', 'GMAIL_FETCH_EMAILS', 'GOOGLECALENDAR_EVENTS_LIST', 'list_files', 'getUser', 'search-docs', 'read_page']) {
    assert.equal(connectReadTool({ name: n, annotations: RO }), true, n);
  }
  for (const n of ['GMAIL_SEND_EMAIL', 'GMAIL_GET_OR_CREATE_LABEL', 'list_and_delete', 'GOOGLEDRIVE_UPLOAD_FILE', 'fetch_token',
    'COMPOSIO_EXECUTE_TOOL', 'run_query', 'files', 'GMAIL_CREATE_EMAIL_DRAFT', 'getAuthUrl', 'COMPOSIO_SEARCH_TOOLS_THEN_EXECUTE']) {
    assert.equal(connectReadTool({ name: n, annotations: RO }), false, n);
  }
  assert.equal(connectReadTool({ name: 'list_files' }), false, 'no annotations: not offered');
  assert.equal(connectReadTool({ name: 'list_files', annotations: {} }), false, 'no readOnlyHint: not offered');
  assert.equal(connectReadTool({ name: 'list_files', annotations: { readOnlyHint: false } }), false);
  assert.equal(connectReadTool({ name: 'list_files', annotations: { readOnlyHint: true, destructiveHint: true } }), false);
});

test('validation: a Connect entry has the fixed launcher, the owner audience, read classes only; others cannot pose as one', () => {
  assert.deepEqual(validateMcpServers([cx(), local()]), []);
  const bad = (o, re) => {
    const errs = validateMcpServers([o]);
    assert.ok(errs.some((e) => re.test(e)), `${JSON.stringify(o)} → ${JSON.stringify(errs)}`);
  };
  bad(cx({ argv: ['/usr/bin/maslow-connect', 'servers', 'run', 'other'] }), /only the Maslow Connect launcher/);
  bad(cx({ argv: ['/usr/local/bin/maslow-connect', 'servers', 'run', 'gdrive'] }), /only the Maslow Connect launcher/);
  bad(cx({ argv: [...launcherArgv('gdrive'), '--token', 'x'] }), /only the Maslow Connect launcher/);
  bad(cx({ transport: 'http', url: 'https://relay.example/mcp', argv: undefined }), /launcher/);
  bad(cx({ audience: 'staff' }), /owner only/);
  bad(cx({ audience: undefined }), /owner only/);
  bad(cx({ id: 'cx-other' }), /cx-<connectId>/);
  bad(cx({ connectId: 'Bad id' }), /connectId/);
  bad(cx({ tools: { GMAIL_SEND_EMAIL: 'send' } }), /read only/);
  bad(cx({ tools: { X: 'edit' } }), /read only/);
  bad(cx({ catalog: 'canva', authScope: 'self' }), /not a built-in connector/);
  bad(cx({ schemas: { a: {} } }), /schemas: unknown key/);
  bad(cx({ inputSchema: {} }), /inputSchema: unknown key/);
  bad(local({ audience: 'owner' }), /owner is only for Maslow Connect/);
  bad(local({ connectId: 'x' }), /connectId: only for source connect/);
  bad(local({ id: 'cx-fake' }), /kept for Maslow Connect/);
  bad(local({ id: 'cx' }), /kept for Maslow Connect/);
  bad(local({ source: 'composio' }), /source: local or connect/);
  // the whole settings file takes the new keys (the engine lands before any writer of them, C3)
  const s = { schemaVersion: 1, enabled: true, mode: 'do', allowedSites: [], provider: { name: 'openrouter', model: 'x/y', dataTier: 'paid' },
    profile: 'desktop', mcpServers: [cx()] };
  const errs = validateSettings(s).errors ?? [];
  assert.ok(!errs.some((e) => /mcpServers/.test(e)), JSON.stringify(errs));
  assert.ok((validateSettings({ ...s, mcpServers: [cx({ schemas: {} })] }).errors ?? []).some((e) => /schemas: unknown key/.test(e)), 'no tool schemas in settings');
});

test('serversFor matrix: Connect only for the desktop owner in a Hub/overlay run; never kiosk, staff or other agents', () => {
  const list = [cx(), local(), local({ id: 'staffonly', audience: 'staff' })];
  const ids = (o) => serversFor(list, o).map((s) => s.id);
  assert.deepEqual(ids({ audience: 'owner', profile: 'desktop', owner: true }), ['cx-gdrive', 'docs']);
  assert.deepEqual(ids({ audience: 'owner', profile: 'desktop', owner: false }), ['docs'], 'another agent\'s run: no accounts');
  assert.deepEqual(ids({ audience: 'owner', profile: 'desktop' }), ['docs'], 'default is no accounts');
  assert.deepEqual(ids({ audience: 'public', profile: 'desktop', owner: true }), ['docs'], 'a public brain slot: no accounts');
  assert.deepEqual(ids({ audience: 'staff', profile: 'kiosk', owner: true }), ['docs', 'staffonly'], 'kiosk staff: never Connect');
  assert.deepEqual(ids({ audience: 'staff', profile: 'desktop', owner: true }), ['docs', 'staffonly'], 'staff is a kiosk concept');
  assert.deepEqual(ids({ audience: 'public', profile: 'kiosk', owner: true }), [], 'kiosk visitors: nothing, as before');
  assert.deepEqual(ids({ audience: 'owner', profile: 'kiosk', owner: true }), [], 'kiosk owner: nothing');
  // M3: the owner fix stays scoped to Connect: staff-only entries do not open to the desktop owner
  assert.ok(!ids({ audience: 'owner', profile: 'desktop', owner: true }).includes('staffonly'));
  assert.deepEqual(serversFor([cx({ enabled: false })], { audience: 'owner', profile: 'desktop', owner: true }), []);
});

test('offeredTools: a Connect tool needs the owner\'s read class AND live readOnlyHint AND a read name', () => {
  const tools = [
    { name: 'GOOGLEDRIVE_LIST_FILES', annotations: RO, inputSchema: { type: 'object', properties: { folder: { type: 'string' } } } },
    { name: 'GOOGLEDRIVE_DELETE_FILE', annotations: RO }, // owner listed it as read: the name still refuses it
    { name: 'GOOGLEDRIVE_FIND_FILE', annotations: RO }, // not listed by the owner
    { name: 'GOOGLEDRIVE_SEARCH', annotations: {} },
  ];
  const o = offeredTools(cx({ tools: { GOOGLEDRIVE_LIST_FILES: 'read', GOOGLEDRIVE_DELETE_FILE: 'read', GOOGLEDRIVE_SEARCH: 'read' } }), tools);
  assert.deepEqual(o.decls.map((d) => d.name), ['m_cx_gdrive_GOOGLEDRIVE_LIST_FILES']);
  assert.equal(o.riskOf('m_cx_gdrive_GOOGLEDRIVE_LIST_FILES'), 'read');
  assert.match(o.decls[0].description, /account data only/);
  assert.ok(isConnectName(o.decls[0].name));
  // the server drops its readOnlyHint later: no longer offered
  assert.deepEqual(offeredTools(cx(), [{ name: 'GOOGLEDRIVE_LIST_FILES', annotations: { readOnlyHint: false } }]).decls, []);
  // a 'block' class is never offered
  assert.deepEqual(offeredTools(cx({ tools: { GOOGLEDRIVE_LIST_FILES: 'block' } }), tools).decls, []);
});

function fakeConnect() {
  const made = [];
  const connect = async (spec) => {
    const conn = {
      spec, calls: [],
      tools: () => (spec.source === 'connect' ? [{ name: 'GOOGLEDRIVE_LIST_FILES', annotations: RO }] : Object.keys(spec.tools).map((name) => ({ name, annotations: {} }))),
      async call(name, args) { conn.calls.push([name, args]); return { text: 'files', isError: false }; },
      onChange() {}, async close() { conn.closed = true; }, alive: () => !conn.closed,
    };
    made.push(conn);
    return conn;
  };
  return { connect, made };
}

test('registry: Connect entries stay dark until the launcher is verified (CONNECT_LAUNCHER_NEEDED)', async () => {
  assert.equal(LAUNCHER_VERIFIED, false, 'v1 ships with the launcher unverified');
  const { connect, made } = fakeConnect();
  const reg = createMcpRegistry({ servers: [cx()], audience: 'owner', profile: 'desktop', owner: true, connect,
    connectState: { ok: false, code: 'CONNECT_LAUNCHER_NEEDED', why: NEEDS_LAUNCHER } });
  const st = await reg.start();
  assert.deepEqual(st, { connected: [], errors: [{ id: 'cx-gdrive', code: 'CONNECT_LAUNCHER_NEEDED' }] });
  assert.equal(made.length, 0, 'nothing was started');
  assert.deepEqual(reg.decls(), []);
  // no connectState at all: also dark
  const reg2 = createMcpRegistry({ servers: [cx()], audience: 'owner', profile: 'desktop', owner: true, connect });
  assert.equal((await reg2.start()).errors[0].code, 'CONNECT_UNAVAILABLE');
});

test('registry: with a verified launcher the fixed argv starts, resolve says connect, decls can leave it out, stopConnect', async () => {
  const { connect, made } = fakeConnect();
  const reg = createMcpRegistry({ servers: [cx(), local()], audience: 'owner', profile: 'desktop', owner: true, connect, connectState: { ok: true } });
  await reg.start();
  const spec = made.find((c) => c.spec.id === 'cx-gdrive').spec;
  assert.deepEqual(spec.argv, [CONNECT_BIN, 'servers', 'run', 'gdrive']);
  assert.equal(spec.connectBus, true);
  const r = reg.resolve('m_cx_gdrive_GOOGLEDRIVE_LIST_FILES');
  assert.equal(r.source, 'connect');
  assert.equal(r.category, 'dataRead');
  assert.equal(reg.resolve('m_docs_search').source, undefined, 'a local entry carries no source');
  assert.ok(reg.decls().some((d) => isConnectName(d.name)));
  assert.ok(!reg.decls({ connect: false }).some((d) => isConnectName(d.name)));
  assert.deepEqual(await reg.stopConnect(), ['cx-gdrive']);
  assert.equal(reg.resolve('m_cx_gdrive_GOOGLEDRIVE_LIST_FILES'), null);
  await reg.close();
});

test('stdio env: only the Connect launcher gets the session bus, in its standard form; never passed through', () => {
  const env = { PATH: '/usr/bin', HOME: '/home/u', XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'tcp:host=evil', OPENROUTER_API_KEY: 'k' };
  assert.equal(specEnv({}, env).DBUS_SESSION_BUS_ADDRESS, undefined);
  assert.equal(specEnv({ connectBus: true }, env).DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
  assert.equal(specEnv({ connectBus: true }, { ...env, XDG_RUNTIME_DIR: '/tmp/x;y' }).DBUS_SESSION_BUS_ADDRESS, undefined);
  assert.equal(specEnv({ connectBus: true }, env).OPENROUTER_API_KEY, undefined);
});

test('connectState: missing → unavailable; not root-owned → untrusted; unverified → needs launcher; Composio stays off', (t) => {
  const d = mkdtempSync(join(tmpdir(), 'hands-cx-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  assert.equal(connectState({ path: join(d, 'nope') }).code, 'CONNECT_UNAVAILABLE');
  const bin = join(d, 'maslow-connect');
  writeFileSync(bin, '#!/bin/sh\n');
  chmodSync(bin, 0o755);
  assert.equal(trustedBinary({ path: bin }), process.getuid?.() === 0);
  if (process.getuid?.() !== 0) assert.equal(connectState({ path: bin, verified: true }).code, 'CONNECT_UNTRUSTED');
  const rootFs = { statSync: () => ({ isFile: () => true, uid: 0, mode: 0o100755 }) };
  assert.deepEqual(connectState({ fs: rootFs }), { ok: false, code: 'CONNECT_LAUNCHER_NEEDED', why: NEEDS_LAUNCHER });
  assert.deepEqual(connectState({ fs: rootFs, verified: true }), { ok: true });
  const writable = { statSync: () => ({ isFile: () => true, uid: 0, mode: 0o100777 }) };
  assert.equal(connectState({ fs: writable, verified: true }).code, 'CONNECT_UNTRUSTED');
  const c = composioStatus(connectState({ fs: rootFs }));
  assert.deepEqual(c, { enabled: false, state: 'needs-launcher', why: 'needs maslow-connect servers run launcher' });
  assert.deepEqual(composioStatus({ ok: false, code: 'CONNECT_UNAVAILABLE', why: 'Maslow Connect is not installed' }),
    { enabled: false, state: 'unavailable', why: 'Maslow Connect is not installed; then it needs maslow-connect servers run launcher' });
});

test('one list: Connect\'s servers first, Hands\' connectors.json merged in once, stale Hands entries shown', () => {
  const connect = parseConnectList({
    schemaVersion: 1,
    servers: [
      { id: 'apps', name: 'Your accounts', source: 'builtin', transport: { type: 'stdio', command: '/secret/path', env: { KEY: 'x' } } },
      { id: 'miro', name: 'Miro', transport: { type: 'http', url: 'https://mcp.miro.com/?token=abc' } },
      { id: 'BAD id', name: 'x' },
    ],
  });
  assert.deepEqual(connect.map((c) => c.id), ['apps', 'miro']);
  assert.ok(!JSON.stringify(connect).includes('secret') && !JSON.stringify(connect).includes('token'), 'no command, URL or env kept');
  assert.equal(connect[0].composio, true);
  assert.equal(parseConnectList({ schemaVersion: 2, servers: [] }), null);
  const catalog = { canva: { label: 'Canva' }, miro: { label: 'Miro' } };
  const servers = [cx({ id: 'cx-apps', connectId: 'apps', argv: launcherArgv('apps') }), cx(), { id: 'canva', catalog: 'canva', enabled: true, tools: { a: 'read' } }];
  const m = mergedConnections({ connect, catalog, servers, profile: 'desktop', state: { ok: false, code: 'CONNECT_LAUNCHER_NEEDED', why: NEEDS_LAUNCHER } });
  assert.deepEqual(m.rows.map((r) => `${r.from}:${r.id}`), ['connect:apps', 'connect:miro', 'hands:canva', 'connect:gdrive']);
  assert.equal(m.connect, 'needs-launcher');
  assert.equal(m.composio.enabled, false);
  assert.equal(m.rows[0].hands.id, 'cx-apps');
  assert.equal(m.rows[0].usable, false);
  assert.equal(m.rows[0].why, NEEDS_LAUNCHER);
  assert.equal(m.rows[2].hands.id, 'canva', 'Canva keeps its Hands entry (the compatibility read)');
  assert.equal(m.rows[3].why, 'not in Maslow Connect any more');
  // Connect not installed: Hands' own rows only
  const none = mergedConnections({ connect: null, catalog, servers: [], profile: 'desktop' });
  assert.deepEqual(none.rows.map((r) => r.id), ['canva', 'miro']);
  assert.equal(none.connect, 'unavailable');
  // kiosk: Connect rows never usable
  const k = mergedConnections({ connect, catalog, servers: [], profile: 'kiosk', state: { ok: true } });
  assert.ok(k.rows.filter((r) => r.from === 'connect').every((r) => r.usable === false && r.why === 'desktop only'));
  assert.equal(connectServerId('gdrive'), 'cx-gdrive');
  assert.equal(connectServerId('x'.repeat(22)), null, 'too long for a Hands id');
  // review 2026-12-27: a launcher that works is not enough; the owner's brain must be able to hold
  // account data (floor.accountTierOk: not a free brain; the Claude Code plan may since the owner's
  // 2026-12-27 decision), and the id must fit a Hands id
  const long = parseConnectList({ schemaVersion: 1, servers: [{ id: 'google-calendar-workspace', name: 'Calendar' }, { id: 'gdrive', name: 'Drive' }] });
  assert.equal(long.length, 2, 'Connect lists ids up to 40 characters');
  const plan = mergedConnections({ connect: long, profile: 'desktop', state: { ok: true } });
  assert.deepEqual(plan.rows.map((r) => [r.id, r.usable, r.why]), [['google-calendar-workspace', false, ID_TOO_LONG], ['gdrive', false, NEEDS_TIER]]);
  const paid = mergedConnections({ connect: long, profile: 'desktop', state: { ok: true }, tierOk: true });
  assert.deepEqual(paid.rows.map((r) => [r.id, r.usable, r.why]), [['google-calendar-workspace', false, ID_TOO_LONG], ['gdrive', true, null]]);
});

test('stub launcher end to end: a real stdio child speaks MCP; only the read tool is offered and called', async (t) => {
  const d = mkdtempSync(join(tmpdir(), 'hands-cxstub-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const stub = join(d, 'stub.mjs');
  writeFileSync(stub, `
process.stdin.setEncoding('utf8'); let buf = '';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
  const m = JSON.parse(line); if (m.id === undefined) continue;
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stub' } } });
  else if (m.method === 'tools/list') out({ jsonrpc: '2.0', id: m.id, result: { tools: [
    { name: 'GOOGLEDRIVE_LIST_FILES', description: 'List files', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'GOOGLEDRIVE_DELETE_FILE', description: 'Delete', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'GMAIL_SEND_EMAIL', description: 'Send', inputSchema: { type: 'object', properties: {} }, annotations: { destructiveHint: false } } ] } });
  else if (m.method === 'tools/call') out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'bus=' + (process.env.DBUS_SESSION_BUS_ADDRESS || '') + ' tool=' + m.params.name }] } });
  else out({ jsonrpc: '2.0', id: m.id, result: {} }); } });
`);
  // the stub stands in for the launcher: the registry still hands it the fixed spec (argv swapped here only)
  const connect = (spec, deps) => connectServer({ ...spec, argv: [process.execPath, stub] }, deps);
  const env = { PATH: process.env.PATH, HOME: d, XDG_RUNTIME_DIR: '/run/user/4242', MASLOW_HANDS_RUNTIME_DIR: d };
  const reg = createMcpRegistry({
    servers: [cx({ tools: { GOOGLEDRIVE_LIST_FILES: 'read', GOOGLEDRIVE_DELETE_FILE: 'read', GMAIL_SEND_EMAIL: 'read' } })],
    audience: 'owner', profile: 'desktop', owner: true, connect, connectState: { ok: true }, deps: { env },
  });
  t.after(() => reg.close());
  const st = await reg.start();
  assert.deepEqual(st.errors, []);
  assert.deepEqual(reg.decls().map((x) => x.name), ['m_cx_gdrive_GOOGLEDRIVE_LIST_FILES']);
  const r = await reg.call('m_cx_gdrive_GOOGLEDRIVE_LIST_FILES', {});
  assert.match(r.text, /bus=unix:path=\/run\/user\/4242\/bus tool=GOOGLEDRIVE_LIST_FILES/);
  await assert.rejects(reg.call('m_cx_gdrive_GMAIL_SEND_EMAIL', {}), { code: 'MCP_UNKNOWN_TOOL' });
});

test('hands connections: the CLI takes only --json', async () => {
  const { parseArgs } = await import('../bin/hands.mjs');
  assert.deepEqual(parseArgs(['connections']), { cmd: 'connections' });
  assert.deepEqual(parseArgs(['connections', '--json']), { cmd: 'connections' });
  assert.ok(parseArgs(['connections', 'add', 'x']).error);
});
