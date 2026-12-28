// H26/H27: the brain router — audience, public refusal of subscription brains,
// staff session bound to an operator, sign-out on done/idle/restart.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readdirSync, statSync, existsSync, writeFileSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { realpathSync, readFileSync } from 'node:fs';

import { createRouter, ownerLogin, ownerClaudeConfigDir, termsFor, termsAccepted, ownerTermsAccepted, ownerTermsFor, BRAIN_TERMS, DESKTOP_BRAIN_TERMS, DESKTOP_TERMS_ENABLED, memAvailableMb, SUBSCRIPTION_STAFF_ONLY, FALLBACK_REASONS, ownerBrainDir } from '../lib/providers/router.mjs';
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

// ---------------------------------------------------------------- owner audience (2026-12-26)

const OWNER_SETTINGS = {
  profile: 'desktop',
  provider: { name: 'claude-code', model: 'claude-sonnet-5-6', effort: 'low' },
  backupProvider: { name: 'openrouter', model: 'openai/gpt-6.1-terra', dataTier: 'paid' },
};

/** A desktop router: `prof.v` is the live profile (the kiosk flag flips it), `checkState` what the CLI's check says. */
function ownerSetup({ settings = OWNER_SETTINGS, terms = termsLine('Rakesh', 'claude-code'), mem = MEM_OK, checkState = 'ready', extra = {} } = {}) {
  const prof = { v: 'desktop' };
  const checks = [];
  const shutAll = [];
  const made = [];
  const createProvider = (ps, deps) => {
    made.push({ name: ps?.name, model: ps?.model, audience: deps.audience, brain: deps.brain, subscription: deps.subscription });
    const p = createProvider0(ps, deps);
    if (!deps.brain) return p;
    const model = ps.model;
    return {
      ...p,
      async check() { checks.push(ps.name); return checkState; },
      async next() { return { call: { name: 'done', args: { say: 'x' } }, usage: { inputTokens: 0, outputTokens: 0 }, finish: 'tool' }; },
      async close() {},
      async shutdown() { shutAll.push(model); },
    };
  };
  const logs = [];
  const s = setup({ settings, terms, mem, extra: { createProvider, profile: () => prof.v, log: (msg, f) => logs.push({ msg, ...f }), ...extra } });
  return { ...s, prof, checks, shutAll, made, logs };
}
const createProvider0 = createProvider;

test('owner: a desktop boots into owner; claude-code runs with no sign-in timer, one CLI in its own persistent 0700 dir', async () => {
  const s = ownerSetup();
  await s.router.start();
  assert.equal(s.router.state().audience, 'owner');
  assert.equal(s.router.state().operator, null);
  assert.equal(s.changes.at(-1).audience, 'owner');
  const dir = ownerBrainDir(s.env);
  assert.equal(dir, join(s.env.MASLOW_HANDS_STATE_DIR, 'owner-brain'));
  assert.equal(existsSync(dir), false, 'the dir is made at the first subscription run');
  const r1 = await s.router.providerForRun();
  assert.equal(r1.name, 'claude-code');
  assert.equal(r1.fallback, undefined);
  assert.equal(s.opDirs().length, 0, 'never a runtime operator dir for the owner');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(s.made[0].brain.dir, dir);
  for (const d of ['home', 'cwd', 'config']) assert.equal(statSync(join(dir, d)).mode & 0o777, 0o700, d);
  assert.equal(s.made[0].audience, 'owner');
  assert.equal(s.made[0].subscription.profile, 'desktop', 'the CLI gets the desktop preamble');
  await r1.close();
  const r2 = await s.router.providerForRun();
  await r2.close();
  assert.equal(s.made.length, 1, 'the CLI is reused across runs');
  assert.deepEqual(s.checks, ['claude-code'], 'the sign-in is asked once, then trusted');
  assert.equal(s.timer.fn, null, 'no idle or 4-hour sign-out for the owner');
  assert.deepEqual(s.router.runSettings(), OWNER_SETTINGS.provider);
  assert.equal(s.router.lastFallback(), null);
  // E1: a restart stops the CLI but keeps the dir and its sign-in, so the owner signs in once
  writeFileSync(join(dir, 'config', 'signed-in'), 'x');
  await s.router.start();
  assert.deepEqual(s.shutAll, ['claude-sonnet-5-6']);
  assert.ok(existsSync(join(dir, 'config', 'signed-in')));
  (await s.router.providerForRun()).close();
  assert.equal(s.made.at(-1).brain.dir, dir, 'the same dir after a restart');
  await s.router.close();
  assert.ok(existsSync(join(dir, 'config', 'signed-in')), 'shutdown keeps it too');
  s.cleanup();
});

