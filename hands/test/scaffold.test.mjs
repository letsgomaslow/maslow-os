import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync, mkdirSync, utimesSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as paths from '../lib/paths.mjs';
import {
  validateRequest, LineDecoder, encodeLine, reply, replyError, newRunId, newNonce,
  MAX_FRAME, RUN_ID_RE, NONCE_RE, PROVIDERS, SUBSCRIPTION_PROVIDERS, AUDIENCES, REQUEST_AUDIENCES, ERROR_CODES, CATEGORIES,
} from '../lib/protocol.mjs';
import { safeText, hostOf, appendActivity, appendAudit, appendStep, ROTATE_LINES, setLogSink, info } from '../lib/log.mjs';
import { desktopStepLine, RULE_ID_RE as AUDIT_RULE_ID_RE } from '../lib/access/audit.mjs';
import { RULE_ID_RE } from '../lib/policy/rules.mjs';
import { isStricter, floorViolations, originViolation, hardDenyReason, providerAllowed, imageTierAllowed, applyFloor, BLOCK_ALWAYS, FLOOR_LEVEL } from '../lib/risk/floor.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'hands-test-'));

// ---------------------------------------------------------------- paths

test('paths: MASLOW_HANDS_STATE_DIR overrides the state dir', () => {
  const env = { HOME: '/h', MASLOW_HANDS_STATE_DIR: '/x/state' };
  assert.equal(paths.stateDir(env), '/x/state');
  assert.equal(paths.settingsPath(env), '/x/state/settings.json');
  assert.equal(paths.activityPath(env), '/x/state/activity.jsonl');
  assert.equal(paths.auditPath(env), '/x/state/odoo-audit.jsonl');
  assert.equal(paths.enabledFlag(env), '/x/state/enabled');
});

test('paths: XDG_STATE_HOME and HOME defaults', () => {
  assert.equal(paths.stateDir({ HOME: '/h' }), '/h/.local/state/maslow-hands');
  const env = { HOME: '/h', XDG_STATE_HOME: '/s' };
  assert.equal(paths.stateDir(env), '/s/maslow-hands');
  assert.equal(paths.presenterFlag(env), '/s/omarchy/toggles/presenter');
  assert.equal(paths.kioskFlag(env), '/s/omarchy/toggles/kiosk');
  assert.equal(paths.kioskFlag({ HOME: '/h' }), '/h/.local/state/omarchy/toggles/kiosk');
  assert.equal(paths.presenterHandsFlag(env), '/s/kiosk/presenter-hands');
  assert.equal(paths.demoProfile(env), '/s/kiosk/demo-chrome');
});

test('paths: runtime dir and its overrides', () => {
  assert.equal(paths.socketPath({ XDG_RUNTIME_DIR: '/run/user/7' }), '/run/user/7/maslow-hands/hands.sock');
  assert.equal(paths.statusPath({ XDG_RUNTIME_DIR: '/r' }), '/r/maslow-hands/status.json');
  assert.equal(paths.socketPath({ MASLOW_HANDS_RUNTIME_DIR: '/t', XDG_RUNTIME_DIR: '/r' }), '/t/hands.sock');
  assert.equal(paths.operatorDir('deadbeef', { XDG_RUNTIME_DIR: '/r' }), '/r/maslow-hands/operator-deadbeef');
  assert.throws(() => paths.operatorDir('../x', {}));
});

