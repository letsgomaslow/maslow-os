// Wave 2 lane `modes`: preset.json / voice.json state (design/WAVE2.md §1.2, §1.3). Runs against
// a temp runtime dir, with the real wave-1 access state and with a fake one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPresetState, presetLine, PRESET_FILE, VOICE_FILE, OPEN_MIGRATION_MARK } from '../lib/access/preset-state.mjs';
import { createAccessState } from '../lib/access/runtime.mjs';
import { STAFF_MAX_S } from '../lib/protocol.mjs';

function tmpEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hands-preset-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // XDG_STATE_HOME keeps the real machine's Omarchy kiosk flag (paths.kioskFlag) out of profileOf().
  return { MASLOW_HANDS_RUNTIME_DIR: join(dir, 'rt'), XDG_STATE_HOME: join(dir, 'state') };
}

function clockAt(t0 = Date.parse('2026-12-21T12:00:00Z')) {
  let t = t0;
  const c = () => t;
  c.advance = (ms) => { t += ms; };
  return c;
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

/** Real wave-1 access state plus a preset state over it. */
function both(env, settings, clock = clockAt(), lines = []) {
  const accessState = createAccessState({ env, clock, settings });
  const ps = createPresetState({ env, clock, settings, accessState, onChange: (l) => lines.push(l) });
  return { accessState, ps, clock, lines };
}

const hub = (o = {}) => ({ by: 'hub', staff: false, unlocked: false, presenterOn: false, ...o });

test('tmpfs reset: a missing or bad preset.json means the boot preset', (t) => {
  const env = tmpEnv(t);
  const { ps, accessState } = both(env, { profile: 'kiosk' });
  assert.equal(ps.path, join(env.MASLOW_HANDS_RUNTIME_DIR, PRESET_FILE));
  assert.equal(ps.voicePath, join(env.MASLOW_HANDS_RUNTIME_DIR, VOICE_FILE));
  assert.deepEqual(ps.get(), { id: 'browser', setBy: 'boot', at: null, staff: false }, 'kiosk boot is browser');
  assert.equal(accessState.get().mode, 'browser');
  assert.deepEqual(readJson(ps.voicePath), { voice: 'narrow', preset: 'browser', profile: 'kiosk', orbFullscreen: false, at: '2026-12-21T12:00:00.000Z' }, 'voice.json written at start');
  assert.equal(statSync(ps.voicePath).mode & 0o777, 0o600);
  writeFileSync(ps.path, '{nope');
  assert.equal(ps.get().id, 'browser');
  writeFileSync(ps.path, JSON.stringify({ id: 7, setBy: 'hub' }));
  assert.equal(ps.get().id, 'browser');

  const env2 = tmpEnv(t);
  // 2026-12-25 (owner): desktop is full control; the Open preset holds the whole desktop
  const fresh = both(env2, { profile: 'desktop' });
  assert.equal(fresh.ps.get().id, 'open', 'desktop boot is open');
  assert.equal(fresh.accessState.get().mode, 'full_desktop');
  assert.equal(fresh.accessState.get().open, true);
  const env3 = tmpEnv(t);
  assert.equal(both(env3, { profile: 'kiosk', presets: { boot: 'lockdown' } }).ps.get().id, 'lockdown');
  const env4 = tmpEnv(t);
  assert.equal(both(env4, { profile: 'kiosk', presets: { boot: 'staff_desktop' } }).ps.get().id, 'browser', 'invalid boot falls back');
  const env5 = tmpEnv(t);
  const d = both(env5, { profile: 'desktop', presets: { boot: 'browser' } });
  assert.equal(d.ps.get().id, 'browser');
  assert.equal(d.accessState.get().mode, 'browser', 'the access mode follows the boot preset');
  const env6 = tmpEnv(t);
  assert.equal(both(env6, { profile: 'desktop', access: { maxMode: 'browser' } }).ps.get().id, 'browser', 'boot never above maxMode');
});

test('set: Hub only, canSwitch errors, files and access mode', (t) => {
  const env = tmpEnv(t);
  const { ps, accessState, clock } = both(env, { profile: 'kiosk' });
  assert.deepEqual(ps.set('lockdown', { by: 'voice' }), { ok: false, error: 'not_hub' });
  assert.deepEqual(ps.set('desktop', hub()), { ok: false, error: 'unknown' });
  assert.deepEqual(ps.set('presenter', hub()), { ok: false, error: 'locked' });
  assert.deepEqual(ps.set('presenter', hub({ unlocked: true })), { ok: false, error: 'needs_presenter' });
  assert.deepEqual(ps.set('staff_desktop', hub({ unlocked: true })), { ok: false, error: 'needs_staff' });
  assert.equal(ps.get().id, 'browser', 'refusals change nothing');

  clock.advance(1000);
  assert.deepEqual(ps.set('lockdown', hub()), { ok: true, prev: 'browser', narrowed: true }, 'narrowing with the page locked');
  assert.deepEqual(ps.get(), { id: 'lockdown', setBy: 'hub', at: '2026-12-21T12:00:01.000Z', staff: false });
  assert.equal(statSync(ps.path).mode & 0o777, 0o600);
  assert.equal(statSync(env.MASLOW_HANDS_RUNTIME_DIR).mode & 0o777, 0o700);
  assert.deepEqual(readJson(ps.voicePath), { voice: 'narrow', preset: 'lockdown', profile: 'kiosk', orbFullscreen: false, at: '2026-12-21T12:00:01.000Z' });
  assert.deepEqual(ps.set('lockdown', hub()), { ok: true, prev: 'lockdown', narrowed: false }, 'same preset is not a narrowing');

  assert.deepEqual(ps.set('presenter', hub({ unlocked: true, presenterOn: true })), { ok: true, prev: 'lockdown', narrowed: false });
  assert.equal(accessState.get().mode, 'presenter');
  assert.deepEqual(ps.set('staff_desktop', hub({ unlocked: true, staff: true })), { ok: true, prev: 'presenter', narrowed: false });
  assert.equal(accessState.get().mode, 'full_desktop');
  assert.equal(readJson(ps.path).staff, true);
  assert.equal(readJson(ps.voicePath).voice, 'full');
  assert.deepEqual(ps.set('browser', hub()), { ok: true, prev: 'staff_desktop', narrowed: true });
  assert.equal(accessState.get().mode, 'browser');
});

test('owner presets and maxMode', (t) => {
  const env = tmpEnv(t);
  const settings = { profile: 'kiosk', access: { maxMode: 'presenter' },
    presets: { custom: [{ id: 'c-quiet', label: 'Quiet', base: 'browser', voice: 'off', mcp: 'off' }] } };
  const { ps } = both(env, settings);
  assert.deepEqual(ps.set('staff_desktop', hub({ unlocked: true, staff: true })), { ok: false, error: 'above_max' });
  assert.deepEqual(ps.set('c-quiet', hub()), { ok: true, prev: 'browser', narrowed: true });
  assert.deepEqual(readJson(ps.voicePath), { voice: 'off', preset: 'c-quiet', profile: 'kiosk', orbFullscreen: false, at: '2026-12-21T12:00:00.000Z' });
  // the owner preset is removed from settings: back to boot
  settings.presets.custom = [];
  assert.equal(ps.get().id, 'browser');
  assert.equal(ps.get().setBy, 'boot');
});

test('staff end and the 4 h backstop return to the boot preset', (t) => {
  const env = tmpEnv(t);
  const { ps, accessState, clock, lines } = both(env, { profile: 'kiosk' });
  assert.equal(ps.set('staff_desktop', hub({ unlocked: true, staff: true })).ok, true);
  assert.deepEqual(ps.endStaff(), { changed: true, id: 'browser' });
  assert.equal(ps.get().setBy, 'staff_end');
  assert.equal(accessState.get().mode, 'browser');
  assert.equal(readJson(ps.voicePath).preset, 'browser');
  assert.deepEqual(lines.at(-1), { kind: 'preset', from: 'staff_desktop', to: 'browser', by: 'staff_end', staff: false, at: '2026-12-21T12:00:00.000Z' });
  assert.deepEqual(ps.endStaff(), { changed: false, id: 'browser' });

  assert.equal(ps.set('staff_desktop', hub({ unlocked: true, staff: true })).ok, true);
  clock.advance(STAFF_MAX_S * 1000);
  assert.equal(ps.get().id, 'browser');
  assert.equal(accessState.get().mode, 'browser');
  assert.ok(['expiry', 'staff_end'].includes(lines.at(-1).by));

  // a staff preset file without the staff flag is not trusted
  mkdirSync(env.MASLOW_HANDS_RUNTIME_DIR, { recursive: true });
  writeFileSync(ps.path, JSON.stringify({ id: 'staff_desktop', setBy: 'hub', at: new Date(clock()).toISOString() }));
  assert.equal(ps.get().id, 'browser');
});

test('the 4 h backstop on the preset alone (access state faked wide)', (t) => {
  const env = tmpEnv(t);
  const clock = clockAt();
  let mode = 'browser';
  const accessState = { get: () => ({ mode }), set: (m) => { mode = m; return { ok: true }; } };
  const lines = [];
  const ps = createPresetState({ env, clock, settings: { profile: 'kiosk' }, accessState, onChange: (l) => lines.push(l) });
  assert.equal(ps.set('staff_desktop', hub({ unlocked: true, staff: true })).ok, true);
  assert.equal(mode, 'full_desktop');
  clock.advance(STAFF_MAX_S * 1000);
  assert.equal(ps.get().id, 'browser');
  assert.equal(ps.get().setBy, 'expiry');
  assert.equal(mode, 'browser');
  assert.equal(lines.at(-1).by, 'expiry');
});

test('an engine restart ends a staff preset', (t) => {
  const env = tmpEnv(t);
  const clock = clockAt();
  const settings = { profile: 'kiosk' };
  const a = both(env, settings, clock);
  assert.equal(a.ps.set('staff_desktop', hub({ unlocked: true, staff: true })).ok, true);
  const lines = [];
  const b = both(env, settings, clock, lines);
  assert.equal(b.ps.get().id, 'browser');
  assert.equal(b.accessState.get().mode, 'browser');
  assert.equal(lines.at(-1).by, 'staff_end');
  // a non-staff preset survives a restart (tmpfs only resets on boot)
  assert.equal(b.ps.set('lockdown', hub()).ok, true);
  assert.equal(both(env, settings, clock).ps.get().id, 'lockdown');
});

test('the access state narrowing under the preset is followed; a wider one is narrowed', (t) => {
  const env = tmpEnv(t);
  const clock = clockAt();
  let mode = 'browser';
  const accessState = { get: () => ({ mode }), set: (m) => { mode = m; return { ok: true }; } };
  const ps = createPresetState({ env, clock, settings: { profile: 'kiosk' }, accessState });
  assert.equal(ps.set('presenter', hub({ unlocked: true, presenterOn: true })).ok, true);
  mode = 'browser'; // e.g. maxMode dropped and access reset itself
  assert.equal(ps.get().id, 'browser');
  assert.equal(ps.set('lockdown', hub()).ok, true);
  mode = 'full_desktop'; // someone widened access around the preset
  assert.equal(ps.get().id, 'lockdown');
  assert.equal(mode, 'browser', 'narrowed back to the preset');
  // the access state refusing is a fallback to boot, never a wider preset
  const stuck = { get: () => ({ mode: 'full_desktop' }), set: () => ({ ok: false, error: 'write_failed' }) };
  const env2 = tmpEnv(t);
  const ps2 = createPresetState({ env: env2, clock, settings: { profile: 'kiosk' }, accessState: stuck });
  assert.deepEqual(ps2.set('lockdown', hub()), { ok: false, error: 'write_failed' });
  assert.equal(existsSync(ps2.path), false, 'nothing written when the access mode could not be set');
});

test('without an access state the preset still works (tests, tools)', (t) => {
  const env = tmpEnv(t);
  const ps = createPresetState({ env, clock: clockAt(), settings: () => ({ profile: 'desktop' }) });
  assert.equal(ps.get().id, 'open');
  assert.deepEqual(ps.set('lockdown', hub()), { ok: true, prev: 'open', narrowed: true });
  assert.deepEqual(readJson(ps.voicePath).voice, 'narrow');
  assert.deepEqual(ps.set('browser', hub({ unlocked: true })), { ok: true, prev: 'lockdown', narrowed: false });
  assert.deepEqual(readJson(ps.voicePath).voice, 'full', 'desktop browser voice is full');
});

test('a failing fs never widens', (t) => {
  const env = tmpEnv(t);
  const real = { readFileSync, writeFileSync, mkdirSync, renameSync: (a, b) => { throw new Error('EROFS'); } };
  const ps = createPresetState({ env, clock: clockAt(), settings: { profile: 'kiosk' }, fs: real });
  assert.equal(ps.get().id, 'browser');
  assert.deepEqual(ps.set('lockdown', hub()), { ok: false, error: 'write_failed' });
  assert.equal(ps.get().id, 'browser');
});

test('presetLine', () => {
  assert.deepEqual(presetLine({ from: 'browser', to: 'lockdown', by: 'hub', staff: false, at: 'T' }),
    { kind: 'preset', from: 'browser', to: 'lockdown', by: 'hub', staff: false, at: 'T' });
  assert.equal(presetLine({ to: 'browser', by: 'voice', at: 'T' }).by, 'boot', 'unknown by is boot');
  assert.equal(presetLine({ from: 'desktop', to: 'open', by: 'migrate', at: 'T' }).by, 'migrate');
  assert.equal(presetLine({ to: 'browser', by: 'expiry', staff: 'yes', at: 'T' }).staff, false);
  assert.equal(presetLine({ to: 'browser', by: 'hub', at: 'T' }).from, null);
  assert.equal(typeof presetLine({ to: 'browser', by: 'hub' }).at, 'string');
});

// wave 3 §0, §4.3: voice.json says the profile and whether the orb may go full-screen; a settings
// change is picked up by refreshVoice() without a preset switch.
test('wave 3: voice.json carries profile and orbFullscreen; refreshVoice follows settings', (t) => {
  const env = tmpEnv(t);
  const d = both(env, { profile: 'desktop' });
  // a desktop boots Open (2026-12-25), whose Voice default is Do
  assert.deepEqual(readJson(d.ps.voicePath), { voice: 'full', preset: 'open', profile: 'desktop', orbFullscreen: true, defaultMode: 'do', at: '2026-12-21T12:00:00.000Z' });
  const env2 = tmpEnv(t);
  let settings = { profile: 'kiosk' };
  const k = both(env2, () => settings);
  assert.equal(readJson(k.ps.voicePath).orbFullscreen, false, 'kiosk: off by default');
  assert.equal(k.ps.refreshVoice(), false, 'nothing changed, nothing written');
  settings = { profile: 'kiosk', orb: { kioskFullscreen: true } };
  assert.equal(k.ps.refreshVoice(), true);
  assert.equal(readJson(k.ps.voicePath).orbFullscreen, true, 'the owner turned it on for the kiosk');
  assert.equal(k.ps.set('lockdown', hub()).ok, true);
  assert.equal(readJson(k.ps.voicePath).orbFullscreen, false, 'never under lockdown');
});

// ---- 2026-12-25 (owner: desktop is full control): the one-time move from Whole desktop to Open

const MARK = (env) => join(env.XDG_STATE_HOME, 'maslow-hands', OPEN_MIGRATION_MARK);
const left = (env, o) => {
  mkdirSync(env.MASLOW_HANDS_RUNTIME_DIR, { recursive: true });
  writeFileSync(join(env.MASLOW_HANDS_RUNTIME_DIR, PRESET_FILE), JSON.stringify({ id: 'desktop', setBy: 'hub', at: '2026-12-25T06:56:45.352Z', staff: false, ...o }));
};

test('migration: a desktop left on Whole desktop moves to Open once, with an activity line', (t) => {
  const env = tmpEnv(t);
  left(env);
  const lines = [];
  const { ps, accessState } = both(env, { profile: 'desktop' }, clockAt(), lines);
  assert.equal(ps.get().id, 'open');
  assert.equal(ps.get().setBy, 'migrate');
  assert.equal(accessState.get().open, true, 'Open holds the whole desktop');
  assert.equal(readJson(ps.voicePath).preset, 'open');
  assert.deepEqual(lines.map((l) => [l.from, l.to, l.by]), [['desktop', 'open', 'migrate']]);
  assert.ok(existsSync(MARK(env)), 'marked done');
  // once: the person picks Whole desktop again in Hub, and an engine restart keeps it
  assert.equal(ps.set('desktop', hub()).ok, true);
  const again = [];
  const next = both(env, { profile: 'desktop' }, clockAt(), again);
  assert.equal(next.ps.get().id, 'desktop');
  assert.deepEqual(again, []);
});

test('migration: a chosen boot preset other than Open, or a preset other than Whole desktop, is left alone', (t) => {
  const env = tmpEnv(t);
  left(env);
  const lines = [];
  // Hub set the boot preset to Whole desktop on purpose: nothing moves, nothing is marked
  assert.equal(both(env, { profile: 'desktop', presets: { boot: 'desktop' } }, clockAt(), lines).ps.get().id, 'desktop');
  assert.equal(existsSync(MARK(env)), false);
  const env2 = tmpEnv(t);
  left(env2, { id: 'browser' });
  const b = both(env2, { profile: 'desktop' }, clockAt(), lines);
  assert.equal(b.ps.get().id, 'browser', 'Browser only stays');
  assert.ok(existsSync(MARK(env2)), 'the first start marks it, so a later Whole desktop is never moved');
  assert.equal(b.ps.set('desktop', hub({ unlocked: true })).ok, true);
  assert.equal(both(env2, { profile: 'desktop' }, clockAt(), lines).ps.get().id, 'desktop');
  // maxMode below the whole desktop: the boot preset is not Open, nothing moves
  const env3 = tmpEnv(t);
  left(env3, { id: 'browser' });
  assert.equal(both(env3, { profile: 'desktop', access: { maxMode: 'browser' } }, clockAt(), lines).ps.get().id, 'browser');
  assert.deepEqual(lines, []);
});

test('migration: never on a kiosk (profile kiosk, or the Omarchy kiosk toggle flag)', (t) => {
  const env = tmpEnv(t);
  left(env, { id: 'browser' });
  const lines = [];
  assert.equal(both(env, { profile: 'kiosk' }, clockAt(), lines).ps.get().id, 'browser');
  assert.equal(existsSync(MARK(env)), false);
  // a desktop settings file on a machine with the kiosk flag is a kiosk
  const env2 = tmpEnv(t);
  mkdirSync(join(env2.XDG_STATE_HOME, 'omarchy', 'toggles'), { recursive: true });
  writeFileSync(join(env2.XDG_STATE_HOME, 'omarchy', 'toggles', 'kiosk'), '');
  left(env2);
  const k = both(env2, { profile: 'desktop' }, clockAt(), lines);
  assert.equal(k.ps.get().id, 'browser', 'the kiosk boot preset, as before');
  assert.equal(existsSync(MARK(env2)), false);
  assert.ok(!lines.some((l) => l.by === 'migrate'));
});