test('the router starts in the profile\'s audience: never a public moment on a desktop before start()', async () => {
  const s = ownerSetup();
  assert.equal(s.router.state().audience, 'owner');
  assert.deepEqual(s.changes, [], 'no public-to-owner change: it was owner from the start');
  await s.router.start();
  assert.deepEqual(s.changes.map((c) => c.audience), ['owner'], 'start still reports its audience');
  s.cleanup();
  const k = setup();
  assert.equal(k.router.state().audience, 'public', 'a kiosk starts public as before');
  k.cleanup();
  const broken = setup({ extra: { profile: () => { throw new Error('unreadable'); } } });
  assert.equal(broken.router.state().audience, 'public', 'a profile that cannot be read fails closed');
  broken.cleanup();
});

test('owner: a brain dir that is a symlink or open to others is never used (the backup takes the run)', async () => {
  for (const bad of ['symlink', 'mode']) {
    const s = ownerSetup();
    await s.router.start();
    const dir = ownerBrainDir(s.env);
    mkdirSync(s.env.MASLOW_HANDS_STATE_DIR, { recursive: true, mode: 0o700 });
    if (bad === 'symlink') {
      mkdirSync(join(s.root, 'elsewhere'), { mode: 0o700 });
      symlinkSync(join(s.root, 'elsewhere'), dir);
    } else {
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o755);
    }
    const p = await s.router.providerForRun();
    assert.equal(p.name, 'openrouter', bad);
    assert.equal(p.fallback.reason, 'unavailable');
    assert.equal(s.made.filter((m) => m.brain).length, 0, bad);
    await p.close();
    s.cleanup();
  }
});

test('owner fallback: no terms, low memory or no sign-in → the backup brain takes the run and says why', async () => {
  const cases = [
    [{ terms: '' }, 'terms_not_accepted'],
    [{ terms: termsLine('Rakesh', 'codex') }, 'terms_not_accepted'],
    [{ mem: MEM_LOW }, 'low_memory'],
    [{ checkState: 'not_signed_in' }, 'not_signed_in'],
    [{ checkState: 'usage_limit' }, 'usage_limit'],
    // review: a sign-in check that errors (or says something unknown) also takes the backup
    [{ checkState: 'error' }, 'unavailable'],
    [{ checkState: 'weird' }, 'unavailable'],
  ];
  for (const [o, reason] of cases) {
    const s = ownerSetup(o);
    await s.router.start();
    const p = await s.router.providerForRun();
    assert.equal(p.name, 'openrouter', reason);
    assert.deepEqual(p.fallback, { from: 'claude-code', to: 'openrouter', model: 'openai/gpt-6.1-terra', reason });
    assert.deepEqual(p.row, OWNER_SETTINGS.backupProvider);
    assert.equal((await p.next({ history: [], tools: [] })).call.name, 'done');
    assert.deepEqual(s.keyring.asked, [{ account: 'openrouter' }]);
    await p.close();
    assert.equal(s.router.lastFallback().reason, reason);
    assert.ok(FALLBACK_REASONS.includes(reason));
    assert.ok(s.logs.some((l) => l.msg === 'owner brain fell back for this run' && l.reason === reason));
    if (reason === 'terms_not_accepted') assert.equal(s.opDirs().length, 0, 'no dir without terms');
    if (reason === 'low_memory') assert.equal(s.made.filter((m) => m.brain).length, 0, 'no CLI below the memory floor');
    s.cleanup();
  }
  // the status keeps the latest fallback until the plan takes a run again
  const s = ownerSetup({ checkState: 'not_signed_in' });
  await s.router.start();
  await (await s.router.providerForRun()).close();
  assert.ok(s.router.lastFallback());
  s.cleanup();
});

