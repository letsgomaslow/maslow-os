// H26/H27: the brain router — audience, public refusal of subscription brains,
// staff session bound to an operator, sign-out on done/idle/restart.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readdirSync, statSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRouter, termsFor, termsAccepted, memAvailableMb, SUBSCRIPTION_STAFF_ONLY } from '../lib/providers/router.mjs';
import { createProvider } from '../lib/providers/index.mjs';
import { STAFF_IDLE_S, STAFF_MAX_S } from '../lib/protocol.mjs';

const KEY = 'sk-or-v1-SECRET';
const SETTINGS = {
  provider: { name: 'openrouter', model: 'anthropic/claude-haiku-5.5', dataTier: 'paid' },
  staffProvider: { name: 'claude-code', model: 'haiku', dataTier: 'paid' },
};
const MEM_OK = 'MemTotal: 8000000 kB\nMemAvailable:    3000000 kB\n';
const MEM_LOW = 'MemAvailable:    1000000 kB\n';
const termsLine = (operator, brain) => JSON.stringify({ ts: 'now', operator, brain, ...termsFor(brain) });

function setup({ settings = SETTINGS, terms = termsLine('Ana', 'claude-code'), mem = MEM_OK, extra = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hands-router-'));
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state'), PATH: '/usr/bin' };
  const created = [];
  const shut = [];
  const timer = { fn: null, ms: 0 };
  const changes = [];
  const create = (ps, deps) => {
    created.push({ name: ps?.name, audience: deps.audience, brain: deps.brain });
    const p = createProvider(ps, deps);
    if (deps.brain) {
      return { ...p, async next() { return { call: { name: 'done', args: { say: 'x' } }, usage: { inputTokens: 0, outputTokens: 0 }, finish: 'tool' }; }, async shutdown() { shut.push(p.name); } };
    }
    return p;
  };
  const keyring = { readKey: async (w) => { keyring.asked.push(w); return { state: 'ready', key: KEY }; }, asked: [] };
  const router = createRouter({
    loadSettings: () => settings,
    deps: {
      env, keyring, createProvider: create,
      fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: 'done', arguments: '{"say":"ok"}' } }] } }] }) }),
      readMeminfo: async () => mem,
      readTerms: async () => terms,
      timers: {
        setTimeout: (fn, ms) => { timer.fn = fn; timer.ms = ms; return timer; },
        clearTimeout: () => { timer.fn = null; },
      },
      onChange: (s) => changes.push(s),
      subscription: { spawn: () => assert.fail('spawned a CLI') },
      ...extra,
    },
  });
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  const opDirs = () => (existsSync(env.MASLOW_HANDS_RUNTIME_DIR) ? readdirSync(env.MASLOW_HANDS_RUNTIME_DIR).filter((n) => n.startsWith('operator-')) : []);
  return { router, env, created, shut, timer, changes, keyring, cleanup, opDirs, root };
}

test('public is the default and uses settings.provider (openrouter, key account openrouter)', async () => {
  const s = setup();
  assert.deepEqual({ ...s.router.state(), since: 0 }, { audience: 'public', operator: null, provider: null, since: 0 });
  const p = await s.router.providerForRun();
  assert.equal(p.name, 'openrouter');
  assert.equal((await p.next({ history: [], tools: [] })).call.name, 'done');
  assert.deepEqual(s.keyring.asked, [{ account: 'openrouter' }]);
  await p.close();
  assert.equal(s.opDirs().length, 0);
  s.cleanup();
});

test('public refuses claude-code and codex: BRAIN_NOT_ALLOWED / SUBSCRIPTION_STAFF_ONLY, nothing created', async () => {
  for (const name of ['claude-code', 'codex']) {
    const s = setup({ settings: { provider: { name, model: '' } } });
    await assert.rejects(s.router.providerForRun(), (e) => e.code === 'BRAIN_NOT_ALLOWED' && e.error === SUBSCRIPTION_STAFF_ONLY);
    assert.equal(s.created.length, 0);
    assert.equal(s.opDirs().length, 0);
    // and the factory itself refuses the same way if called directly
    assert.throws(() => createProvider({ name, model: '' }, { audience: 'public' }), (e) => e.code === 'BRAIN_NOT_ALLOWED' && e.error === SUBSCRIPTION_STAFF_ONLY);
    s.cleanup();
  }
});

