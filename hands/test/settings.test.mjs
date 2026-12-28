// H12 settings: schema + floor validation, load() fallbacks, originAllowed, watch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';

import { validate, load, originAllowed, defaults, providerFor, watch, wideSettings, memoryOf } from '../lib/settings.mjs';

function good(over = {}) {
  return {
    schemaVersion: 1, enabled: true, mode: 'do',
    allowedSites: [{ origin: 'http://127.0.0.1:8765', label: 'Hands test pages (mock ERP)' }],
    provider: { name: 'openrouter', model: 'anthropic/claude-haiku-5.5', dataTier: 'paid' },
    confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
    revision: 3, updatedAt: '2026-12-21T17:05:00Z', updatedBy: 'hub',
    ...over,
  };
}
const site = (origin) => ({ allowedSites: [{ origin, label: 'x' }] });

// [title, overrides, ok?, error substring]
const ROWS = [
  ['valid settings', {}, true],
  ['defaults are valid', null, true],
  ['gemini provider', { provider: { name: 'gemini', model: 'gemini-2.5-flash', dataTier: 'unknown' } }, true],
  ['dataTier omitted', { provider: { name: 'gemini', model: 'gemini-2.5-flash' } }, true],
  ['staff subscription brain', { staffProvider: { name: 'claude-code', model: '', dataTier: 'unknown' } }, true],
  ['https origin', site('https://erp.example.com'), true],
  ['localhost with port', site('http://localhost:8765'), true],
  ['floor: financialTransaction in confirmByVoice', { confirmByVoice: ['financialTransaction'] }, false, 'confirmByVoice'],
  ['floor: outboundSend in confirmByVoice', { confirmByVoice: ['outboundSend'] }, false, 'confirmByVoice'],
  ['floor: * port', site('http://127.0.0.1:*'), false, 'allowedSites[0]'],
  ['floor: *. host wildcard', site('https://*.example-erp.com'), false, 'wildcard'],
  ['floor: accounts.google.com', site('https://accounts.google.com'), false, 'hard_deny'],
  ['floor: claude.ai subdomain', site('https://x.claude.ai'), false, 'hard_deny'],
  ['floor: http non-local', site('http://erp.example.com'), false, 'http_not_local'],
  ['floor: local without port', site('http://127.0.0.1'), false, 'local_needs_port'],
  ['floor: payload port 8673', site('http://127.0.0.1:8673'), false, 'reserved_port'],
  ['floor: fleet console 3000', site('http://localhost:3000'), false, 'reserved_port'],
  ['floor: path in origin', site('https://erp.example.com/odoo'), false, 'not_exact_origin'],
  ['dataTier free (decisions.md: NYC Gemini key)', { provider: { name: 'gemini', model: 'gemini-2.5-flash', dataTier: 'free' } }, true],
  ['floor: dataTier bogus', { provider: { name: 'gemini', model: 'gemini-2.5-flash', dataTier: 'gratis' } }, false, 'dataTier'],
  ['openrouter variant id', { provider: { name: 'openrouter', model: 'meta-llama/llama-4:free', dataTier: 'paid' } }, true],
  ['openrouter repeated colons', { provider: { name: 'openrouter', model: 'a/b:::', dataTier: 'paid' } }, false, 'model'],
  ['floor: subscription brain as public provider', { provider: { name: 'claude-code', model: '' } }, false, 'subscription'],
  ['floor: policy lowers recordWrite', { policy: { recordWrite: 'auto' } }, false, 'below floor'],
  ['policy may raise', { policy: { standardInput: 'confirm' } }, true],
  ['too many sites', { allowedSites: Array.from({ length: 21 }, (_, i) => ({ origin: `https://s${i}.example.com`, label: 'x' })) }, false, 'more than 20'],
  ['duplicate site', { allowedSites: [{ origin: 'https://a.example', label: 'a' }, { origin: 'https://a.example', label: 'b' }] }, false, 'duplicate'],
  ['label too long', { allowedSites: [{ origin: 'https://a.example', label: 'x'.repeat(61) }] }, false, 'label'],
  ['label with bidi override', { allowedSites: [{ origin: 'https://a.example', label: 'a\u202eb' }] }, false, 'label'],
  ['unknown top-level key (phase 2 brain)', { brain: 'claude-code' }, false, 'brain: unknown key'],
  ['unknown provider', { provider: { name: 'llama', model: 'x' } }, false, 'provider'],
  ['bad gemini model', { provider: { name: 'gemini', model: 'Gemini Pro!' } }, false, 'model'],
  ['bad openrouter model', { provider: { name: 'openrouter', model: 'claude-haiku' } }, false, 'model'],
  // HUB-PLAN Phase 3: per-model reply length and reasoning effort, OpenRouter only
  ['openrouter reasoning and maxTokens', { provider: { name: 'openrouter', model: 'google/gemini-3.8-flash', dataTier: 'paid', reasoning: 'low', maxTokens: 4096 } }, true],
  ['openrouter reasoning none', { provider: { name: 'openrouter', model: 'google/gemini-3.8-flash', reasoning: 'none' } }, true],
  ['openrouter reasoning bogus', { provider: { name: 'openrouter', model: 'google/gemini-3.8-flash', reasoning: 'max' } }, false, 'reasoning: one of'],
  ['openrouter maxTokens too small', { provider: { name: 'openrouter', model: 'a/b', maxTokens: 10 } }, false, 'maxTokens'],
  ['openrouter maxTokens too large', { provider: { name: 'openrouter', model: 'a/b', maxTokens: 100000 } }, false, 'maxTokens'],
  ['openrouter maxTokens not an integer', { provider: { name: 'openrouter', model: 'a/b', maxTokens: 1024.5 } }, false, 'maxTokens'],
  ['reasoning on a gemini brain', { provider: { name: 'gemini', model: 'gemini-2.5-flash', reasoning: 'low' } }, false, 'only for an OpenRouter brain'],
  ['maxTokens on a staff groq brain', { staffProvider: { name: 'groq', model: 'openai/gpt-oss-20b', maxTokens: 2048 } }, false, 'staffProvider.maxTokens'],
  ['scripted provider outside dev', { provider: { name: 'scripted', model: 'replay' } }, false, 'scripted'],
  ['mode unknown', { mode: 'auto' }, false, 'mode'],
  ['schemaVersion 2', { schemaVersion: 2 }, false, 'schemaVersion'],
  ['killSwitch missing', { killSwitch: undefined }, false, 'killSwitch'],
  ['revision negative', { revision: -1 }, false, 'revision'],
];

