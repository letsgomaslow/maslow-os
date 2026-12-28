// Wave 2 integration (design/WAVE2.md §7, §8.1): presets, business rules, saved steps and the
// Canva/Miro connectors wired through RunManager and the engine. Fakes only: no Chrome, no
// compositor, no bridge process, nothing live; every file goes to a temp dir.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RunManager } from '../lib/server/runs.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import { presetById } from '../lib/access/presets.mjs';
import { createPresetState } from '../lib/access/preset-state.mjs';
import { createAccessState } from '../lib/access/runtime.mjs';
import { loadPolicies } from '../lib/policy/load.mjs';
import { createMemoryStore } from '../lib/memory/store.mjs';
import { validateRequest, ERROR_CODES, OPS } from '../lib/protocol.mjs';
import { validate as validateSettings } from '../lib/settings.mjs';
import { floorViolations } from '../lib/risk/floor.mjs';
import { refusalSay } from '../lib/agent/loop.mjs';

const MOCK = 'http://127.0.0.1:8765';
const QS = { pid: 4242, exe: '/usr/bin/quickshell' };
const call = (name, args) => ({ name, args });
const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, n = 400) {
  for (let k = 0; k < n; k++) {
    if (pred()) return;
    await tick();
  }
  throw new Error('condition not reached');
}

function settings(over = {}) {
  return {
    schemaVersion: 1, enabled: true, mode: 'do',
    allowedSites: [{ origin: MOCK, label: 'mock' }],
    provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
    confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
    revision: 3, updatedAt: '2026-12-21T00:00:00Z', updatedBy: 'test', ...over,
  };
}

function snap(url = `${MOCK}/odoo/sales/46`) {
  const els = [
    [1, 'link', 'Customers', { tag: 'a', href: '/odoo/customers' }],
    [2, 'button', 'Confirm', { tag: 'button', type: 'object', name: 'action_confirm' }],
    [4, 'tab', 'Other Info', { tag: 'a', class: 'nav-link', href: '#' }],
    [5, 'textbox', 'Internal note', { tag: 'input', type: 'text', name: 'note' }],
  ];
  const _index = new Map();
  const elements = [];
  for (const [i, role, name, attrs] of els) {
    elements.push([i, role, name, {}]);
    _index.set(i, { backendNodeId: 1000 + i, rect: { x: 10, y: 40 * i, w: 96, h: 40 }, attrs });
  }
  return {
    url, origin: new URL(url).origin, title: 'S00046', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false },
    canvas: false, login: false, elements, breadcrumb: 'Quotations › S00046', _index, frame: { targetId: 'T', sessionId: 'S', metrics: {} },
  };
}

function fakeConn(peer = null) {
  const c = {
    sent: [], closers: [], closed: false,
    send(m) { c.sent.push(m); return true; },
    keep() {},
    onClose(fn) { c.closers.push(fn); },
    close() { c.closed = true; for (const f of c.closers.splice(0)) f(); },
    peer: async () => peer,
  };
  return c;
}

/** A RunManager over a fake demo Chrome, with injectable wave-2 deps. */
function harness({ calls = [], s = settings(), audience = 'public', presets = null, policies = null, memory = null, mcp = null, erp = false } = {}) {
  const rec = { acts: [], activity: [], audit: [], status: [], brainCalls: 0, mcpCalls: [] };
  const st = { settings: s, audience };
  const browser = {
    workspace: 4,
    windowAddress: '0xabc',
    route: 'cdp',
    get target() { return { w: 1, address: '0xabc', cls: 'kiosk-demo', workspace: 4, route: 'cdp', appId: `web:${MOCK}`, label: '127.0.0.1:8765' }; },
    observe: async () => snap(),
    riskInfo: () => ({ appRules: { startUrl: `${MOCK}/odoo`, denyPaths: [], erp }, cdpPort: 9333, backUrl: null }),
    targetRect: (a) => (a.i ? { x: 10, y: 40 * a.i, w: 96, h: 40 } : null),
    async act(action, o) {
      rec.acts.push({ action, assessment: o.assessment });
      return { ok: true };
    },
    checkGate: async () => ({ ok: true }),
    mediaPlaying: async () => false,
    async close() {},
  };
  const provider = () => {
    const p = createScriptedProvider({ calls });
    const next = p.next.bind(p);
    p.next = (i) => {
      rec.brainCalls += 1;
      return next(i);
    };
    return p;
  };
  const deps = {
    loadSettings: () => ({ settings: st.settings, error: null, enabled: true, revision: st.settings.revision }),
    router: { providerForRun: async () => provider(), touch() {}, state: () => ({ audience: st.audience }) },
    openBrowser: async () => browser,
    watchRun: () => ({ close() {} }),
    peerOf: (conn) => conn.peer(),
    peerIs: (p, role) => p?.role === role,
    appendActivity: (e) => rec.activity.push(e),
    appendAudit: (e) => rec.audit.push(e),
    status: { update: (p) => rec.status.push(p), runActive() {} },
    presets, policies, memory, mcp,
  };
  const m = new RunManager(deps);
  const events = fakeConn();
  m.allSubs.add(events);
  return { m, rec, st, events, types: () => events.sent.map((e) => e.type) };
}

