// Lane connectors (WAVE2.md §4): the catalog, pattern classes against both vendors'
// current tool names, reconcileTools, and the new mcpServers fields.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CATALOG_IDS, loadCatalog, validateCatalog, classByPattern, specFromCatalog, reconcileTools,
} from '../lib/mcpc/catalog.mjs';
import { validateMcpServers, offeredTools, ownerClass, unclassedTools } from '../lib/mcpc/registry.mjs';
import { CANVA_TOOLS, CANVA_EXPECT, MIRO_TOOLS, MIRO_EXPECT } from './fixtures/mcp-fake-vendor.mjs';

const cat = loadCatalog();

// Wave 3 (WAVE3.md §2.3): Canva's editing-transaction steps are 'staged' (no card);
// commit-editing-transaction stays 'edit' (one card per commit).
const CANVA_EXPECT3 = Object.freeze({
  ...CANVA_EXPECT,
  'start-editing-transaction': 'staged', 'perform-editing-operations': 'staged', 'cancel-editing-transaction': 'staged',
  'commit-editing-transaction': 'edit',
});
const bridge = { ok: true, bin: '/home/u/.local/share/maslow-hands/bridges/mcp-remote-0.19.0/node_modules/mcp-remote/dist/proxy.js' };

test('loadCatalog: the shipped connectors.json is valid and has Canva and Miro', () => {
  assert.deepEqual(Object.keys(cat).sort(), [...CATALOG_IDS].sort());
  assert.equal(cat.canva.url, 'https://mcp.canva.com/mcp');
  assert.equal(cat.miro.url, 'https://mcp.miro.com/');
  assert.deepEqual(cat.canva.authHosts, ['canva.com']);
  assert.deepEqual(cat.miro.authHosts, ['miro.com']);
  assert.notEqual(cat.canva.port, cat.miro.port, 'two sign-ins at once need two callback ports');
  for (const e of Object.values(cat)) {
    assert.equal(e.audience, 'staff');
    assert.deepEqual(e.envKeys, ['MCP_REMOTE_CONFIG_DIR']);
  }
});

test('validateCatalog: every bad field is named', () => {
  const good = () => JSON.parse(JSON.stringify({ version: 1, connectors: { canva: { label: 'Canva', url: 'https://mcp.canva.com/mcp', authHosts: ['canva.com'], port: 3334, envKeys: ['MCP_REMOTE_CONFIG_DIR'], audience: 'staff', patterns: { read: ['^get-'] } } } }));
  assert.deepEqual(validateCatalog(good()), []);
  const bad = (edit, re) => {
    const o = good();
    edit(o.connectors.canva, o);
    const errs = validateCatalog(o);
    assert.ok(errs.some((e) => re.test(e)), JSON.stringify(errs));
  };
  bad((e, o) => { o.version = 2; }, /version/);
  bad((e, o) => { o.connectors.slack = { ...e }; }, /slack: not a built-in/);
  bad((e) => { e.url = 'http://mcp.canva.com/mcp'; }, /\.url:/);
  bad((e) => { e.url = 'https://u:p@mcp.canva.com/'; }, /\.url:/);
  bad((e) => { e.authHosts = []; }, /authHosts/);
  bad((e) => { e.authHosts = ['Canva.com/x']; }, /authHosts/);
  bad((e) => { e.port = 80; }, /\.port/);
  bad((e) => { e.envKeys = ['LD_PRELOAD']; }, /envKeys/);
  bad((e) => { e.audience = 'all'; }, /staff only/);
  bad((e) => { e.patterns = { read: ['('] }; }, /bad regex/);
  bad((e) => { e.patterns = { pay: ['x'] }; }, /patterns\.pay/);
  bad((e) => { e.token = 'x'; }, /\.token: unknown key/);
  assert.throws(() => loadCatalog({ fs: { readFileSync: () => '{"version":1,"connectors":{"canva":{}}}' } }), (e) => e.code === 'CATALOG_INVALID' && e.errors.length > 3);
  assert.throws(() => loadCatalog({ fs: { readFileSync: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } } }), /missing/);
});

test('classByPattern: Canva tool names (kebab-case)', () => {
  for (const n of CANVA_TOOLS) assert.equal(classByPattern(cat.canva, n), CANVA_EXPECT3[n], n);
});

test('classByPattern: all 46 Miro tool names (snake_case)', () => {
  assert.equal(MIRO_TOOLS.length, 46);
  for (const n of MIRO_TOOLS) assert.equal(classByPattern(cat.miro, n), MIRO_EXPECT[n], n);
});