for (const [title, over, ok, err] of ROWS) {
  test(`validate: ${title}`, () => {
    const obj = over === null ? defaults() : good(over);
    const v = validate(obj);
    assert.equal(v.ok, ok, v.ok ? 'expected failure' : v.errors.join('; '));
    if (err) assert.ok(v.errors.some((e) => e.includes(err)), `want "${err}" in ${v.errors.join('; ')}`);
  });
}

test('validate: scripted provider allowed in dev', () => {
  assert.equal(validate(good({ provider: { name: 'scripted', model: 'replay' } }), { dev: true }).ok, true);
});

test('validate: the live CDP port is refused', () => {
  const v = validate(good(site('http://127.0.0.1:41234')), { cdpPort: 41234 });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('cdp_port')));
});

// ---------------------------------------------------------------- originAllowed

const S = good({ allowedSites: [{ origin: 'http://127.0.0.1:8765', label: 'm' }, { origin: 'https://erp.example.com', label: 'e' }] });
const ORIGINS = [
  ['http://127.0.0.1:8765/odoo/sales?x=1', true],
  ['https://erp.example.com/odoo', true],
  ['https://erp.example.com:443/odoo', true],
  ['https://erp.example.com:8443/', false],
  ['http://erp.example.com/', false],
  ['https://evil.erp.example.com/', false],
  ['https://user:pw@erp.example.com/', false],
  ['http://127.0.0.1:8673/', false],
  ['javascript:alert(1)', false],
  ['data:text/html,x', false],
  ['chrome://settings', false],
  ['not a url', false],
];
for (const [url, want] of ORIGINS) {
  test(`originAllowed(${url}) → ${want}`, () => assert.equal(originAllowed(url, S), want));
}