const start = (m, mode = 'do', goal = 'confirm the quote S00046', by = 'voice') => m.start(null, { goal, mode, origin: { by, turn: 't1' } });
const ended = (h) => until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
const lastEvent = (h, type) => [...h.events.sent].reverse().find((e) => e.type === type);
async function overlay(m) {
  const c = fakeConn(QS);
  await m.subscribe(c, { run: '*', ui: true });
  return c;
}
/** Allow the open card by touch on the overlay connection. */
async function allow(h, ui) {
  await until(() => !!h.m.run?.confirm);
  const card = ui.sent.filter((x) => x.type === 'ui').at(-1).card;
  await h.m.answer(ui, { run: h.m.run.id, confirm: card.id, allow: true, nonce: card.nonce });
  return card;
}
const fixedPreset = (id, profile = 'kiosk', s = settings()) => ({ current: () => presetById(id, profile, s) });

function tmp(t) {
  const root = mkdtempSync(join(tmpdir(), 'hands-w2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// ------------------------------------------------------------ protocol, settings, floor

test('protocol: wave 2 ops, codes and bodies', () => {
  for (const op of ['preset', 'memory', 'policies', 'connector']) assert.ok(OPS.includes(op), op);
  for (const c of ['PRESET_LIMIT', 'CONNECTOR_SIGNED_OUT', 'SIGN_IN_TIMEOUT', 'SIGN_IN_FAILED']) assert.ok(ERROR_CODES.includes(c), c);
  assert.deepEqual(validateRequest({ v: 1, op: 'preset', id: 'lockdown' }).req, { op: 'preset', id: 'lockdown' });
  assert.equal(validateRequest({ v: 1, op: 'preset', id: 'c-front-desk', unlocked: true }).req.unlocked, true);
  assert.equal(validateRequest({ v: 1, op: 'preset', id: 'root' }).ok, false);
  assert.equal(validateRequest({ v: 1, op: 'memory', action: 'save' }).ok, false, 'save needs an id');
  assert.equal(validateRequest({ v: 1, op: 'memory', action: 'forget', id: 'p_0123456789ab', appId: 'web:https://x.example' }).ok, false, 'forget takes one of them');
  assert.equal(validateRequest({ v: 1, op: 'memory', action: 'forget', appId: 'web:https://x.example' }).ok, true);
  assert.equal(validateRequest({ v: 1, op: 'connector', action: 'sign_in' }).ok, false, 'sign_in needs an id');
  assert.deepEqual(validateRequest({ v: 1, op: 'connector', action: 'sign_in', id: 'canva' }).req, { op: 'connector', action: 'sign_in', id: 'canva' });
  assert.deepEqual(validateRequest({ v: 1, op: 'policies', reload: true }).req, { op: 'policies', reload: true });
  assert.deepEqual(validateRequest({ v: 1, op: 'access', mode: 'browser' }).req, { op: 'access', mode: 'browser' }, 'wave-1 access body unchanged');
});

test('settings and floor: presets, memory and policies; kiosk boot, review and connectors', () => {
  assert.equal(validateSettings(settings({ presets: { boot: 'lockdown', custom: [] }, memory: { enabled: true, review: 'hub' }, policies: { enabled: false } }), { dev: true }).ok, true);
  const kioskSelf = validateSettings(settings({ memory: { review: 'self' } }), { dev: true });
  assert.equal(kioskSelf.ok, false);
  assert.ok(kioskSelf.errors.some((e) => e.startsWith('memory.review')));
  assert.equal(validateSettings(settings({ profile: 'desktop', memory: { review: 'self' } }), { dev: true }).ok, true);
  assert.ok(floorViolations(settings({ presets: { boot: 'staff_desktop' } })).some((e) => e.startsWith('presets.boot')));
  assert.ok(floorViolations(settings({ presets: { boot: 'c-x', custom: [{ id: 'c-x', label: 'X', base: 'staff_desktop' }] } })).some((e) => e.startsWith('presets.boot')));
  assert.deepEqual(floorViolations(settings({ presets: { boot: 'c-x', custom: [{ id: 'c-x', label: 'X', base: 'lockdown' }] } })), []);
  assert.ok(floorViolations(settings({ mcpServers: [{ id: 'canva', catalog: 'canva', audience: 'all' }] })).some((e) => e.includes('staff only')));
  assert.equal(validateSettings(settings({ memory: { review: 'later' } }), { dev: true }).ok, false);
  assert.equal(validateSettings(settings({ policies: { enabled: 'yes' } }), { dev: true }).ok, false);
});

// ------------------------------------------------------------ presets

test('presets: lockdown refuses Do and a preset with voice off refuses voice starts (PRESET_LIMIT)', () => {
  const h = harness({ presets: fixedPreset('lockdown') });
  assert.throws(() => start(h.m, 'do'), (e) => e.code === 'PRESET_LIMIT' && e.reason === 'preset_mode');
  const s = settings({ presets: { custom: [{ id: 'c-quiet', label: 'Quiet', base: 'browser', voice: 'off' }] } });
  const h2 = harness({ s, presets: fixedPreset('c-quiet', 'kiosk', s) });
  assert.throws(() => start(h2.m, 'do', 'x', 'voice'), (e) => e.code === 'PRESET_LIMIT' && e.reason === 'preset_voice');
  assert.equal(h2.m.run, null);
});

test('presets: a narrowing switch stops the run, widening needs the page unlocked; one activity line each', async (t) => {
  const root = tmp(t);
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), XDG_STATE_HOME: join(root, 'xdg') };
  const s = settings();
  const accessState = createAccessState({ env, settings: () => s });
  const ps = createPresetState({ env, settings: () => s, accessState });
  const presets = { current: () => presetById(ps.get().id, 'kiosk', s), set: (id, o) => ps.set(id, o) };
  const h = harness({ presets, calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })] });
  start(h.m);
  await until(() => h.types().includes('confirm'));
  const r = h.m.setPreset({ id: 'lockdown' }, { staff: false });
  assert.deepEqual(r, { id: 'lockdown', prev: 'browser', narrowed: true });
  await ended(h);
  assert.equal(lastEvent(h, 'stopped').by, 'hub');
  assert.equal(h.rec.acts.length, 0);
  const line = h.rec.activity.find((a) => a.kind === 'preset');
  assert.equal(line.from, 'browser');
  assert.equal(line.to, 'lockdown');
  assert.equal(line.by, 'hub');
  assert.equal(h.rec.activity.at(-1).preset, 'browser', 'the run-end line names the preset it ran under');
  assert.throws(() => h.m.setPreset({ id: 'browser' }), (e) => e.code === 'NOT_ALLOWED' && e.reason === 'locked');
  assert.equal(h.m.setPreset({ id: 'browser', unlocked: true }).narrowed, false);
  assert.throws(() => h.m.setPreset({ id: 'staff_desktop', unlocked: true }), (e) => e.code === 'BRAIN_NOT_ALLOWED');
  const voice = JSON.parse(readFileSync(join(env.MASLOW_HANDS_RUNTIME_DIR, 'voice.json'), 'utf8'));
  assert.equal(voice.preset, 'browser');
  assert.equal(voice.voice, 'narrow');
  assert.equal(statSync(join(env.MASLOW_HANDS_RUNTIME_DIR, 'preset.json')).mode & 0o777, 0o600);
  // the status line names the preset; the overlay chip gets its label
  assert.deepEqual(h.rec.status.at(-1).access, undefined, 'no access state in this harness, so no access block');
});