test('staff subscription needs a terms acceptance by this operator and enough memory', async () => {
  const noTerms = setup({ terms: termsLine('Bob', 'claude-code') });
  await assert.rejects(noTerms.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' }), (e) => e.code === 'TERMS_NOT_ACCEPTED');
  assert.equal(noTerms.router.state().audience, 'public');
  assert.equal(noTerms.opDirs().length, 0);
  noTerms.cleanup();

  const oldTerms = setup({ terms: JSON.stringify({ operator: 'Ana', brain: 'claude-code', termsVersion: 'old', termsUrlHash: termsFor('claude-code').termsUrlHash }) });
  await assert.rejects(oldTerms.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' }), (e) => e.code === 'TERMS_NOT_ACCEPTED');
  oldTerms.cleanup();

  const low = setup({ mem: MEM_LOW });
  await assert.rejects(low.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' }), (e) => e.code === 'LOW_MEMORY');
  assert.equal(low.opDirs().length, 0);
  low.cleanup();
});

test('staff session: fresh 0700 operator dir, bound to the operator, one CLI provider per session, done() signs out', async () => {
  const s = setup();
  const st = await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  assert.equal(st.audience, 'staff');
  assert.equal(st.operator, 'Ana');
  assert.equal(st.provider, 'claude-code');
  const dirs = s.opDirs();
  assert.equal(dirs.length, 1);
  const dir = join(s.env.MASLOW_HANDS_RUNTIME_DIR, dirs[0]);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dir).sort(), ['config', 'cwd', 'home']);
  assert.equal(readdirSync(join(dir, 'config')).length, 0, 'config dir starts empty');

  const r1 = await s.router.providerForRun();
  assert.equal(r1.name, 'claude-code');
  assert.equal(s.created[0].brain.operator, 'Ana');
  assert.equal(s.created[0].brain.dir, dir);
  assert.equal(await s.created[0].brain.verify(), true);
  await r1.close();
  const r2 = await s.router.providerForRun();
  await r2.close();
  assert.equal(s.created.length, 1, 'the long-lived CLI provider is reused across runs');
  assert.equal(s.shut.length, 0, 'ending a run does not end the staff session');

  const env = s.router.signInEnv();
  assert.equal(env.env.CLAUDE_CONFIG_DIR, join(dir, 'config'));

  await s.router.done();
  assert.deepEqual(s.shut, ['claude-code']);
  assert.equal(existsSync(dir), false, 'sign-out removes the operator dir (and the login in it)');
  assert.equal(s.router.state().audience, 'public');
  assert.equal(s.router.state().operator, null);
  assert.equal(s.router.signInEnv(), null);
  assert.deepEqual(s.changes.map((c) => c.audience), ['staff', 'public']);
  s.cleanup();
});

test('idle timeout signs out, but never during a run', async () => {
  const s = setup();
  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  assert.equal(s.timer.ms, STAFF_IDLE_S * 1000);
  const run = await s.router.providerForRun();
  s.timer.fn();
  assert.equal(s.router.state().audience, 'staff', 'busy: re-armed instead');
  assert.ok(s.timer.fn);
  await run.close();
  s.timer.fn();
  for (let i = 0; i < 50 && s.router.state().audience !== 'public'; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.router.state().audience, 'public');
  assert.equal(s.opDirs().length, 0);
  assert.deepEqual(s.shut, ['claude-code']);
  s.cleanup();
});

test('a replaced operator dir is refused and the session ends', async () => {
  const s = setup();
  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  const dir = join(s.env.MASLOW_HANDS_RUNTIME_DIR, s.opDirs()[0]);
  rmSync(dir, { recursive: true });
  mkdirSync(dir, { mode: 0o700 }); // same path, new inode (e.g. pre-seeded with someone's credentials)
  await assert.rejects(s.router.providerForRun(), (e) => e.code === 'PROVIDER_UNAVAILABLE');
  assert.equal(s.router.state().audience, 'public');
  assert.equal(s.created.length, 0);
  s.cleanup();
});

test('a new operator ends the previous session first (one person, one login)', async () => {
  const s = setup({ terms: `${termsLine('Ana', 'claude-code')}\n${termsLine('Bob', 'codex')}` });
  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  const first = s.opDirs()[0];
  (await s.router.providerForRun()).close();
  await s.router.setAudience({ audience: 'staff', operator: 'Bob', provider: 'codex' });
  assert.equal(s.router.state().operator, 'Bob');
  assert.deepEqual(s.opDirs().length, 1);
  assert.notEqual(s.opDirs()[0], first);
  assert.deepEqual(s.shut, ['claude-code']);
  s.cleanup();
});

test('staff with an API brain: no operator dir, staffProvider settings used', async () => {
  const s = setup({ settings: { provider: SETTINGS.provider, staffProvider: { name: 'claude-api', model: 'claude-haiku-5-5', dataTier: 'paid' } } });
  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-api' });
  assert.equal(s.opDirs().length, 0);
  const p = await s.router.providerForRun();
  assert.equal(p.name, 'claude-api');
  assert.equal(p.model, 'claude-haiku-5-5');
  assert.equal(s.created[0].audience, 'staff');
  await p.close();
  s.cleanup();
});

test('start() sweeps operator dirs left by an earlier engine (restart = sign-out); close() too', async () => {
  const s = setup();
  const run = s.env.MASLOW_HANDS_RUNTIME_DIR;
  mkdirSync(join(run, 'operator-deadbeef', 'config'), { recursive: true });
  writeFileSync(join(run, 'operator-deadbeef', 'config', '.credentials.json'), '{}');
  writeFileSync(join(run, 'hands.sock.keep'), '');
  await s.router.start();
  assert.equal(s.opDirs().length, 0);
  assert.ok(existsSync(join(run, 'hands.sock.keep')), 'other runtime files are left alone');
  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  await s.router.close();
  assert.equal(s.opDirs().length, 0);
  assert.equal(s.router.state().audience, 'public');
  s.cleanup();
});

test('bad audience requests are refused', async () => {
  const s = setup();
  await assert.rejects(s.router.setAudience({ audience: 'root' }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(s.router.setAudience({ audience: 'staff', operator: '', provider: 'claude-code' }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'evil' }), (e) => e.code === 'PROVIDER_UNAVAILABLE');
  await assert.rejects(s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'scripted' }), (e) => e.code === 'BRAIN_NOT_ALLOWED');
  assert.equal(s.router.state().audience, 'public');
  s.cleanup();
});

