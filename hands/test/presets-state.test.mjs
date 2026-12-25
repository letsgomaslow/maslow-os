// Wave 2 lane `modes`: preset.json / voice.json state (design/WAVE2.md §1.2, §1.3). Runs against
// a temp runtime dir, with the real wave-1 access state and with a fake one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPresetState, presetLine, PRESET_FILE, VOICE_FILE } from '../lib/access/preset-state.mjs';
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
  assert.equal(both(env2, { profile: 'desktop' }).ps.get().id, 'desktop', 'desktop boot is desktop');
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
  assert.equal(ps.get().id, 'desktop');
  assert.deepEqual(ps.set('lockdown', hub()), { ok: true, prev: 'desktop', narrowed: true });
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
  assert.equal(presetLine({ to: 'browser', by: 'expiry', staff: 'yes', at: 'T' }).staff, false);
  assert.equal(presetLine({ to: 'browser', by: 'hub', at: 'T' }).from, null);
  assert.equal(typeof presetLine({ to: 'browser', by: 'hub' }).at, 'string');
});

// wave 3 §0, §4.3: voice.json says the profile and whether the orb may go full-screen; a settings
// change is picked up by refreshVoice() without a preset switch.
test('wave 3: voice.json carries profile and orbFullscreen; refreshVoice follows settings', (t) => {
  const env = tmpEnv(t);
  const d = both(env, { profile: 'desktop' });
  assert.deepEqual(readJson(d.ps.voicePath), { voice: 'full', preset: 'desktop', profile: 'desktop', orbFullscreen: true, at: '2026-12-21T12:00:00.000Z' });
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