test('presets: staff_desktop turns a confirm into a block without a staff session, and asks with one', async () => {
  const h = harness({ presets: fixedPreset('staff_desktop'), calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })] });
  start(h.m, 'do', 'confirm it', 'cli');
  await ended(h);
  assert.ok(!h.types().includes('confirm'), 'no card without staff');
  const b = h.events.sent.find((e) => e.type === 'blocked');
  assert.equal(b.say, 'That needs a staff sign-in.');
  assert.equal(h.rec.acts.length, 0);

  const h2 = harness({ audience: 'staff', presets: fixedPreset('staff_desktop'), calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })] });
  const ui = await overlay(h2.m);
  start(h2.m, 'do', 'confirm it', 'cli');
  await allow(h2, ui);
  await ended(h2);
  assert.equal(h2.rec.acts.length, 1);
  assert.equal(lastEvent(h2, 'done').say, 'ok');
});

test('presets: outside tools follow the preset (lockdown off, browser staff only)', async () => {
  let asked = 0;
  const mcp = () => {
    asked += 1;
    return null;
  };
  const h = harness({ presets: fixedPreset('browser'), mcp, calls: [call('done', { say: 'ok' })] });
  start(h.m, 'do', 'x', 'cli');
  await ended(h);
  assert.equal(asked, 0, 'browser preset: no outside tools for the public');
  const h2 = harness({ audience: 'staff', presets: fixedPreset('browser'), mcp, calls: [call('done', { say: 'ok' })] });
  start(h2.m, 'do', 'x', 'cli');
  await ended(h2);
  assert.equal(asked, 1, 'staff session: the registry is built');
});