test('helpers: terms hash, meminfo parsing', () => {
  assert.match(termsFor('claude-code').termsUrlHash, /^[0-9a-f]{64}$/);
  assert.equal(termsFor('openrouter'), null);
  assert.equal(termsAccepted('garbage\n', 'Ana', 'claude-code'), false);
  assert.equal(memAvailableMb(MEM_OK), 2929);
  assert.equal(memAvailableMb('nothing'), 0);
});

test('runSettings names the brain that runs; LOW_MEMORY is re-checked when the CLI would start', async () => {
  let mem = MEM_OK;
  const s = setup({ settings: { provider: SETTINGS.provider }, extra: { readMeminfo: async () => mem } });
  assert.equal(s.router.runSettings().name, 'openrouter');
  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  // no staffProvider row: the running brain is claude-code with an unknown tier, not openrouter's `paid`
  assert.deepEqual(s.router.runSettings(), { name: 'claude-code', model: '', dataTier: 'unknown' });
  mem = MEM_LOW;
  await assert.rejects(s.router.providerForRun(), (e) => e.code === 'LOW_MEMORY');
  assert.equal(s.created.length, 0);
  await s.router.close();
  s.cleanup();
});

test('staff session hard maximum (R2#9): 4 hours whatever the touches, then sign in again', async () => {
  let now = 1_000_000;
  const s = setup({ extra: { clock: { now: () => now } } });
  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  assert.equal(s.timer.ms, STAFF_IDLE_S * 1000);
  // touches every 4 minutes keep it alive until the cap
  for (let t = 0; t < STAFF_MAX_S - STAFF_IDLE_S; t += 240) {
    now += 240_000;
    s.router.touch();
  }
  assert.equal(s.router.state().audience, 'staff');
  assert.ok(s.timer.ms <= STAFF_IDLE_S * 1000, 'the timer never reaches past the cap');
  now = 1_000_000 + STAFF_MAX_S * 1000;
  s.router.touch();
  assert.equal(s.timer.ms, 0, 'at the cap the timer fires at once');
  await assert.rejects(s.router.providerForRun(), { code: 'BRAIN_NOT_ALLOWED', error: 'max_session' });
  assert.equal(s.router.state().audience, 'public');
  assert.equal(s.opDirs().length, 0, 'operator dir (and login) removed');
  assert.equal(s.router.lastSignOut().reason, 'max_session');
  assert.equal(s.changes.at(-1).lastSignOut.reason, 'max_session');
  assert.equal(s.router.signInEnv(), null);
  s.cleanup();
});