test('originAllowed refuses the live CDP port and hard-denied hosts even when listed', () => {
  const listed = { allowedSites: [{ origin: 'http://127.0.0.1:9222' }, { origin: 'https://accounts.google.com' }] };
  assert.equal(originAllowed('http://127.0.0.1:9222/json', listed, { cdpPort: 9222 }), false);
  assert.equal(originAllowed('https://accounts.google.com/', listed), false);
  assert.equal(originAllowed('http://127.0.0.1:9222/json', listed), true);
});

test('providerFor picks staffProvider only for staff', () => {
  const s = good({ staffProvider: { name: 'codex', model: '' } });
  assert.equal(providerFor(s, 'public').name, 'openrouter');
  assert.equal(providerFor(s, 'staff').name, 'codex');
  assert.equal(providerFor(good(), 'staff').name, 'openrouter');
});

// ---------------------------------------------------------------- load (temp dir, real fs)

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'hands-settings-'));
  try {
    return fn(dir, { MASLOW_HANDS_STATE_DIR: dir, HOME: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const writeSettings = (dir, obj, mode = 0o600) => {
  const f = join(dir, 'settings.json');
  writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj));
  chmodSync(f, mode);
  return f;
};

test('load: missing file → defaults, disabled, no error', () => withDir((dir, env) => {
  const r = load({ env });
  assert.equal(r.error, null);
  assert.equal(r.enabled, false);
  assert.equal(r.settings.enabled, false);
}));

test('load: valid + flag → enabled; without flag → not enabled', () => withDir((dir, env) => {
  writeSettings(dir, good());
  assert.equal(load({ env }).enabled, false);
  writeFileSync(join(dir, 'enabled'), '');
  const r = load({ env });
  assert.equal(r.error, null);
  assert.equal(r.enabled, true);
  assert.equal(r.revision, 3);
}));

test('load: the Omarchy kiosk flag turns profile "desktop" into kiosk (HUB-PLAN §2)', () => withDir((dir, env) => {
  writeSettings(dir, good({ profile: 'desktop', memory: { enabled: true, review: 'self' } }));
  assert.equal(load({ env }).settings.profile, 'desktop');
  assert.equal(memoryOf(load({ env }).settings).review, 'self');
  const toggles = join(dir, '.local', 'state', 'omarchy', 'toggles');
  mkdirSync(toggles, { recursive: true });
  writeFileSync(join(toggles, 'kiosk'), '');
  const r = load({ env });
  assert.equal(r.error, null);
  assert.equal(r.settings.profile, 'kiosk');
  assert.equal(wideSettings(r.settings).profile, 'kiosk');
  assert.equal(memoryOf(r.settings).review, 'hub', 'kiosk floor: saved steps are reviewed in Hub');
}));

test('load: kill switch engaged → not enabled', () => withDir((dir, env) => {
  writeSettings(dir, good({ killSwitch: { engaged: true, at: 'now', reason: 'hub' } }));
  writeFileSync(join(dir, 'enabled'), '');
  assert.equal(load({ env }).enabled, false);
}));

test('load: below the floor → disabled with settingsError', () => withDir((dir, env) => {
  writeSettings(dir, good({ confirmByVoice: ['financialTransaction'] }));
  writeFileSync(join(dir, 'enabled'), '');
  const r = load({ env });
  assert.equal(r.enabled, false);
  assert.match(r.error, /confirmByVoice/);
  assert.equal(r.settings.enabled, false);
}));

test('load: bad JSON → disabled', () => withDir((dir, env) => {
  writeSettings(dir, '{"schemaVersion":');
  assert.match(load({ env }).error, /not JSON/);
}));

test('load: world-writable file → disabled', () => withDir((dir, env) => {
  writeSettings(dir, good(), 0o666);
  assert.match(load({ env }).error, /writable/);
}));

test('load: symlinked file → disabled', () => withDir((dir, env) => {
  const real = join(dir, 'real.json');
  writeFileSync(real, JSON.stringify(good()));
  chmodSync(real, 0o600);
  symlinkSync(real, join(dir, 'settings.json'));
  assert.match(load({ env }).error, /regular file/);
}));

test('load: oversized file → disabled', () => withDir((dir, env) => {
  writeSettings(dir, ' '.repeat(70 * 1024) + '{}');
  assert.match(load({ env }).error, /too large/);
}));

// ---------------------------------------------------------------- watch (fake fs)

test('watch: debounced callback for settings.json only; close stops it', () => {
  const emitter = new EventEmitter();
  let handler;
  let closed = false;
  const fakeFs = {
    watch(dir, opts, cb) {
      handler = cb;
      emitter.close = () => { closed = true; };
      return emitter;
    },
  };
  const timers = [];
  const fakeSet = (fn) => { timers.push(fn); return timers.length; };
  const fakeClear = (id) => { timers[id - 1] = null; };
  let calls = 0;
  const close = watch(() => calls++, { fs: fakeFs, env: { MASLOW_HANDS_STATE_DIR: '/s' }, setTimeout: fakeSet, clearTimeout: fakeClear });
  handler('rename', 'other.json');
  handler('rename', 'settings.json');
  handler('change', 'settings.json');
  timers.forEach((t) => t && t());
  assert.equal(calls, 1);
  close();
  assert.equal(closed, true);
  handler('change', 'settings.json');
  timers.forEach((t) => t && t());
  assert.equal(calls, 1);
});

test('watch: a missing directory does not throw', () => {
  const close = watch(() => {}, { fs: { watch() { throw new Error('ENOENT'); } }, env: { MASLOW_HANDS_STATE_DIR: '/nope' } });
  close();
});

test('load works on a nested state dir created 0700', () => withDir((dir) => {
  const nested = join(dir, 'a');
  mkdirSync(nested, { mode: 0o700 });
  writeSettings(nested, good());
  assert.equal(load({ env: { MASLOW_HANDS_STATE_DIR: nested } }).error, null);
}));

// ---------------------------------------------------------------- wave A review fixes

test('load: owner uid comes from deps; another owner → disabled', () => withDir((dir, env) => {
  writeSettings(dir, good());
  assert.match(load({ env, uid: (process.getuid?.() ?? 0) + 1 }).error, /not owned/);
  assert.equal(load({ env, uid: process.getuid?.() }).error, null);
}));

test('load: a FIFO in place of the file does not hang and is refused', () => withDir((dir, env) => {
  const fifo = join(dir, 'settings.json');
  try {
    execFileSync('mkfifo', [fifo]);
  } catch {
    return; // no mkfifo here
  }
  assert.match(load({ env }).error, /regular file/);
}));

test('defaults: OpenRouter is the paid default brain (decisions.md)', () => {
  assert.equal(defaults().provider.dataTier, 'paid');
  assert.equal(validate(defaults()).ok, true);
});

test('defaults: the mock ERP for kiosks and the kit, no sites for a packaged install (HUB-PLAN 2.3)', () => {
  // this checkout is a source tree, so the default stays the mock ERP
  assert.deepEqual(defaults().allowedSites, [{ origin: 'http://127.0.0.1:8765', label: 'Hands test pages (mock ERP)' }]);
  assert.deepEqual(defaults({ packaged: false }).allowedSites, defaults().allowedSites);
  const pkg = defaults({ packaged: true });
  assert.deepEqual(pkg.allowedSites, []);
  assert.equal(validate(pkg).ok, true);
  // a fresh copy each call: nobody can edit the shared default
  defaults().allowedSites[0].label = 'x';
  assert.equal(defaults().allowedSites[0].label, 'Hands test pages (mock ERP)');
});

test('defaults: an existing settings file is read as written, never replaced by the defaults', withDir((dir) => {
  const env = { MASLOW_HANDS_STATE_DIR: dir };
  const file = join(dir, 'settings.json');
  const text = JSON.stringify(good({ enabled: false }));
  writeFileSync(file, text, { mode: 0o600 });
  const r = load({ env });
  assert.equal(r.error, null);
  assert.deepEqual(r.settings.allowedSites, good().allowedSites);
  assert.equal(readFileSync(file, 'utf8'), text);
}));

test('originAllowed and the floor treat every loopback name as local', () => {
  const s = good({ allowedSites: [{ origin: 'http://127.0.0.1:8765', label: 'm' }] });
  for (const url of ['https://localhost.:8673/', 'https://[::1]:3000/', 'https://127.0.0.2:8673/', 'https://0.0.0.0:3000/']) {
    assert.equal(originAllowed(url, { ...s, allowedSites: [{ origin: new URL(url).origin, label: 'x' }] }), false, url);
    assert.equal(validate(good(site(new URL(url).origin))).ok, false, url);
  }
  assert.equal(originAllowed('http://127.0.0.5:9222/', { ...s, allowedSites: [{ origin: 'http://127.0.0.5:9222', label: 'x' }] }, { cdpPort: 9222 }), false);
});

// ---------------------------------------------------------------- owner 2026-12-26: desktop brains, model ids, backup

test('defaults per profile: a kiosk keeps OpenRouter; a desktop gets Sonnet 5.6 on Claude Code plus the Terra backup', () => {
  const k = defaults({ packaged: false });
  assert.deepEqual(k.provider, { name: 'openrouter', model: 'anthropic/claude-haiku-5.5', dataTier: 'paid' });
  assert.equal('backupProvider' in k, false, 'a kiosk file is unchanged');
  assert.equal('profile' in k, false);
  assert.deepEqual(defaults({ packaged: false, profile: 'kiosk' }), k);
  const d = defaults({ packaged: false, profile: 'desktop' });
  assert.deepEqual(d.provider, { name: 'claude-code', model: 'claude-sonnet-5-6', effort: 'low' });
  assert.deepEqual(d.backupProvider, { name: 'openrouter', model: 'openai/gpt-6.1-terra', dataTier: 'paid' });
  assert.equal(d.profile, 'desktop');
  assert.equal(d.mode, 'do');
  assert.deepEqual(d.allowedSites, []);
  const v = validate(d);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
});

test('a subscription provider is a desktop\'s only; the backup is never one; effort is claude-code only', () => {
  const desk = (over) => good({ profile: 'desktop', allowedSites: [], ...over });
  assert.match(validate(good({ provider: { name: 'claude-code', model: 'sonnet' } })).error, /provider: subscription brain in public use/);
  assert.equal(validate(desk({ provider: { name: 'claude-code', model: 'sonnet' } })).ok, true);
  assert.equal(validate(desk({ provider: { name: 'codex', model: '' } })).ok, true);
  assert.match(validate(desk({ backupProvider: { name: 'codex', model: '' } })).error, /backupProvider: subscription brain/);
  assert.equal(validate(good({ backupProvider: null })).ok, true);
  assert.equal(validate(good({ backupProvider: { name: 'openrouter', model: 'openai/gpt-6.1-terra', dataTier: 'paid' } })).ok, true);
  assert.match(validate(good({ backupProvider: { name: 'nope', model: 'x' } })).error, /backupProvider/);
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(validate(desk({ provider: { name: 'claude-code', model: 'claude-sonnet-5-6', effort } })).ok, true, effort);
  }
  assert.match(validate(desk({ provider: { name: 'claude-code', model: '', effort: 'turbo' } })).error, /provider.effort: one of/);
  assert.match(validate(desk({ provider: { name: 'codex', model: '', effort: 'low' } })).error, /only for a Claude Code brain/);
  assert.match(validate(good({ provider: { name: 'openrouter', model: 'openai/gpt-6.1-terra', effort: 'low' } })).error, /only for a Claude Code brain/);
});