test('presets: the overlay chip carries the preset label', async () => {
  const h = harness({ presets: fixedPreset('browser'), calls: [call('done', { say: 'ok' })] });
  const ui = await overlay(h.m);
  start(h.m, 'do', 'x', 'cli');
  await ended(h);
  const withAccess = ui.sent.filter((x) => x.type === 'ui' && x.access).at(-1);
  assert.equal(withAccess.access.presetLabel, 'Browser only');
});

test('review wave 2 #1: staff Done stops a run staff started in Browser only and closes its outside tools', async () => {
  const reg = {
    closed: 0, calls: 0,
    start: async () => ({}),
    decls: () => [{ name: 'm_canva_share', description: 'Outside tool from Canva', parameters: { type: 'object', properties: {} } }],
    resolve: (n) => (n === 'm_canva_share' ? { server: 'canva', label: 'Canva', tool: 'share-design', cls: 'send', category: 'outboundSend', level: 'confirm' } : null),
    call: async () => { reg.calls += 1; return { text: 'shared' }; },
    close: async () => { reg.closed += 1; },
  };
  const h = harness({ audience: 'staff', presets: fixedPreset('browser'), mcp: () => reg, calls: [call('m_canva_share', { say: 'Sharing' }), call('done', { say: 'ok' })] });
  const ui = await overlay(h.m);
  start(h.m, 'do', 'make a flyer in Canva and share it', 'cli');
  await until(() => !!h.m.run?.confirm);
  // staff taps Done and walks away: the router is public again and the engine calls accessChanged
  h.st.audience = 'public';
  h.m.accessChanged();
  assert.ok(reg.closed >= 1, 'the bridge closes at once, not at run end');
  await ended(h);
  assert.equal(lastEvent(h, 'stopped').by, 'hub');
  assert.equal(reg.calls, 0, 'the share never ran');
  assert.ok(!ui.sent.filter((x) => x.type === 'ui').at(-1).card, 'no card left for the next visitor');
  // a visitor's own run in the same preset is not touched by a later staff change
  const h2 = harness({ presets: fixedPreset('browser'), calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })] });
  start(h2.m, 'do', 'confirm', 'cli');
  await until(() => !!h2.m.run?.confirm);
  h2.m.accessChanged();
  assert.equal(h2.m.run?.end ?? null, null, 'a public run goes on');
  h2.m.stop(null, { run: h2.m.run.id, by: 'hub' });
  await ended(h2);
});

test('review wave 2 #2: a connector sign-out stops the running run\'s bridge (RunManager.killConnector)', async () => {
  const stopped = [];
  const reg = {
    start: async () => ({}), decls: () => [], resolve: () => null, call: async () => ({}), close: async () => {},
    stopServer: async (id) => { stopped.push(id); return [id]; },
  };
  const h = harness({ s: settings({ profile: 'desktop' }), audience: 'staff', presets: fixedPreset('desktop', 'desktop'), mcp: () => reg, calls: [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })] });
  assert.deepEqual(await h.m.killConnector('miro'), [], 'no run, nothing to stop');
  start(h.m, 'do', 'confirm', 'cli');
  await until(() => !!h.m.run?.confirm);
  assert.deepEqual(await h.m.killConnector('miro'), ['miro']);
  assert.deepEqual(stopped, ['miro']);
  h.m.stop(null, { run: h.m.run.id, by: 'hub' });
  await ended(h);
});