test('owner fallback without a backup brain fails with the gate\'s own code', async () => {
  const noBackup = { ...OWNER_SETTINGS, backupProvider: null };
  const t = ownerSetup({ settings: noBackup, terms: '' });
  await t.router.start();
  await assert.rejects(t.router.providerForRun(), (e) => e.code === 'TERMS_NOT_ACCEPTED');
  t.cleanup();
  const m = ownerSetup({ settings: noBackup, mem: MEM_LOW });
  await m.router.start();
  await assert.rejects(m.router.providerForRun(), (e) => e.code === 'LOW_MEMORY');
  m.cleanup();
  // a subscription brain is never a backup
  const sub = ownerSetup({ settings: { ...OWNER_SETTINGS, backupProvider: { name: 'codex', model: '' } }, terms: '' });
  await sub.router.start();
  await assert.rejects(sub.router.providerForRun(), (e) => e.code === 'TERMS_NOT_ACCEPTED');
  sub.cleanup();
});

test('owner: an API brain runs as owner with no dir; a preset\'s public slot takes the public brain', async () => {
  const s = ownerSetup({ settings: { profile: 'desktop', provider: { name: 'openrouter', model: 'openai/gpt-6.1-terra', dataTier: 'paid' } } });
  await s.router.start();
  const p = await s.router.providerForRun();
  assert.equal(p.name, 'openrouter');
  // review 2026-12-27: the row it was made from rides on the provider, so a run keeps judging it
  assert.deepEqual(p.row, { name: 'openrouter', model: 'openai/gpt-6.1-terra', dataTier: 'paid' });
  assert.equal(s.made[0].audience, 'owner');
  await p.close();
  assert.equal(s.opDirs().length, 0);
  s.cleanup();

  const o = ownerSetup();
  await o.router.start();
  const pub = await o.router.providerForRun({ slot: 'public' });
  assert.equal(pub.name, 'openrouter', 'public slot: the backup, never the subscription');
  assert.equal(pub.fallback, undefined);
  assert.deepEqual(pub.row, OWNER_SETTINGS.backupProvider, 'the public row it was made from');
  assert.equal(o.made[0].audience, 'public');
  await pub.close();
  assert.deepEqual(o.router.runSettings({ slot: 'public' }), OWNER_SETTINGS.backupProvider);
  o.cleanup();
});