test('classByPattern: the most severe match wins; bad names match nothing', () => {
  // `comment_create` matches edit (create) and send (comment_create): send wins.
  assert.equal(classByPattern(cat.miro, 'comment_create'), 'send');
  assert.equal(classByPattern(cat.miro, 'board_delete'), 'delete');
  assert.equal(classByPattern(cat.canva, 'get-and-delete-design'), 'delete');
  assert.equal(classByPattern(cat.miro, 'board_get_upload_url'), 'block');
  assert.equal(classByPattern(cat.canva, 'bad name'), null);
  assert.equal(classByPattern(cat.canva, ''), null);
  assert.equal(classByPattern(cat.canva, 'x'.repeat(200)), null);
  assert.equal(classByPattern({}, 'get-design'), null);
});

test('specFromCatalog: off, staff, no tools; passes validateMcpServers; needs the bridge', () => {
  const s = specFromCatalog('canva', { bridge, catalog: cat, node: '/usr/bin/node' });
  assert.deepEqual(s, {
    id: 'canva', label: 'Canva', transport: 'stdio',
    argv: ['/usr/bin/node', bridge.bin, 'https://mcp.canva.com/mcp', '3334', '--transport', 'http-only', '--silent'],
    enabled: false, tools: {}, audience: 'staff', catalog: 'canva', authScope: 'self', pendingTools: [],
  });
  const k = specFromCatalog('miro', { bridge, catalog: cat, profile: 'kiosk', node: '/usr/bin/node' });
  assert.equal(k.authScope, 'operator');
  assert.deepEqual(validateMcpServers([s, k]), []);
  assert.deepEqual(validateMcpServers(JSON.parse(JSON.stringify([s, k]))), [], 'round-trips through JSON');
  assert.throws(() => specFromCatalog('canva', { bridge: { ok: false }, catalog: cat }), (e) => e.code === 'NO_BRIDGE');
  assert.throws(() => specFromCatalog('slack', { bridge, catalog: cat }), (e) => e.code === 'CATALOG_UNKNOWN');
});

test('validateMcpServers: connector fields', () => {
  const s = (o = {}) => ({ ...specFromCatalog('canva', { bridge, catalog: cat, node: '/usr/bin/node' }), ...o });
  const bad = (o, re) => {
    const errs = validateMcpServers([o]);
    assert.ok(errs.some((e) => re.test(e)), `${JSON.stringify(o)} → ${JSON.stringify(errs)}`);
  };
  bad(s({ catalog: 'slack' }), /\.catalog: one of/);
  bad(s({ audience: 'all' }), /staff only/);
  bad(s({ authScope: 'everyone' }), /authScope/);
  bad(s({ authScope: undefined }), /authScope/);
  bad(s({ pendingTools: 'x' }), /pendingTools/);
  bad(s({ pendingTools: ['bad name'] }), /pendingTools: tool names/);
  bad(s({ pendingTools: Array.from({ length: 101 }, (_, i) => `t${i}`) }), /at most 100/);
  bad(s({ bridge: { env: { LD_PRELOAD: '/x' } } }), /\.bridge: unknown key/);
  bad({ id: 'x', label: 'X', transport: 'stdio', argv: ['/bin/x'], enabled: true, tools: {}, authScope: 'self' }, /only for a built-in connector/);
  const { transport, argv, ...rest } = s();
  bad({ ...rest, transport: 'http', url: 'https://mcp.canva.com/mcp' }, /stdio bridge/);
  assert.deepEqual(validateMcpServers([s({ pendingTools: ['resolve-shortlink'], tools: { 'get-design': 'read', 'export-design': 'block' } })]), []);
});

test('reconcileTools: pattern classes for new names, pending for unmatched, owner classes never widened', () => {
  const spec = { catalog: 'canva', tools: { 'export-design': 'block', 'get-design': 'edit' }, pendingTools: ['gone-tool'] };
  const r = reconcileTools(spec, CANVA_TOOLS.map((name) => ({ name })), { catalog: cat });
  assert.equal(r.tools['export-design'], 'block', 'owner block kept');
  assert.equal(r.tools['get-design'], 'edit', 'owner class kept even when the pattern says read');
  assert.equal(r.tools['search-designs'], 'read');
  assert.equal(r.tools['generate-design'], 'edit');
  assert.equal(r.tools['comment-on-design'], 'send');
  assert.deepEqual(r.pendingTools, ['import-design-from-url', 'resolve-shortlink']);
  assert.ok(!('import-design-from-url' in r.tools));
  // names only, and a second pass changes nothing
  const r2 = reconcileTools({ ...spec, ...r }, CANVA_TOOLS, { entry: cat.canva });
  assert.deepEqual(r2, r);
  // the input spec is not changed
  assert.deepEqual(spec.tools, { 'export-design': 'block', 'get-design': 'edit' });
  // Miro: the block list stays out of the offered set but is recorded as classed
  const m = reconcileTools({ catalog: 'miro', tools: {} }, MIRO_TOOLS, { entry: cat.miro });
  assert.equal(m.tools.image_get_upload_url, 'block');
  assert.deepEqual(m.pendingTools, ['canvas_load_format_skill']);
  assert.deepEqual(validateMcpServers([{ ...specFromCatalog('miro', { bridge, catalog: cat, node: '/usr/bin/node' }), ...m }]), []);
});