test('review wave 2 #9: a switch to a preset that is neither wider nor narrower stops the run', async (t) => {
  const root = tmp(t);
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), XDG_STATE_HOME: join(root, 'xdg') };
  const s = settings({ presets: { boot: 'c-a', custom: [
    { id: 'c-a', label: 'A', base: 'browser', apps: [`web:${MOCK}`] },
    { id: 'c-b', label: 'B', base: 'browser', apps: ['web:https://b.example'] },
    { id: 'c-ab', label: 'AB', base: 'browser', apps: [`web:${MOCK}`, 'web:https://b.example'] },
  ] } });
  const accessState = createAccessState({ env, settings: () => s });
  const ps = createPresetState({ env, settings: () => s, accessState });
  const presets = { current: () => presetById(ps.get().id, 'kiosk', s), set: (id, o) => ps.set(id, o) };
  assert.equal(ps.get().id, 'c-a');
  const steps = [call('click', { i: 2, say: 'Confirming' }), call('done', { say: 'ok' })];
  // wider: the run goes on
  let h = harness({ s, presets, calls: steps });
  start(h.m);
  await until(() => h.types().includes('confirm'));
  assert.equal(h.m.setPreset({ id: 'c-ab', unlocked: true }).narrowed, false);
  assert.equal(h.m.run.end ?? null, null, 'a wider preset keeps the run');
  h.m.stop(null, { run: h.m.run.id, by: 'hub' });
  await ended(h);
  h.m.setPreset({ id: 'c-a' });
  // incomparable (other sites): the run stops
  h = harness({ s, presets, calls: steps });
  start(h.m);
  await until(() => h.types().includes('confirm'));
  assert.equal(h.m.setPreset({ id: 'c-b', unlocked: true }).narrowed, false);
  await ended(h);
  assert.equal(lastEvent(h, 'stopped').by, 'hub');
  assert.equal(h.rec.acts.length, 0);
  // Browser only → Presenter (presenter on): wider for a Do run, so it goes on, though Presenter has no Dry run
  const env2 = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run2'), XDG_STATE_HOME: join(root, 'xdg') };
  const s2 = settings();
  const as2 = createAccessState({ env: env2, settings: () => s2 });
  const ps2 = createPresetState({ env: env2, settings: () => s2, accessState: as2 });
  const presets2 = { current: () => presetById(ps2.get().id, 'kiosk', s2), set: (id, o) => ps2.set(id, o) };
  h = harness({ s: s2, presets: presets2, calls: steps });
  start(h.m);
  await until(() => h.types().includes('confirm'));
  assert.equal(h.m.setPreset({ id: 'presenter', unlocked: true }, { presenterOn: true }).narrowed, false);
  assert.equal(h.m.run.end ?? null, null, 'a Do run goes on in Presenter');
  h.m.stop(null, { run: h.m.run.id, by: 'hub' });
  await ended(h);
});

// ------------------------------------------------------------ business rules

function policyDir(t, files) {
  const dir = join(tmp(t), 'policies');
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return { forRun: () => loadPolicies({ dirs: [dir] }) };
}

const TAB_RULE = '# Tabs need a tap\n\n```hands-rule\n{ "id": "tabs-ask", "then": "confirm", "when": { "label": {"eq": "Other Info"} } }\n```\n';

test('rules: a rule raises an automatic step to a touch card that names it', async (t) => {
  const h = harness({ policies: policyDir(t, { 'tabs.md': TAB_RULE }), calls: [call('click', { i: 4, say: 'Opening the tab' }), call('done', { say: 'ok' })] });
  const ui = await overlay(h.m);
  start(h.m, 'do', 'open other info', 'cli');
  const card = await allow(h, ui);
  await ended(h);
  assert.match(card.detail, /^Rule: Tabs need a tap/);
  assert.equal(card.confirmBy, 'touch_only');
  assert.equal(h.rec.acts.length, 1);
  assert.equal(h.rec.acts[0].assessment.rule.id, 'tabs-ask');
  // review wave 2 #10: a DOM step a rule raised gets a line with the rule and who allowed it
  assert.equal(h.rec.audit.length, 1);
  assert.deepEqual([h.rec.audit[0].rule, h.rec.audit[0].by, h.rec.audit[0].level, h.rec.audit[0].route], ['tabs-ask', 'touch', 'confirm', 'cdp']);
  assert.deepEqual(h.rec.acts[0].assessment.permit, { writes: 0, methods: [], anyWrite: false }, 'a raised step keeps its zero-write permit');
});

test('rules: the Canva rule blocks an outside export for the public and names the rule', async (t) => {
  const rule = readFileSync(new URL('./fixtures/policies/canva-publish.md', import.meta.url), 'utf8');
  const registry = {
    start: async () => ({}),
    decls: () => [{ name: 'm_canva_export_design', description: 'Outside tool from Canva', parameters: { type: 'object', properties: {} } }],
    resolve: (n) => (n === 'm_canva_export_design' ? { server: 'canva', label: 'Canva', tool: 'export-design', cls: 'send', category: 'outboundSend', level: 'confirm' } : null),
    call: async () => { throw new Error('must not be called'); },
    close: async () => {},
  };
  const h = harness({
    s: settings({ profile: 'desktop' }), policies: policyDir(t, { 'canva.md': rule }), mcp: () => registry,
    calls: [call('m_canva_export_design', { say: 'Exporting' }), call('done', { say: 'ok' })],
  });
  start(h.m, 'do', 'export my design', 'cli');
  await ended(h);
  assert.ok(!h.types().includes('confirm'));
  const b = h.events.sent.find((e) => e.type === 'blocked');
  assert.equal(b.say, 'Not allowed by the rule: Publishing in Canva needs staff');
  assert.equal(b.reason, 'policy:canva-publish-staff');
  // review wave 2 #10: the refused step has its line, naming the rule
  assert.equal(h.rec.audit.length, 1);
  assert.equal(h.rec.audit[0].rule, 'canva-publish-staff');
  assert.equal(h.rec.audit[0].by, 'blocked');
  assert.equal(h.rec.audit[0].kind, 'tool');
  assert.equal(refusalSay({ rule: { title: 'X' } }), 'Not allowed by the rule: X');
});