test('hard maximum during a run: no new run, the running one finishes, then sign-out', async () => {
  let now = 1_000_000;
  const s = setup({ extra: { clock: { now: () => now } } });
  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  const run = await s.router.providerForRun();
  now += STAFF_MAX_S * 1000;
  await assert.rejects(s.router.providerForRun(), { code: 'BRAIN_NOT_ALLOWED' });
  assert.equal(s.router.state().audience, 'staff', 'the run in progress is not cut off');
  await run.close();
  s.timer.fn();
  for (let i = 0; i < 50 && s.router.state().audience !== 'public'; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.router.state().audience, 'public');
  assert.equal(s.router.lastSignOut().reason, 'max_session');
  s.cleanup();
});

test('signInEnv: argv is the vendor CLI sign-in, resolved past shims; null when the CLI is missing', async () => {
  const s = setup({ extra: { resolveBin: (kind) => (kind === 'claude' ? '/opt/claude/bin/claude' : null) } });
  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  const e = s.router.signInEnv();
  assert.deepEqual(e.argv, ['/opt/claude/bin/claude', 'auth', 'login', '--claudeai']);
  assert.ok(e.cwd.endsWith('/cwd'));
  for (const k of Object.keys(e.env)) assert.doesNotMatch(k, /KEY|TOKEN|DBUS|ANTHROPIC|OPENAI/);
  s.cleanup();
  const c = setup({ terms: termsLine('Ana', 'codex'), extra: { resolveBin: () => null } });
  await c.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'codex' });
  assert.equal(c.router.signInEnv().argv, null);
  assert.ok(c.router.signInEnv().env.CODEX_HOME);
  c.cleanup();
});

// ---------------------------------------------------------------- wave 3 (WAVE3.md §3.2, §3.5)

const STEP = { name: 'openai-api', model: 'gpt-step', dataTier: 'paid' };
const MEM_8G = 'MemAvailable:    8000000 kB\n';
const MEM_37G = 'MemAvailable:    3700000 kB\n';

test('wave 3 split: built from brainSplit with both brains for the audience; first turn planner; a repeated step call goes back to the planner', async () => {
  const logs = [];
  const s = setup({ settings: { ...SETTINGS, brainSplit: { enabled: true, step: STEP } }, extra: { log: (m, f) => logs.push([m, f]) } });
  const p = await s.router.providerForRun();
  assert.deepEqual(s.created.map((c) => [c.name, c.audience]), [['openrouter', 'public'], ['openai-api', 'public']]);
  assert.deepEqual(p.split, { planner: { name: 'openrouter', model: 'anthropic/claude-haiku-5.5' }, step: { name: 'openai-api', model: 'gpt-step' } });
  await p.next({ history: [], tools: [] });
  assert.equal(p.turnOf(), 'planner');
  await p.next({ history: [], tools: [], turnInfo: {} });
  // the fake brain answers done twice: same call as the turn before, so the planner re-takes it
  assert.equal(p.turnOf(), 'planner');
  assert.deepEqual(s.router.splitSettings(), STEP);
  assert.deepEqual(logs, []);
  await p.close();
  s.cleanup();
});