test('kiosk flag: the owner\'s CLI stops at once (its dir stays), public use takes the backup or refuses as before', async () => {
  const s = ownerSetup();
  await s.router.start();
  await (await s.router.providerForRun()).close();
  assert.ok(existsSync(ownerBrainDir(s.env)));
  s.prof.v = 'kiosk';
  assert.equal(s.router.state().audience, 'public');
  for (let i = 0; i < 50 && !s.shutAll.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(s.shutAll, ['claude-sonnet-5-6']);
  assert.ok(existsSync(ownerBrainDir(s.env)), 'the sign-in stays for the desktop; public use never reaches it');
  assert.equal(s.router.signInEnv(), null, 'no sign-in env while the kiosk flag exists');
  const p = await s.router.providerForRun();
  assert.equal(p.name, 'openrouter');
  assert.equal(p.fallback, undefined);
  assert.equal(s.made.at(-1).audience, 'public');
  await p.close();
  assert.deepEqual(s.router.runSettings(), OWNER_SETTINGS.backupProvider);
  // back to the desktop: owner again, the same dir at the next run
  s.prof.v = 'desktop';
  assert.equal(s.router.state().audience, 'owner');
  await (await s.router.providerForRun()).close();
  assert.equal(s.made.at(-1).brain.dir, ownerBrainDir(s.env));
  s.cleanup();

  const k = ownerSetup({ settings: { ...OWNER_SETTINGS, backupProvider: undefined } });
  k.prof.v = 'kiosk';
  await k.router.start();
  await assert.rejects(k.router.providerForRun(), (e) => e.code === 'BRAIN_NOT_ALLOWED' && e.error === SUBSCRIPTION_STAFF_ONLY);
  assert.equal(k.made.length, 0);
  k.cleanup();
});

test('owner: staff can still sign in on a desktop, and sign-out returns to owner; owner sign-in env', async () => {
  const s = ownerSetup({ terms: termsLine('Ana', 'claude-code') });
  await s.router.start();
  assert.equal(s.router.signInEnv(), null, 'no owner dir yet');
  assert.equal(await s.router.prepareOwner(), true);
  const dir = ownerBrainDir(s.env);
  const env = s.router.signInEnv();
  assert.equal(env.env.CLAUDE_CONFIG_DIR, join(dir, 'config'));
  await (await s.router.providerForRun()).close();
  assert.equal(s.made.at(-1).brain.dir, dir, 'the run uses the dir the owner signed in to');

  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  assert.equal(s.router.state().audience, 'staff');
  assert.deepEqual(s.shutAll, ['claude-sonnet-5-6'], "the owner's CLI stops while staff works");
  assert.ok(existsSync(dir), "the owner's dir (and sign-in) stays");
  await s.router.done();
  assert.equal(s.router.state().audience, 'owner');
  assert.deepEqual(s.changes.slice(-2).map((c) => c.audience), ['staff', 'owner']);
  s.cleanup();
});

test('owner: a new model or brain in settings starts a new CLI in the same dir', async () => {
  const settings = { ...OWNER_SETTINGS, provider: { ...OWNER_SETTINGS.provider } };
  const s = ownerSetup({ settings });
  await s.router.start();
  await (await s.router.providerForRun()).close();
  settings.provider.model = 'claude-opus-5-6';
  await (await s.router.providerForRun()).close();
  assert.deepEqual(s.made.map((m) => m.model), ['claude-sonnet-5-6', 'claude-opus-5-6']);
  assert.deepEqual(s.shutAll, ['claude-sonnet-5-6']);
  assert.equal(s.made[0].brain.dir, s.made[1].brain.dir);
  s.cleanup();
});

test('ownerTermsAccepted: anyone\'s acceptance of the current terms for that brain', () => {
  assert.equal(ownerTermsAccepted(termsLine('Rakesh', 'claude-code'), 'claude-code'), true);
  assert.equal(ownerTermsAccepted(termsLine('owner', 'codex'), 'codex'), true);
  assert.equal(ownerTermsAccepted(termsLine('Rakesh', 'codex'), 'claude-code'), false);
  assert.equal(ownerTermsAccepted(JSON.stringify({ operator: 'x', brain: 'claude-code', termsVersion: 'old', termsUrlHash: termsFor('claude-code').termsUrlHash }), 'claude-code'), false);
  assert.equal(ownerTermsAccepted(JSON.stringify({ brain: 'claude-code', ...termsFor('claude-code') }), 'claude-code'), false, 'an entry names who accepted');
  assert.equal(ownerTermsAccepted('not json\n', 'claude-code'), false);
  assert.equal(ownerTermsAccepted(termsLine('a', 'openrouter'), 'openrouter'), false);
});

test('desktop terms (draft): off by default, so an owner\'s acceptance of the kiosk terms still counts', () => {
  assert.equal(DESKTOP_TERMS_ENABLED, false, 'owner sign-off pending: ship it disabled');
  const kioskLine = termsLine('Rakesh', 'claude-code');
  const deskLine = JSON.stringify({ ts: 'now', operator: 'Rakesh', brain: 'claude-code', ...ownerTermsFor('claude-code', true) });
  assert.deepEqual(ownerTermsFor('claude-code'), termsFor('claude-code'));
  assert.equal(ownerTermsAccepted(kioskLine, 'claude-code'), true);
  assert.equal(ownerTermsAccepted(deskLine, 'claude-code'), false, 'disabled: the draft version is not the one in force');
  // turned on, the owner accepts once more, and only the desktop version counts
  assert.equal(ownerTermsAccepted(kioskLine, 'claude-code', true), false);
  assert.equal(ownerTermsAccepted(deskLine, 'claude-code', true), true);
  assert.equal(ownerTermsAccepted(deskLine, 'codex', true), false, 'per brain');
  assert.equal(ownerTermsFor('openrouter', true), null);
  for (const brain of Object.keys(BRAIN_TERMS)) {
    assert.notEqual(DESKTOP_BRAIN_TERMS[brain].version, BRAIN_TERMS[brain].version, brain);
    assert.equal(DESKTOP_BRAIN_TERMS[brain].url, BRAIN_TERMS[brain].url, brain);
  }
  // staff sessions keep the kiosk terms whatever the flag
  assert.equal(termsAccepted(deskLine, 'Rakesh', 'claude-code'), false);
  assert.equal(termsAccepted(kioskLine, 'Rakesh', 'claude-code'), true);
});

// ---------------------------------------------------------------- this computer's own login (2026-12-27)

const COMPUTER_SETTINGS = { ...OWNER_SETTINGS, provider: { ...OWNER_SETTINGS.provider, login: 'computer' } };

/** An owner router whose CLAUDE_CONFIG_DIR is a fake ~/.claude with a marker file; every fs.rm path is recorded. */
function computerSetup(o = {}) {
  const removed = [];
  const rm = async (path, opts) => { removed.push(String(path)); return rmSync(path, opts); };
  const s = ownerSetup({ settings: COMPUTER_SETTINGS, ...o, extra: { fs: { rm }, ...(o.extra ?? {}) } });
  const claude = join(s.root, 'home', '.claude');
  mkdirSync(claude, { recursive: true, mode: 0o700 });
  writeFileSync(join(claude, '.credentials.json'), 'owner-token-never-read');
  writeFileSync(join(claude, 'settings.json'), '{"hooks":{}}');
  s.env.CLAUDE_CONFIG_DIR = claude;
  const untouched = () => {
    assert.deepEqual(readdirSync(claude).sort(), ['.credentials.json', 'settings.json']);
    assert.equal(readFileSync(join(claude, '.credentials.json'), 'utf8'), 'owner-token-never-read');
  };
  return { ...s, claude: realpathSync(claude), removed, untouched };
}

test('ownerLogin and ownerClaudeConfigDir: claude-code with login computer; the engine\'s absolute CLAUDE_CONFIG_DIR, else ~/.claude', () => {
  assert.equal(ownerLogin({ name: 'claude-code', login: 'computer' }), true);
  for (const row of [{ name: 'claude-code' }, { name: 'claude-code', login: 'hands' }, { name: 'codex', login: 'computer' }, null, undefined]) {
    assert.equal(ownerLogin(row), false, JSON.stringify(row));
  }
  assert.equal(ownerClaudeConfigDir({ HOME: '/home/o' }), '/home/o/.claude');
  assert.equal(ownerClaudeConfigDir({ HOME: '/home/o', CLAUDE_CONFIG_DIR: '/data/cc/' }), '/data/cc/');
  assert.equal(ownerClaudeConfigDir({ HOME: '/home/o', CLAUDE_CONFIG_DIR: 'relative/cc' }), '/home/o/.claude', 'a relative path is not trusted');
});

test('owner, this computer\'s login: the CLI is named the owner\'s config dir; HOME and the rest stay in the brain dir; no sign-in env', async () => {
  const s = computerSetup();
  await s.router.start();
  const r = await s.router.providerForRun();
  assert.equal(r.name, 'claude-code');
  assert.equal(r.fallback, undefined);
  const made = s.made.at(-1);
  assert.equal(made.brain.claudeConfig, s.claude);
  assert.equal(made.brain.dir, ownerBrainDir(s.env), 'HOME, cwd, socket and MCP config still live in the brain dir');
  assert.equal(await made.brain.verify(), true);
  assert.deepEqual(r.row, COMPUTER_SETTINGS.provider);
  await r.close();
  assert.equal(s.router.signInEnv(), null, 'Hub never opens a sign-in into the owner\'s own dir');
  s.untouched();
  s.cleanup();
});

test('owner, this computer\'s login: sign-out, restart, a staff session and switching back never rm anything in the owner\'s dir', async () => {
  const settings = { ...COMPUTER_SETTINGS, provider: { ...COMPUTER_SETTINGS.provider } };
  const s = computerSetup({ settings, terms: [termsLine('Rakesh', 'claude-code'), termsLine('Ana', 'claude-code')].join('\n') });
  await s.router.start();
  await (await s.router.providerForRun()).close();
  // a staff session on the desktop (its own fresh operator dir, removed at done) and back to owner
  await s.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  const staffRun = await s.router.providerForRun();
  assert.equal(s.made.at(-1).brain.claudeConfig, undefined, 'staff never gets the owner\'s login');
  await staffRun.close();
  await s.router.done();
  assert.equal(s.router.state().audience, 'owner');
  await (await s.router.providerForRun()).close();
  // switch back to Hands' own sign-in: a new CLI on the isolated config dir, the owner's dir only no longer named
  delete settings.provider.login;
  await (await s.router.providerForRun()).close();
  assert.equal(s.made.at(-1).brain.claudeConfig, undefined);
  assert.ok(s.shutAll.length >= 2, 'the CLI on the owner\'s login was stopped');
  assert.ok(s.router.signInEnv(), 'the separate sign-in is offered again');
  // the kiosk flag, a restart and shutdown
  s.prof.v = 'kiosk';
  s.router.state();
  s.prof.v = 'desktop';
  settings.provider.login = 'computer';
  await (await s.router.providerForRun()).close();
  await s.router.start();
  await s.router.close();
  assert.ok(s.removed.length > 0, 'the staff dir was removed');
  for (const p of s.removed) {
    assert.ok(!(p === s.claude || p.startsWith(s.claude + sep) || s.claude.startsWith(p + sep)), `rm reached the owner's dir: ${p}`);
  }
  s.untouched();
  s.cleanup();
});

test('owner, this computer\'s login: a config dir that is missing, open to writes by others, not a dir or inside Hands\' own dirs → backup', async () => {
  const cases = {
    missing: (s) => { rmSync(s.env.CLAUDE_CONFIG_DIR, { recursive: true, force: true }); },
    writable: (s) => { chmodSync(s.env.CLAUDE_CONFIG_DIR, 0o777); },
    file: (s) => { rmSync(s.env.CLAUDE_CONFIG_DIR, { recursive: true, force: true }); writeFileSync(s.env.CLAUDE_CONFIG_DIR, 'x'); },
    inState: (s) => { s.env.CLAUDE_CONFIG_DIR = join(s.env.MASLOW_HANDS_STATE_DIR, 'cc'); mkdirSync(s.env.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 }); },
    holdsState: (s) => { s.env.CLAUDE_CONFIG_DIR = s.root; },
  };
  for (const [name, spoil] of Object.entries(cases)) {
    const s = computerSetup();
    await s.router.start();
    spoil(s);
    const p = await s.router.providerForRun();
    assert.equal(p.name, 'openrouter', name);
    assert.equal(p.fallback.reason, 'unavailable', name);
    assert.equal(s.made.filter((m) => m.brain).length, 0, `${name}: no CLI`);
    await p.close();
    s.cleanup();
  }
  // the dir going bad after the CLI started: the provider's own verify() fails (that run is unavailable)
  const s = computerSetup();
  await s.router.start();
  await (await s.router.providerForRun()).close();
  chmodSync(s.env.CLAUDE_CONFIG_DIR, 0o777);
  assert.equal(await s.made.at(-1).brain.verify(), false);
  s.cleanup();
});