test('rules: a broken rule file makes a typed write ask, and says which file', async (t) => {
  const h = harness({ policies: policyDir(t, { 'bad.md': '# Bad\n\n```hands-rule\n{ "id": "x", "then": \n```\n' }), calls: [call('type', { i: 5, text: 'hello', say: 'Typing' }), call('done', { say: 'ok' })] });
  const ui = await overlay(h.m);
  start(h.m, 'do', 'write a note', 'cli');
  const card = await allow(h, ui);
  await ended(h);
  assert.match(card.detail, /A rule file has a mistake: bad\.md\. Ask staff/);
  assert.ok(!JSON.stringify(h.events.sent).includes('hello'), 'the typed value never leaves the facts');
});

// ------------------------------------------------------------ saved steps

test('saved steps: a recorded run, saved in Hub, replays with the same Allow and no brain calls', async (t) => {
  const root = tmp(t);
  const env = { MASLOW_HANDS_STATE_DIR: join(root, 'state') };
  const store = createMemoryStore({ env });
  const script = [call('click', { i: 2, say: 'Confirming the quote' }), call('done', { say: 'Confirmed' })];
  const h = harness({ memory: store, presets: fixedPreset('browser'), calls: script });
  const ui = await overlay(h.m);
  start(h.m, 'do', 'confirm the quote S00046', 'cli');
  const card1 = await allow(h, ui);
  await ended(h);
  assert.equal(lastEvent(h, 'done').say, 'Confirmed');
  const pending = store.list({ status: 'pending' });
  assert.equal(pending.length, 1, 'kiosk review: kept for Hub');
  assert.equal(store.list({ status: 'saved' }).length, 0);
  store.save(pending[0].id);
  const stored = JSON.stringify(readFileSync(join(env.MASLOW_HANDS_STATE_DIR, 'memory', 'index.json'), 'utf8'));
  assert.ok(!stored.includes('S00046'), 'the record reference is a slot, not stored');

  const h2 = harness({ memory: store, presets: fixedPreset('browser'), calls: [] });
  const ui2 = await overlay(h2.m);
  start(h2.m, 'do', 'confirm the quote S00047', 'cli');
  const card2 = await allow(h2, ui2);
  await ended(h2);
  assert.deepEqual({ title: card2.title, detail: card2.detail, category: card2.category, confirmBy: card2.confirmBy },
    { title: card1.title, detail: card1.detail, category: card1.category, confirmBy: card1.confirmBy });
  assert.equal(h2.rec.brainCalls, 0, 'replay needed no brain');
  assert.equal(h2.rec.acts.length, 1);
  assert.equal(lastEvent(h2, 'done').type, 'done');
  const replayUi = ui2.sent.filter((x) => x.type === 'ui' && x.replay).map((x) => x.replay);
  assert.deepEqual(replayUi[0], { n: 1, of: 2 });
  assert.deepEqual(h2.rec.activity.at(-1).memory, { replayed: 2, healed: 0 });
  const saved = store.list({ status: 'saved' });
  assert.equal(saved[0].uses, 1);
  assert.equal(store.list({ status: 'pending' }).length, 0, 'an unchanged replay adds nothing to review');
});

test('saved steps: lockdown and Guide record nothing', async (t) => {
  const root = tmp(t);
  const store = createMemoryStore({ env: { MASLOW_HANDS_STATE_DIR: join(root, 'state') } });
  const h = harness({ memory: store, presets: fixedPreset('lockdown'), calls: [call('highlight', { i: 2, say: 'Here' }), call('done', { say: 'ok' })] });
  start(h.m, 'guide', 'show me confirm', 'cli');
  await until(() => !!h.m.run?.awaitingTouch || h.types().includes('done'));
  h.m.stop(null, { run: h.m.run.id, by: 'hub' });
  await ended(h);
  assert.equal(store.list({}).length, 0);
});

// ------------------------------------------------------------ engine: ops and connectors