test('wave 3 split is off (one log line, no error) for an ERP target with a free step brain, or a step brain the audience may not use', async () => {
  const logs = [];
  const free = { ...STEP, dataTier: 'free' };
  const s = setup({ settings: { ...SETTINGS, brainSplit: { enabled: true, step: free } }, extra: { log: (m, f) => logs.push([m, f]) } });
  const p = await s.router.providerForRun({ erpTarget: true });
  assert.equal(p.split, undefined);
  assert.equal(p.name, 'openrouter');
  assert.deepEqual(logs, [['brain split off for this run', { reason: 'erp_tier' }]]);
  assert.equal(s.router.splitSettings({ erpTarget: true }), null);
  assert.deepEqual(s.router.splitSettings({ erpTarget: false }), free);
  await p.close();
  s.cleanup();

  // judge P1-J3: no erpTarget counts as the ERP (fail closed), as engine.mjs calls providerForRun() today
  const logs0 = [];
  const s0 = setup({ settings: { ...SETTINGS, brainSplit: { enabled: true, step: free } }, extra: { log: (m, f) => logs0.push([m, f]) } });
  const p0 = await s0.router.providerForRun();
  assert.equal(p0.split, undefined);
  assert.deepEqual(logs0, [['brain split off for this run', { reason: 'erp_tier' }]]);
  assert.equal(s0.router.splitSettings(), null);
  await p0.close();
  s0.cleanup();
  // an explicit erpTarget:false lets the free step brain in
  const s1 = setup({ settings: { ...SETTINGS, brainSplit: { enabled: true, step: free } } });
  const p1 = await s1.router.providerForRun({ erpTarget: false });
  assert.deepEqual(p1.split?.step, { name: 'openai-api', model: 'gpt-step' });
  await p1.close();
  s1.cleanup();

  const logs2 = [];
  const s2 = setup({ settings: { ...SETTINGS, brainSplit: { enabled: true, step: { name: 'claude-code', model: 'haiku', dataTier: 'paid' } } },
    extra: { log: (m, f) => logs2.push([m, f]) } });
  const p2 = await s2.router.providerForRun();
  assert.equal(p2.split, undefined);
  assert.deepEqual(logs2, [['brain split off for this run', { reason: 'step_not_allowed' }]]);
  assert.equal(s2.created.length, 1);
  await p2.close();
  s2.cleanup();
});

test('wave 3 local brain: LOW_MEMORY below 6 GB available (NYC has about 3.7 GB), created above it', async () => {
  const made = [];
  const fake = (ps, deps) => {
    made.push(ps.name);
    return { name: ps.name, model: ps.model, check: async () => 'ready', next: async () => ({ call: null, usage: { inputTokens: 0, outputTokens: 0 }, finish: 'stop' }), close: async () => {} };
  };
  const local = { name: 'local', model: 'qwen3-vl:8b', dataTier: 'local', endpoint: { kind: 'ollama' } };
  const s = setup({ settings: { provider: local }, mem: MEM_37G, extra: { createProvider: fake } });
  await assert.rejects(s.router.providerForRun(), (e) => e.code === 'LOW_MEMORY');
  assert.deepEqual(made, []);
  s.cleanup();
  const s2 = setup({ settings: { provider: local }, mem: MEM_8G, extra: { createProvider: fake } });
  const p = await s2.router.providerForRun();
  assert.equal(p.name, 'local');
  await p.close();
  s2.cleanup();
  // a local step brain on a small machine: the split is off, the run goes on with the planner.
  // (Runs once Phase 0 lets `local` pass providerAllowed; before that splitSettings() is null.)
  const logs = [];
  const s3 = setup({ settings: { ...SETTINGS, brainSplit: { enabled: true, step: local } }, mem: MEM_37G,
    extra: { createProvider: fake, log: (m, f) => logs.push([m, f]) } });
  if (s3.router.splitSettings()) {
    const p3 = await s3.router.providerForRun();
    assert.equal(p3.split, undefined);
    assert.deepEqual(logs, [['brain split off for this run', { reason: 'LOW_MEMORY:low_memory' }]]);
    await p3.close();
  }
  s3.cleanup();
});