test('registry pattern defaults: unclassed tools get their pattern class; pending and unmatched are not offered', () => {
  const spec = { id: 'canva', label: 'Canva', catalog: 'canva', tools: { 'get-design': 'block' }, pendingTools: ['search-designs'] };
  const tools = ['get-design', 'search-designs', 'export-design', 'resolve-shortlink', 'generate-design'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } }));
  const o = offeredTools(spec, tools, { entry: cat.canva });
  assert.deepEqual(o.decls.map((d) => d.name).sort(), ['m_canva_export_design', 'm_canva_generate_design']);
  assert.equal(o.riskOf('m_canva_export_design'), 'send');
  assert.equal(o.riskOf('m_canva_generate_design'), 'edit');
  assert.equal(ownerClass(spec, 'get-design', cat.canva), 'block');
  assert.equal(ownerClass(spec, 'search-designs', cat.canva), null, 'pending waits for the owner');
  assert.deepEqual(unclassedTools(spec, tools, cat.canva), ['resolve-shortlink', 'search-designs']);
  // a plain (non-catalog) server is unchanged: only listed tools
  assert.deepEqual(offeredTools({ id: 'x', label: 'X', tools: {} }, tools, { entry: cat.canva }).decls, []);
  // without the entry nothing unclassed is offered
  assert.deepEqual(offeredTools(spec, tools).decls, []);
  // annotations still only raise
  const raised = offeredTools(spec, [{ name: 'search-designs-2', annotations: { readOnlyHint: false } }].map((t) => ({ ...t, name: 'list-x' })), { entry: cat.canva });
  assert.equal(raised.riskOf('m_canva_list_x'), 'edit');
});

test('wave 3: Canva asks once per commit; staged is checked before edit but after send and delete', async () => {
  const { PATTERN_CLASSES } = await import('../lib/mcpc/catalog.mjs');
  assert.ok(PATTERN_CLASSES.indexOf('staged') < PATTERN_CLASSES.indexOf('edit'));
  assert.ok(PATTERN_CLASSES.indexOf('staged') > PATTERN_CLASSES.indexOf('send'));
  assert.ok(PATTERN_CLASSES.indexOf('staged') > PATTERN_CLASSES.indexOf('delete'));
  // the staged patterns are exact names: look-alikes keep their old, stricter class
  assert.equal(classByPattern(cat.canva, 'start-editing-transaction'), 'staged');
  assert.equal(classByPattern(cat.canva, 'perform-editing-operations'), 'staged');
  assert.equal(classByPattern(cat.canva, 'cancel-editing-transaction'), 'staged');
  assert.equal(classByPattern(cat.canva, 'commit-editing-transaction'), 'edit');
  assert.equal(classByPattern(cat.canva, 'perform-editing-operations-and-commit'), null, 'not staged, not offered until classed');
  assert.equal(classByPattern(cat.canva, 'start-editing-transaction-delete'), 'delete');
  // generate, create, upload and resize keep asking
  for (const n of ['generate-design', 'create-design', 'upload-asset-from-url', 'resize-design', 'create-upload-url']) {
    assert.equal(classByPattern(cat.canva, n), 'edit', n);
  }
  // Miro has no staged tools
  assert.ok(!MIRO_TOOLS.some((n) => classByPattern(cat.miro, n) === 'staged'));
  // the commit card: one 'edit' offer that asks; the transaction steps need no card
  const spec = { id: 'canva', label: 'Canva', catalog: 'canva', tools: {}, pendingTools: [] };
  const names = ['start-editing-transaction', 'perform-editing-operations', 'commit-editing-transaction', 'cancel-editing-transaction'];
  const o = offeredTools(spec, names.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })), { entry: cat.canva });
  assert.equal(o.riskOf('m_canva_perform_editing_operations'), 'staged');
  assert.equal(o.riskOf('m_canva_commit_editing_transaction'), 'edit');
  const d = Object.fromEntries(o.decls.map((x) => [x.name, x.description]));
  assert.match(d.m_canva_perform_editing_operations, /nothing is saved until the commit tool/);
  assert.match(d.m_canva_commit_editing_transaction, /the person is asked first/);
  // a staged pattern in a catalog file validates; a typo'd class does not
  const good = { version: 1, connectors: { canva: { label: 'Canva', url: 'https://mcp.canva.com/mcp', authHosts: ['canva.com'], port: 3334, envKeys: ['MCP_REMOTE_CONFIG_DIR'], audience: 'staff', patterns: { staged: ['^x$'] } } } };
  assert.deepEqual(validateCatalog(good), []);
  good.connectors.canva.patterns = { stage: ['^x$'] };
  assert.ok(validateCatalog(good).some((e) => /patterns\.stage/.test(e)));
});