test('paths: hyprSocket2 picks the newest instance at call time', () => {
  const dir = tmp();
  try {
    for (const [name, t] of [['old', 1000], ['new', 2000]]) {
      mkdirSync(join(dir, 'hypr', name), { recursive: true });
      const p = join(dir, 'hypr', name, '.socket2.sock');
      writeFileSync(p, '');
      utimesSync(p, t, t);
    }
    mkdirSync(join(dir, 'hypr', 'empty'));
    const env = { XDG_RUNTIME_DIR: dir, HYPRLAND_INSTANCE_SIGNATURE: 'old' };
    assert.equal(paths.hyprSocket2({ env }), join(dir, 'hypr', 'new', '.socket2.sock'));
    assert.equal(paths.hyprSocket2({ env: { XDG_RUNTIME_DIR: join(dir, 'none') } }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('paths: configPath stays inside config/', () => {
  assert.match(paths.configPath('apps.json'), /kiosk\/hands\/config\/apps\.json$|hands\/config\/apps\.json$/);
  assert.throws(() => paths.configPath('../x.json'));
});

test('paths: configPath looks in the user dir, then the package defaults, then the tree (HUB-PLAN 2.2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hands-cfg-'));
  try {
    const state = join(dir, 'state');
    const sys = join(dir, 'defaults');
    const env = { MASLOW_HANDS_STATE_DIR: state, MASLOW_HANDS_DEFAULTS_DIR: sys };
    const tree = join(paths.handsRoot(), 'config', 'prices.json');
    assert.deepEqual(paths.configDirs(env), [join(state, 'config'), sys, join(paths.handsRoot(), 'config')]);
    // nothing anywhere else: the tree, as before
    assert.equal(paths.configPath('prices.json', env), tree);
    // a missing name still points at the tree, so it fails where it always did
    assert.equal(paths.configPath('nope.json', env), join(paths.handsRoot(), 'config', 'nope.json'));
    mkdirSync(sys, { recursive: true });
    writeFileSync(join(sys, 'prices.json'), '{}');
    assert.equal(paths.configPath('prices.json', env), join(sys, 'prices.json'));
    // a directory by that name is skipped
    mkdirSync(join(state, 'config', 'prices.json'), { recursive: true });
    assert.equal(paths.configPath('prices.json', env), join(sys, 'prices.json'));
    rmSync(join(state, 'config', 'prices.json'), { recursive: true });
    writeFileSync(join(state, 'config', 'prices.json'), '{}');
    assert.equal(paths.configPath('prices.json', env), join(state, 'config', 'prices.json'));
    // other names are looked up on their own
    assert.equal(paths.configPath('apps.json', env), join(paths.handsRoot(), 'config', 'apps.json'));
    assert.throws(() => paths.configPath('../x.json', env));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('paths: policy files never come from the user or package dir, only the tree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hands-cfg-'));
  try {
    const user = join(dir, 'state', 'config');
    const sys = join(dir, 'defaults');
    const env = { MASLOW_HANDS_STATE_DIR: join(dir, 'state'), MASLOW_HANDS_DEFAULTS_DIR: sys };
    mkdirSync(user, { recursive: true });
    mkdirSync(sys, { recursive: true });
    for (const name of ['apps.json', 'connectors.json', 'odoo.json', 'odoo-allowlist.json', 'desktop-apps.json']) {
      writeFileSync(join(user, name), '{}');
      writeFileSync(join(sys, name), '{}');
      assert.equal(paths.configPath(name, env), join(paths.handsRoot(), 'config', name), name);
    }
    assert.deepEqual([...paths.CONFIG_OVERRIDABLE].sort(), ['groq-models.json', 'prices.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('paths: a user override that is a symlink or group/world-writable is skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hands-cfg-'));
  try {
    const user = join(dir, 'state', 'config');
    const env = { MASLOW_HANDS_STATE_DIR: join(dir, 'state'), MASLOW_HANDS_DEFAULTS_DIR: join(dir, 'none') };
    const tree = join(paths.handsRoot(), 'config', 'prices.json');
    mkdirSync(user, { recursive: true });
    writeFileSync(join(dir, 'real.json'), '{}');
    symlinkSync(join(dir, 'real.json'), join(user, 'prices.json'));
    assert.equal(paths.configPath('prices.json', env), tree);
    rmSync(join(user, 'prices.json'));
    writeFileSync(join(user, 'prices.json'), '{}');
    chmodSync(join(user, 'prices.json'), 0o666);
    assert.equal(paths.configPath('prices.json', env), tree);
    chmodSync(join(user, 'prices.json'), 0o620);
    assert.equal(paths.configPath('prices.json', env), tree);
    chmodSync(join(user, 'prices.json'), 0o644);
    assert.equal(paths.configPath('prices.json', env), join(user, 'prices.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('paths: the package defaults dir is /usr/share/maslow-hands/defaults unless the test env says', () => {
  assert.equal(paths.configDirs({ HOME: '/h' })[1], '/usr/share/maslow-hands/defaults');
  assert.equal(paths.configDirs({ HOME: '/h' })[0], '/h/.local/state/maslow-hands/config');
});

test('paths: isPackagedInstall only for the engine under /usr/lib/maslow-hands', () => {
  assert.equal(paths.isPackagedInstall('/usr/lib/maslow-hands'), true);
  assert.equal(paths.isPackagedInstall('/usr/lib/maslow-hands/engine'), true);
  assert.equal(paths.isPackagedInstall('/usr/lib/maslow-hands-old'), false);
  assert.equal(paths.isPackagedInstall('/home/maslow/.config/kiosk/hands'), false);
  // this checkout (kiosk repo, laptop kit) is never packaged
  assert.equal(paths.isPackagedInstall(), false);
});

// ---------------------------------------------------------------- protocol

const RUN = 'r-0123abcd';

test('protocol: ids', () => {
  assert.match(newRunId(), RUN_ID_RE);
  assert.match(newNonce(), NONCE_RE);
  assert.notEqual(newNonce(), newNonce());
});

test('protocol: provider and audience enums follow decisions.md', () => {
  // wave 3 (WAVE3 §0): Groq (API key) and local OpenAI-compatible servers
  assert.deepEqual([...PROVIDERS].sort(), ['claude-api', 'claude-code', 'codex', 'gemini', 'groq', 'local', 'openai-api', 'openrouter', 'scripted']);
  assert.deepEqual([...SUBSCRIPTION_PROVIDERS].sort(), ['claude-code', 'codex']);
  // owner 2026-12-26: a desktop's own person; never asked for by the `audience` op
  assert.deepEqual([...AUDIENCES], ['public', 'staff', 'owner']);
  assert.deepEqual([...REQUEST_AUDIENCES], ['public', 'staff']);
  assert.ok(CATEGORIES.includes('recordWrite'));
});

test('validateRequest: good start is normalized, unknown keys dropped', () => {
  const r = validateRequest({ v: 1, op: 'start', id: 7, goal: 'open quotes', mode: 'do', origin: { by: 'voice', turn: 't1' }, evil: 1 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.req, { op: 'start', id: 7, goal: 'open quotes', mode: 'do', target: 'demo', origin: { by: 'voice', turn: 't1' } });
});

test('validateRequest: rejects bad envelopes and bodies', () => {
  const bad = [
    null, [], 'x',
    { op: 'status' },                                   // no v
    { v: 2, op: 'status' },
    { v: 1, op: 'nope' },
    { v: 1, op: 'status', id: { a: 1 } },
    { v: 1, op: 'start', goal: '', mode: 'do', origin: { by: 'cli' } },
    { v: 1, op: 'start', goal: '   ', mode: 'do', origin: { by: 'cli' } },
    { v: 1, op: 'start', goal: 'x'.repeat(2001), mode: 'do', origin: { by: 'cli' } },
    { v: 1, op: 'start', goal: 'x', mode: 'yolo', origin: { by: 'cli' } },
    { v: 1, op: 'start', goal: 'x', mode: 'do' },
    { v: 1, op: 'start', goal: 'x', mode: 'do', origin: { by: 'brain' } },
    { v: 1, op: 'answer', run: RUN, confirm: 'c1' },                       // no allow
    { v: 1, op: 'answer', run: RUN, confirm: 'c1', allow: 'yes' },
    { v: 1, op: 'answer', run: 'r-xyz', confirm: 'c1', allow: true },
    { v: 1, op: 'answer', run: RUN, confirm: 'c1', question: 'q1', allow: true },
    { v: 1, op: 'answer', run: RUN, confirm: 'c1', allow: true, nonce: 'short' },
    { v: 1, op: 'answer', run: RUN, confirm: 'c1', allow: true, by: 'voice' }, // voice without turn/heard_at
    { v: 1, op: 'answer', run: RUN, question: 'q1' },
    { v: 1, op: 'answer', run: RUN, question: 'q1', option: 'o1', text: 'a' },
    { v: 1, op: 'stop' },
    { v: 1, op: 'stop', run: RUN, by: 'brain' },
    { v: 1, op: 'subscribe', run: 'all' },
    { v: 1, op: 'subscribe', run: '*', hello: {} },                          // hello without ui
    { v: 1, op: 'audience', audience: 'staff', operator: 'Ana' },            // no provider
    { v: 1, op: 'audience', audience: 'public', provider: 'codex' },
    { v: 1, op: 'audience', audience: 'operator' },
    { v: 1, op: 'audience', audience: 'owner' },
  ];
  for (const b of bad) {
    const r = validateRequest(b);
    assert.equal(r.ok, false, JSON.stringify(b));
    assert.equal(r.error.code, 'INVALID_REQUEST');
  }
});

test('validateRequest: answer and subscribe forms', () => {
  const nonce = newNonce();
  assert.deepEqual(validateRequest({ v: 1, op: 'answer', run: RUN, confirm: 'c3', nonce, allow: true }).req,
    { op: 'answer', run: RUN, confirm: 'c3', nonce, allow: true });
  const voice = validateRequest({ v: 1, op: 'answer', run: RUN, confirm: 'c3', allow: false, by: 'voice', turn_id: 't9', heard_at: 1797000000000, utterance_words: 2 });
  assert.equal(voice.ok, true);
  assert.equal(voice.req.heard_at, 1797000000000);
  assert.equal(validateRequest({ v: 1, op: 'answer', run: RUN, question: 'q1', option: 'o2' }).ok, true);
  assert.equal(validateRequest({ v: 1, op: 'answer', run: RUN, question: 'q1', text: 'the Newark one' }).ok, true);
  // the overlay's hello is validated; unknown keys are dropped
  const hello = { glide_ms: 400, screen: { w: 540, h: 960 }, reserved: [{ x: 16, y: 408, w: 508, h: 264 }], reduced_motion: false, app: 'overlay' };
  assert.deepEqual(validateRequest({ v: 1, op: 'subscribe', run: '*', ui: true, hello }).req,
    { op: 'subscribe', run: '*', ui: true, hello: { glide_ms: 400, screen: { w: 540, h: 960 }, reserved: [{ x: 16, y: 408, w: 508, h: 264 }], reduced_motion: false } });
  assert.equal(validateRequest({ v: 1, op: 'subscribe', run: '*', ui: true, hello: { glide_ms: 99999 } }).ok, false);
  assert.equal(validateRequest({ v: 1, op: 'subscribe', run: '*', ui: true, hello: { reserved: [{ x: 'a', y: 0, w: 1, h: 1 }] } }).ok, false);
  assert.equal(validateRequest({ v: 1, op: 'subscribe', run: '*', ui: true, hello: { reserved: new Array(9).fill({ x: 0, y: 0, w: 1, h: 1 }) } }).ok, false);
  assert.deepEqual(validateRequest({ v: 1, op: 'ui', reserved: [{ x: 1.4, y: 2, w: 3, h: 4 }], extra: 1 }).req, { op: 'ui', reserved: [{ x: 1, y: 2, w: 3, h: 4 }] });
  assert.equal(validateRequest({ v: 1, op: 'ui', reserved: [{ x: 0, y: 0, w: -1, h: 1 }] }).ok, false);
  assert.equal(validateRequest({ v: 1, op: 'audience', audience: 'staff', operator: 'Ana', provider: 'claude-code' }).ok, true);
  for (const op of ['status', 'reload', 'check_provider', 'kill']) assert.equal(validateRequest({ v: 1, op }).ok, true, op);
});

test('reply / replyError shapes', () => {
  assert.deepEqual(reply({ run: RUN }, 'a'), { v: 1, ok: true, result: { run: RUN }, id: 'a' });
  const e = replyError('HANDS_BUSY', 'busy\nnow');
  assert.deepEqual(e, { v: 1, ok: false, error: { code: 'HANDS_BUSY', message: 'busy now' } });
  assert.equal(replyError('MADE_UP').error.code, 'INTERNAL');
  assert.ok(ERROR_CODES.includes('INVALID_REQUEST'));
});

test('LineDecoder: framing across chunks, UTF-8 split, empty lines, bad JSON', () => {
  const d = new LineDecoder();
  const line = Buffer.from(encodeLine({ op: 'status', note: 'café' }));
  const cut = line.indexOf(0xa9); // second byte of é
  assert.deepEqual(d.push(line.subarray(0, cut)), []);
  assert.deepEqual(d.push(Buffer.concat([line.subarray(cut), Buffer.from('\n{"a":1}\nnot json\n{"b"')])), [
    { msg: { v: 1, op: 'status', note: 'café' } },
    { msg: { a: 1 } },
    { error: 'BAD_JSON' },
  ]);
  assert.equal(d.pending, 4);
  assert.deepEqual(d.push(':2}\n'), [{ msg: { b: 2 } }]);
});

test('LineDecoder: MAX_FRAME is inclusive of the newline; oversize dropped once and resyncs', () => {
  const d = new LineDecoder();
  const fits = '"' + 'a'.repeat(MAX_FRAME - 3) + '"\n'; // exactly MAX_FRAME bytes
  assert.equal(Buffer.byteLength(fits), MAX_FRAME);
  assert.equal(d.push(fits).length, 1);
  const big = '"' + 'a'.repeat(MAX_FRAME) + '"';
  const out = [];
  for (let i = 0; i < big.length; i += 4096) out.push(...d.push(big.slice(i, i + 4096)));
  out.push(...d.push('\n{"ok":1}\n'));
  assert.deepEqual(out, [{ error: 'FRAME_TOO_LARGE' }, { msg: { ok: 1 } }]);
  assert.throws(() => encodeLine({ s: 'x'.repeat(MAX_FRAME) }), /FRAME_TOO_LARGE/);
});

// ---------------------------------------------------------------- log

test('safeText: controls, bidi, URLs, cap', () => {
  const C = (n) => String.fromCharCode(n);
  assert.equal(safeText(`  a\nb${C(0x202e)}c${C(0x200b)}d${C(0x2028)}e  `), 'a b c d e');
  assert.equal(safeText('see https://erp.example.com/odoo/sales?id=4#x now'), 'see erp.example.com now');
  assert.equal(safeText('x'.repeat(200)).length, 160);
  assert.ok(safeText('x'.repeat(200)).endsWith('…'));
  assert.equal(safeText('abcdef', 4), 'abc…');
  assert.equal(safeText(null), '');
});

test('hostOf: strips user info, paths, queries; schemes only for non-network URLs', () => {
  assert.equal(hostOf('https://user:pw@ERP.Example.com:8443/web#id=3?x=1'), 'erp.example.com:8443');
  assert.equal(hostOf('http://127.0.0.1:8765/odoo/action-1?token=abc'), '127.0.0.1:8765');
  assert.equal(hostOf('file:///home/x/secret.txt'), 'file:');
  assert.equal(hostOf('data:text/html,<b>hi</b>'), 'data:');
  assert.equal(hostOf('not a url'), '');
  assert.equal(hostOf(undefined), '');
});

test('appendActivity: whitelisted fields only, 0600, rotation at 1000 lines', () => {
  const dir = tmp();
  try {
    const env = { MASLOW_HANDS_STATE_DIR: join(dir, 'state') };
    const rec = appendActivity({ run: RUN, source: 'voice', mode: 'do', category: 'recordWrite',
      host: 'https://erp.example.com/odoo/sales?q=secret', n_steps: 4, outcome: 'done',
      goal: 'email Ana my password', say: 'secret', typed: 'hunter2' }, { env });
    assert.deepEqual(Object.keys(rec), ['ts', 'run', 'source', 'mode', 'category', 'host', 'n_steps', 'outcome']);
    assert.equal(rec.host, 'erp.example.com');
    const file = paths.activityPath(env);
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /secret|hunter2|Ana|\/odoo/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(paths.stateDir(env)).mode & 0o777, 0o700);
    assert.equal(appendActivity({ run: 'bogus', host: '127.0.0.1:8765', outcome: 'weird' }, { env }).host, '127.0.0.1:8765');

    writeFileSync(file, '{}\n'.repeat(ROTATE_LINES));
    appendActivity({ run: RUN, outcome: 'stopped' }, { env });
    assert.ok(existsSync(file + '.1'));
    assert.equal(readFileSync(file + '.1', 'utf8').split('\n').length - 1, ROTATE_LINES);
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appendActivity: a failed run keeps its protocol error code, nothing else does', () => {
  const dir = tmp();
  try {
    const env = { MASLOW_HANDS_STATE_DIR: join(dir, 'state') };
    assert.equal(appendActivity({ run: RUN, outcome: 'failed', code: 'NO_TARGET' }, { env }).code, 'NO_TARGET');
    assert.equal(appendActivity({ run: RUN, outcome: 'failed', code: 'CDP_GATE' }, { env }).code, 'CDP_GATE');
    assert.equal('code' in appendActivity({ run: RUN, outcome: 'failed', code: 'secret text' }, { env }), false);
    assert.equal('code' in appendActivity({ run: RUN, outcome: 'failed', code: 'MADE_UP' }, { env }), false);
    assert.equal('code' in appendActivity({ run: RUN, outcome: 'done', code: 'NO_TARGET' }, { env }), false);
    assert.equal('code' in appendActivity({ run: RUN, outcome: 'failed' }, { env }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appendActivity: rotation at 512 KB', () => {
  const dir = tmp();
  try {
    const env = { MASLOW_HANDS_STATE_DIR: dir };
    const file = paths.activityPath(env);
    writeFileSync(file, ('x'.repeat(1023) + '\n').repeat(512)); // 512 KB, 512 lines
    appendActivity({ run: RUN, outcome: 'done' }, { env });
    assert.equal(statSync(file + '.1').size, 512 * 1024);
    assert.ok(statSync(file).size < 300);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appendAudit: names only, no values', () => {
  const dir = tmp();
  try {
    const env = { MASLOW_HANDS_STATE_DIR: dir };
    const rec = appendAudit({ run: RUN, transport: 'page', model: 'sale.order', method: 'search_read',
      fields: ['name', 'state', 'Robert; DROP'], domainFields: ['partner_id'], count: 2, ok: true,
      values: [{ name: 'S00042' }], domain: [['partner_id', '=', 'Acme']] }, { env });
    assert.deepEqual(rec.fields, ['name', 'state']);
    assert.doesNotMatch(readFileSync(paths.auditPath(env), 'utf8'), /S00042|Acme/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('info: scrubs secret keys and URL paths', () => {
  const lines = [];
  const prev = setLogSink((l) => lines.push(l));
  try {
    info('fetch', { url: 'https://generativelanguage.googleapis.com/v1/models?key=AIza123', key: 'AIza123', status: 403 });
  } finally {
    setLogSink(prev);
  }
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /AIza123|\/v1\/models/);
  assert.match(lines[0], /generativelanguage\.googleapis\.com/);
});

// ---------------------------------------------------------------- floor

const base = () => ({
  schemaVersion: 1, enabled: true, mode: 'guide',
  allowedSites: [{ origin: 'http://127.0.0.1:8765', label: 'mock' }, { origin: 'https://erp.example.com', label: 'ERP' }],
  provider: { name: 'gemini', model: 'gemini-flash', dataTier: 'unknown' },
  confirmByVoice: [],
  killSwitch: { engaged: false, at: null, reason: null },
});

test('isStricter: default-like settings pass', () => {
  assert.equal(isStricter(base()), true);
  assert.equal(isStricter({ ...base(), confirmByVoice: ['recordWrite'], policy: { standardInput: 'confirm', recordWrite: 'block' } }), true);
  assert.equal(isStricter({ ...base(), staffProvider: { name: 'claude-code', model: 'x' } }), true);
});

test('isStricter: everything below the floor is refused', () => {
  const cases = [
    { confirmByVoice: ['financialTransaction'] },
    { confirmByVoice: ['outboundSend'] },
    { allowedSites: [{ origin: 'http://127.0.0.1:*' }] },
    { allowedSites: [{ origin: 'https://*.example.com' }] },
    { allowedSites: [{ origin: 'https://accounts.google.com' }] },
    { allowedSites: [{ origin: 'https://foo.claude.ai' }] },
    { allowedSites: [{ origin: 'https://claude.ai' }] },
    { allowedSites: [{ origin: 'http://erp.example.com' }] },
    { allowedSites: [{ origin: 'http://127.0.0.1' }] },
    { allowedSites: [{ origin: 'http://127.0.0.1:8673' }] },
    { allowedSites: [{ origin: 'http://localhost:3000' }] },
    { allowedSites: [{ origin: 'https://erp.example.com/odoo' }] },
    { allowedSites: [{ origin: 'https://erp.example.com/' }] },
    { allowedSites: [{ origin: 'https://a@erp.example.com' }] },
    { allowedSites: [{ origin: 'https://x.com' }, { origin: 'https://x.com' }] },
    { allowedSites: Array.from({ length: 21 }, (_, i) => ({ origin: `https://s${i}.example.com` })) },
    { provider: { name: 'claude-code', model: 'x' } },
    { provider: { name: 'gpt-unknown', model: 'x' } },
    { provider: { name: 'gemini', model: 'x', dataTier: 'gratis' } },
    { policy: { financialTransaction: 'confirm' } },
    { policy: { recordWrite: 'auto' } },
    { policy: { madeUp: 'block' } },
    { mode: 'yolo' },
  ];
  for (const c of cases) assert.equal(isStricter({ ...base(), ...c }), false, JSON.stringify(c));
  assert.equal(isStricter({ ...base(), allowedSites: [{ origin: 'http://127.0.0.1:9333' }] }, { cdpPort: 9333 }), false);
  assert.match(floorViolations({ ...base(), confirmByVoice: ['outboundSend'] })[0], /outboundSend/);
});

test('floor helpers', () => {
  for (const c of BLOCK_ALWAYS) assert.equal(applyFloor(c, 'auto'), 'block');
  assert.equal(applyFloor('recordWrite', 'auto'), 'confirm');
  assert.equal(applyFloor('standardInput', 'confirm'), 'confirm');
  assert.equal(applyFloor('nope', 'auto'), 'block');
  for (const c of CATEGORIES) assert.ok(c in FLOOR_LEVEL, c);
  assert.equal(hardDenyReason('https://claude.ai/artifact/Sd5Z3uuHXVKukKv8Fz5tdX'), null);
  assert.equal(hardDenyReason('https://claude.ai/artifact/Sd5Z3uuHXVKukKv8Fz5tdX?x=1'), 'hard_deny');
  assert.equal(hardDenyReason('https://claude.ai/chat/abc'), 'hard_deny');
  assert.equal(hardDenyReason('javascript:alert(1)'), 'deny_scheme');
  assert.equal(hardDenyReason('https://checkout.stripe.com/pay'), 'hard_deny');
  assert.equal(originViolation('https://erp.example.com'), null);
  assert.equal(originViolation('http://localhost:8765'), null);
  assert.equal(providerAllowed('gemini', 'public'), true);
  assert.equal(providerAllowed('openrouter', 'public'), true);
  assert.equal(providerAllowed('claude-code', 'public'), false);
  assert.equal(providerAllowed('codex', 'staff'), true);
  assert.equal(providerAllowed('scripted', 'public'), false);
  assert.equal(providerAllowed('scripted', 'public', { dev: true }), true);
  // owner 2026-12-26: a desktop's own person may use a subscription brain; public never
  assert.equal(providerAllowed('claude-code', 'owner'), true);
  assert.equal(providerAllowed('codex', 'owner'), true);
  assert.equal(providerAllowed('openrouter', 'owner'), true);
  assert.equal(providerAllowed('scripted', 'owner'), false);
  assert.equal(providerAllowed('claude-code', 'visitor'), false);
  assert.equal(imageTierAllowed({ name: 'claude-code' }, { audience: 'owner' }), true);
  assert.equal(imageTierAllowed({ name: 'claude-code' }, { audience: 'public' }), false);
  assert.equal(imageTierAllowed({ name: 'claude-code' }, { audience: 'owner', erpTarget: true }), false);
});

test('floor (owner 2026-12-26): a subscription provider only on the desktop profile; backupProvider never one', () => {
  const sub = { name: 'claude-code', model: 'claude-sonnet-5-6' };
  assert.deepEqual(floorViolations({ provider: sub }), ['provider: subscription brain in public use']);
  assert.deepEqual(floorViolations({ profile: 'kiosk', provider: sub }), ['provider: subscription brain in public use']);
  assert.deepEqual(floorViolations({ profile: 'desktop', provider: sub }), []);
  assert.deepEqual(floorViolations({ profile: 'desktop', provider: sub, backupProvider: { name: 'codex', model: '' } }), ['backupProvider: subscription brain in public use']);
  assert.deepEqual(floorViolations({ profile: 'desktop', provider: sub, backupProvider: { name: 'openrouter', model: 'openai/gpt-6.1-terra', dataTier: 'paid' } }), []);
  assert.deepEqual(floorViolations({ backupProvider: { name: 'nope' } }), ['backupProvider: unknown provider']);
});

test('review wave 2 #10: preset lines, run-end preset and step lines with `rule` survive the writers', () => {
  const dir = tmp();
  try {
    const env = { MASLOW_HANDS_STATE_DIR: dir };
    const p = appendActivity({ kind: 'preset', from: 'browser', to: 'lockdown', by: 'hub', staff: false, at: '2026-12-21T20:00:00.000Z', goal: 'x' }, { env });
    assert.deepEqual(Object.keys(p), ['ts', 'kind', 'from', 'to', 'by', 'staff', 'at']);
    assert.equal(p.to, 'lockdown');
    assert.equal(appendActivity({ kind: 'preset', from: '../x', to: 'c-front', by: 'root' }, { env }).from, null);
    const end = appendActivity({ run: RUN, outcome: 'done', preset: 'c-front-desk', memory: { replayed: 3, healed: 1, secret: 'x' } }, { env });
    assert.equal(end.preset, 'c-front-desk');
    assert.deepEqual(end.memory, { replayed: 3, healed: 1 });
    assert.equal(appendActivity({ run: RUN, outcome: 'done', preset: 'Bad Id' }, { env }).preset, undefined);

    const line = desktopStepLine({ run: RUN, n: 4, route: 'cdp', target: { appId: 'web:https://erp.example.com/odoo' }, action: { kind: 'type', i: 9, text: 'hunter2' },
      assessment: { level: 'block', category: 'recordWrite', rule: { id: 'discount-over-50', title: 'x' } }, by: 'blocked' });
    assert.equal(line.rule, 'discount-over-50');
    const rec = appendStep({ ...line, extra: 'page text' }, { env });
    assert.equal(rec.rule, 'discount-over-50');
    assert.equal(rec.by, 'blocked');
    assert.equal(rec.len, 7);
    assert.equal(rec.app, 'erp.example.com', 'host only');
    assert.equal(rec.extra, undefined);
    const text = readFileSync(paths.stepsPath(env), 'utf8');
    assert.doesNotMatch(text, /hunter2|page text/);
    assert.equal(statSync(paths.stepsPath(env)).mode & 0o777, 0o600);
    assert.equal(appendStep({ ...line, rule: 'Bad Rule!' }, { env }).rule, undefined);
    assert.equal(desktopStepLine({ ...line, action: { kind: 'click' }, assessment: { rule: { id: '../x' } } }).rule, undefined);
    assert.equal(String(AUDIT_RULE_ID_RE), String(RULE_ID_RE), 'audit.mjs keeps the rules id pattern');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