test('this computer\'s login is the owner\'s only: public use, the kiosk flag and a kiosk staff brain never get it', async () => {
  const k = computerSetup({ settings: { ...COMPUTER_SETTINGS, profile: 'kiosk' } });
  k.prof.v = 'kiosk';
  await k.router.start();
  const p = await k.router.providerForRun();
  assert.equal(p.name, 'openrouter', 'the backup, never the plan');
  assert.equal(k.made.filter((m) => m.brain).length, 0);
  await p.close();
  k.untouched();
  k.cleanup();
  // a kiosk's staff session with the same row as its provider: the operator's own fresh dir only
  const st = setup({ settings: { ...SETTINGS, staffProvider: null, provider: { name: 'claude-code', model: 'haiku', login: 'computer' } } });
  st.env.CLAUDE_CONFIG_DIR = join(st.root, 'cc');
  await st.router.setAudience({ audience: 'staff', operator: 'Ana', provider: 'claude-code' });
  const sp = await st.router.providerForRun();
  assert.equal(st.created.at(-1).brain.claudeConfig, undefined);
  assert.ok(st.created.at(-1).brain.dir.includes(`${sep}operator-`));
  await sp.close();
  await st.router.done();
  st.cleanup();
});

test('status.json says this engine reads provider.login, so Hub writes it only then', async () => {
  const { createStatus } = await import('../lib/server/status.mjs');
  const fs = { mkdirSync() {}, writeFileSync() {}, renameSync() {} };
  const st = createStatus({ path: '/x/status.json', fs, timers: { setInterval: () => 0, clearInterval() {} } });
  try {
    assert.equal(st.get().claudeLogin, true);
  } finally {
    st.close?.();
  }
  const hub = new URL('../hub/hands.py', import.meta.url);
  if (existsSync(hub)) assert.ok(readFileSync(hub, 'utf8').includes('value.get("claudeLogin") is True'), "Hub's check reads the same key");
});