async function engineWith(t, { s, peerRole = 'hub', audience = 'public', extra = {} } = {}) {
  const { createEngine } = await import('../lib/engine.mjs');
  const root = tmp(t);
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state'), HOME: root };
  const activity = [];
  const peer = { value: { role: peerRole } };
  const e = createEngine({
    env,
    deps: {
      loadSettings: () => ({ settings: s, error: null, enabled: true, revision: 1 }),
      router: { start: async () => {}, close: async () => {}, touch() {}, state: () => ({ audience, operator: audience === 'staff' ? 'Ana' : null }), providerForRun: async () => createScriptedProvider() },
      openBrowser: async () => { throw new Error('no'); },
      watchRun: () => ({ close() {} }),
      peerOf: async () => peer.value,
      peerIs: (p, role) => p?.role === role,
      status: { update() {}, view: (x) => x, get: () => ({}), close() {} },
      appendActivity: (a) => activity.push(a),
      presenterOn: () => false,
      ...extra,
    },
  });
  return { e, env, activity, peer };
}

test('engine: a desktop with no boot preset boots Open (2026-12-25); a kiosk and a chosen boot mode are unchanged', async (t) => {
  const boot = async (s) => (await (await engineWith(t, { s })).e.handle({}, { op: 'status' })).access.preset.id;
  assert.equal(await boot(settings({ profile: 'desktop' })), 'open');
  assert.equal(await boot(settings({ profile: 'desktop', access: { bootMode: 'full_desktop' } })), 'open');
  // the old Hub desktop_defaults wrote access.bootMode browser on its own: no longer a start preset
  // (review 2026-12-25); a desktop that wants Browser only names it, or caps maxMode at browser
  assert.equal(await boot(settings({ profile: 'desktop', access: { bootMode: 'browser' } })), 'open', 'the old automatic browser boot mode');
  assert.equal(await boot(settings({ profile: 'desktop', access: { bootMode: 'browser', maxMode: 'full_desktop' } })), 'open');
  assert.equal(await boot(settings({ profile: 'desktop', access: { bootMode: 'browser', maxMode: 'browser' } })), 'browser', 'capped at browser');
  assert.equal(await boot(settings({ profile: 'desktop', access: { bootMode: 'browser' }, presets: { boot: 'browser' } })), 'browser', 'a chosen Browser only');
  assert.equal(await boot(settings({ profile: 'desktop', presets: { boot: 'desktop' } })), 'desktop', 'a chosen preset');
  assert.equal(await boot(settings({ profile: 'kiosk' })), 'browser');
  assert.equal(await boot(settings()), 'browser');
});

test('engine: busy() and profile() for the install watch (install-watch.mjs)', async (t) => {
  const { e } = await engineWith(t, { s: settings({ profile: 'desktop' }) });
  assert.equal(e.profile(), 'desktop');
  assert.equal(e.busy(), false, 'no run, Voice idle');
  e.runs.run = { finished: false };
  assert.equal(e.busy(), true, 'a run is active');
  e.runs.run = { finished: true };
  assert.equal(e.busy(), false);
  assert.equal((await engineWith(t, { s: settings() })).e.profile(), 'kiosk');
});

test('engine: preset, memory and policies ops are Hub only; the access op is the preset alias', async (t) => {
  const s = settings();
  const { e, env, activity, peer } = await engineWith(t, { s });
  peer.value = null;
  await assert.rejects(e.handle({}, { op: 'preset', id: 'lockdown' }), { code: 'NOT_ALLOWED' });
  await assert.rejects(e.handle({}, { op: 'memory', action: 'list' }), { code: 'NOT_ALLOWED' });
  await assert.rejects(e.handle({}, { op: 'policies' }), { code: 'NOT_ALLOWED' });
  peer.value = { role: 'hub' };
  assert.deepEqual(await e.handle({}, { op: 'preset', id: 'lockdown' }), { id: 'lockdown', prev: 'browser', narrowed: true });
  const st = await e.handle({}, { op: 'status' });
  assert.deepEqual(st.access.preset, { id: 'lockdown', label: 'Visitors, show only' });
  await assert.rejects(e.handle({}, { op: 'preset', id: 'presenter', unlocked: true }), (err) => err.reason === 'needs_presenter');
  // the wave-1 access op names the built-in preset with that mode
  assert.deepEqual(await e.handle({}, { op: 'access', mode: 'browser' }), { mode: 'browser', prev: 'browser', narrowed: false });
  assert.equal((await e.handle({}, { op: 'status' })).access.preset.id, 'browser');
  assert.equal(activity.filter((a) => a.kind === 'preset').length, 2);
  assert.ok(existsSync(join(env.MASLOW_HANDS_RUNTIME_DIR, 'voice.json')));
  assert.deepEqual(await e.handle({}, { op: 'memory', action: 'list' }), { procedures: [] });
  const pol = await e.handle({}, { op: 'policies', reload: true });
  assert.equal(pol.enabled, true);
  assert.ok(Array.isArray(pol.rules) && Array.isArray(pol.broken));
});