test('onboarding 2026-12-27: login "computer" only on the owner\'s Claude Code provider row', () => {
  const desk = (over) => good({ profile: 'desktop', allowedSites: [], ...over });
  assert.equal(validate(desk({ provider: { name: 'claude-code', model: 'claude-sonnet-5-6', effort: 'low', login: 'computer' } })).ok, true);
  assert.match(validate(desk({ provider: { name: 'claude-code', model: '', login: 'hands' } })).error, /provider.login: computer/);
  assert.match(validate(desk({ provider: { name: 'codex', model: '', login: 'computer' } })).error, /provider.login: only for the owner's Claude Code brain/);
  assert.match(validate(desk({ staffProvider: { name: 'claude-code', model: '', login: 'computer' } })).error, /staffProvider.login: only for the owner's/);
  assert.match(validate(good({ provider: { name: 'claude-code', model: '', login: 'computer' } })).error, /subscription brain in public use/, 'a kiosk still refuses the plan');
});

test('Claude Code and Codex model ids validate (protocol lists them); malformed ones do not', async () => {
  const { CLAUDE_CODE_MODELS, CODEX_MODELS } = await import('../lib/protocol.mjs');
  assert.deepEqual([...CLAUDE_CODE_MODELS], ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'sonnet', 'opus', 'haiku']);
  assert.deepEqual([...CODEX_MODELS], ['gpt-6-luna', 'gpt-5.6-terra']);
  const desk = (p) => good({ profile: 'desktop', allowedSites: [], provider: p });
  for (const model of CLAUDE_CODE_MODELS) {
    assert.equal(validate(desk({ name: 'claude-code', model })).ok, true, model);
    assert.equal(validate(good({ staffProvider: { name: 'claude-code', model } })).ok, true, model);
  }
  for (const model of CODEX_MODELS) assert.equal(validate(desk({ name: 'codex', model })).ok, true, model);
  for (const model of ['Sonnet', 'claude sonnet', 'x;rm -rf', 'claude-sonnet-5-6[1m]']) {
    assert.match(validate(desk({ name: 'claude-code', model })).error, /provider.model: malformed/, model);
  }
});

test('settings files written before the owner change still load', () => {
  // a kiosk's file, a laptop's desktop file from Hub (desktop_defaults), and one with a staff brain
  const files = [
    good(),
    good({ profile: 'desktop', allowedSites: [], access: { bootMode: 'full_desktop' } }),
    good({ staffProvider: { name: 'claude-code', model: 'haiku', dataTier: 'paid' } }),
    good({ staffProvider: { name: 'codex', model: '' } }),
  ];
  for (const f of files) assert.equal(validate(f).ok, true, JSON.stringify(validate(f).errors));
});

test('providerFor: public use never names a subscription brain when a backup is set; owner names the provider', () => {
  const s = defaults({ packaged: false, profile: 'desktop' });
  assert.equal(providerFor(s, 'owner').name, 'claude-code');
  assert.equal(providerFor(s, 'public').model, 'openai/gpt-6.1-terra');
  assert.equal(providerFor({ ...s, backupProvider: null }, 'public').name, 'claude-code', 'no backup: the router refuses it');
  assert.equal(providerFor(good(), 'public').name, 'openrouter');
});