test('engine: a kiosk preset start refuses Do in lockdown before anything opens', async (t) => {
  const s = settings();
  const { e } = await engineWith(t, { s });
  await e.handle({}, { op: 'preset', id: 'lockdown' });
  e.runs.killed = false;
  const s2 = await e.handle({}, { op: 'status' });
  assert.equal(s2.access.preset.id, 'lockdown');
  assert.throws(() => e.runs.start(null, { goal: 'x', mode: 'do', origin: { by: 'cli' } }), { code: 'PRESET_LIMIT' });
});

test('engine: connectors list, background sign-in with reconciled tools, signed-out runs', async (t) => {
  const bridge = { ok: true, bin: '/opt/fake/mcp-remote/dist/proxy.js', client: '/opt/fake/mcp-remote/dist/client.js', version: '0.19.0' };
  const { specFromCatalog } = await import('../lib/mcpc/catalog.mjs');
  const spec = { ...specFromCatalog('canva', { bridge, profile: 'desktop', node: '/usr/bin/node' }), enabled: true };
  const s = settings({ profile: 'desktop', mcpServers: [spec] });
  let signInArgs = null;
  const { e } = await engineWith(t, {
    s, audience: 'staff',
    extra: {
      detectBridge: async () => bridge,
      connectorSignIn: async (id, o) => {
        signInArgs = { id, profile: o.profile, bridge: o.bridge.ok };
        return { ok: true, tools: 3, names: ['search-designs', 'export-design', 'brand-new-tool'] };
      },
    },
  });
  await e.start().catch(() => {});
  t.after(() => e.stop());
  let list = await e.handle({}, { op: 'connector', action: 'list' });
  assert.equal(list.bridge.ok, true);
  const canva = list.connectors.find((c) => c.id === 'canva');
  assert.deepEqual({ added: canva.added, signedIn: canva.signedIn, enabled: canva.enabled }, { added: true, signedIn: false, enabled: true });
  assert.ok(list.connectors.some((c) => c.id === 'miro' && c.added === false));
  assert.deepEqual(await e.handle({}, { op: 'connector', action: 'sign_in', id: 'canva' }), { id: 'canva', state: 'signing_in' });
  await until(() => signInArgs !== null);
  await tick();
  list = await e.handle({}, { op: 'connector', action: 'list' });
  const after = list.connectors.find((c) => c.id === 'canva');
  assert.equal(after.signIn.state, 'done');
  assert.deepEqual(after.reconciled, { tools: { 'search-designs': 'read', 'export-design': 'send' }, pendingTools: ['brand-new-tool'] });
  assert.deepEqual(signInArgs, { id: 'canva', profile: 'desktop', bridge: true });
  // a run's registry: the connector has no token in this temp state dir, so nothing starts
  const reg = e.runs.d.mcp({ audience: 'staff', profile: 'desktop', settings: s });
  const r = await reg.start();
  assert.deepEqual(r.errors, [{ id: 'canva', code: 'CONNECTOR_SIGNED_OUT' }]);
  await reg.close();
  assert.deepEqual(await e.handle({}, { op: 'connector', action: 'sign_out', id: 'canva' }), { id: 'canva', removed: false });
});

test('engine: a kiosk refuses connector sign-in outside a staff session', async (t) => {
  const { e } = await engineWith(t, { s: settings(), extra: { detectBridge: async () => ({ ok: false, why: 'NOT_INSTALLED' }) } });
  await assert.rejects(e.handle({}, { op: 'connector', action: 'sign_in', id: 'canva' }), { code: 'BRAIN_NOT_ALLOWED' });
  const list = await e.handle({}, { op: 'connector', action: 'list' });
  assert.deepEqual(list.bridge, { ok: false, why: 'NOT_INSTALLED' });
});

test('review wave 2 #2: engine Disconnect stops the run\'s bridge before the token folder goes', async (t) => {
  const order = [];
  const s = settings({ profile: 'desktop' });
  const { e } = await engineWith(t, {
    s, audience: 'staff',
    extra: {
      connectorSignOut: async (id, o) => {
        order.push(['kill', await o.kill(id)]);
        order.push(['rm', id]);
        return { removed: true };
      },
    },
  });
  e.runs.killConnector = async (id) => [id];
  assert.deepEqual(await e.handle({}, { op: 'connector', action: 'sign_out', id: 'miro' }), { id: 'miro', removed: true });
  assert.deepEqual(order, [['kill', ['miro']], ['rm', 'miro']]);
});
