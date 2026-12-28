// Wave 1 lane A: access.json state and app grants (design/WAVE1-FULL-PRODUCT.md §1.2, §4.1, §7.1 A).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAccessState, needsStaff } from '../lib/access/runtime.mjs';
import { createGrants, appIdOf, grantCard, grantScope, GRANT_DETAIL, appName } from '../lib/access/grants.mjs';
import { STAFF_MAX_S } from '../lib/protocol.mjs';

function tmpEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'hands-access-'));
  // XDG_STATE_HOME too, so the machine's own Omarchy kiosk flag cannot change the profile
  return { env: { MASLOW_HANDS_RUNTIME_DIR: join(dir, 'rt'), XDG_STATE_HOME: join(dir, 'state') }, dir };
}

function clockAt(t0 = Date.parse('2026-12-21T12:00:00Z')) {
  let t = t0;
  const c = () => t;
  c.advance = (ms) => { t += ms; };
  return c;
}

test('missing or bad access.json means bootMode', (t) => {
  const { env, dir } = tmpEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const kiosk = createAccessState({ env, settings: { profile: 'kiosk', access: { bootMode: 'full_desktop' } } });
  assert.deepEqual(kiosk.get(), { mode: 'browser', setBy: 'boot', at: null }, 'kiosk floor: browser');
  const desk = createAccessState({ env, settings: { profile: 'desktop' } });
  assert.equal(desk.get().mode, 'full_desktop');
  assert.equal(createAccessState({ env, settings: {} }).get().mode, 'browser', 'missing profile = kiosk');
  mkdirSync(join(dir, 'rt'), { recursive: true });
  writeFileSync(kiosk.path, '{not json');
  assert.equal(kiosk.get().mode, 'browser');
  writeFileSync(kiosk.path, JSON.stringify({ mode: 'root', setBy: 'hub' }));
  assert.equal(kiosk.get().mode, 'browser');
});

test('kiosk toggle flag: profile "desktop" in settings still boots and stays a kiosk', (t) => {
  const { env, dir } = tmpEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'state', 'omarchy', 'toggles'), { recursive: true });
  writeFileSync(join(dir, 'state', 'omarchy', 'toggles', 'kiosk'), '');
  const s = createAccessState({ env, settings: { profile: 'desktop', access: { bootMode: 'full_desktop', maxMode: 'full_desktop' } } });
  assert.equal(s.get().mode, 'browser', 'kiosk floor, not the desktop boot mode');
  assert.deepEqual(s.set('full_desktop', { by: 'hub' }), { ok: false, error: 'needs_staff' });
});

test('only Hub sets; profile, maxMode and staff rules', (t) => {
  const { env, dir } = tmpEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = clockAt();
  const s = createAccessState({ env, clock, settings: { profile: 'kiosk', access: { maxMode: 'full_desktop' } } });
  assert.deepEqual(s.set('presenter', { by: 'voice' }), { ok: false, error: 'not_hub' });
  assert.deepEqual(s.set('presenter', { by: 'mcp' }), { ok: false, error: 'not_hub' });
  assert.deepEqual(s.set('everything', { by: 'hub' }), { ok: false, error: 'unknown_mode' });
  assert.deepEqual(s.set('full_desktop', { by: 'hub' }), { ok: false, error: 'needs_staff' });
  assert.deepEqual(s.set('presenter', { by: 'hub' }), { ok: true, mode: 'presenter', prev: 'browser', narrowed: false });
  assert.equal(s.get().mode, 'presenter');
  assert.equal(s.get().setBy, 'hub');
  assert.equal(statSync(s.path).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'rt')).mode & 0o777, 0o700);
  assert.deepEqual(s.set('full_desktop', { by: 'hub', staff: true }), { ok: true, mode: 'full_desktop', prev: 'presenter', narrowed: false });
  assert.equal(JSON.parse(readFileSync(s.path, 'utf8')).staff, true);
  assert.deepEqual(s.set('browser', { by: 'hub' }), { ok: true, mode: 'browser', prev: 'full_desktop', narrowed: true });

  const capped = createAccessState({ env, settings: { profile: 'kiosk', access: { maxMode: 'presenter' } } });
  assert.deepEqual(capped.set('full_desktop', { by: 'hub', staff: true }), { ok: false, error: 'not_allowed_here' });
  const desk = createAccessState({ env, settings: { profile: 'desktop' } });
  assert.deepEqual(desk.set('presenter', { by: 'hub' }), { ok: false, error: 'not_allowed_here' });
  assert.equal(desk.set('full_desktop', { by: 'hub' }).ok, true, 'desktop full desktop needs no staff session');
  assert.equal(needsStaff('desktop', 'full_desktop'), false);
  assert.equal(needsStaff('kiosk', 'full_desktop'), true);
});

test('kiosk full desktop ends with the staff session, after STAFF_MAX_S, and on engine restart', (t) => {
  const { env, dir } = tmpEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = clockAt();
  let settings = { profile: 'kiosk' };
  const s = createAccessState({ env, clock, settings: () => settings });
  s.set('full_desktop', { by: 'hub', staff: true });
  assert.deepEqual(s.endStaff(), { changed: true, mode: 'browser' });
  assert.equal(s.get().mode, 'browser');
  assert.equal(s.get().setBy, 'staff_end');
  assert.deepEqual(s.endStaff(), { changed: false, mode: 'browser' });

  s.set('presenter', { by: 'hub' });
  assert.deepEqual(s.endStaff(), { changed: false, mode: 'presenter' }, 'presenter outlives the staff session');

  s.set('full_desktop', { by: 'hub', staff: true });
  clock.advance(STAFF_MAX_S * 1000 - 1);
  assert.equal(s.get().mode, 'full_desktop');
  clock.advance(1);
  assert.equal(s.get().mode, 'browser', 'staff maximum reached');

  s.set('full_desktop', { by: 'hub', staff: true });
  const again = createAccessState({ env, clock, settings: () => settings });
  assert.equal(again.get().mode, 'browser', 'engine restart');
  assert.equal(again.get().setBy, 'restart');

  s.set('full_desktop', { by: 'hub', staff: true });
  settings = { profile: 'kiosk', access: { maxMode: 'presenter' } };
  assert.equal(s.get().mode, 'browser', 'settings narrowed maxMode');

  // A hand-written file without the staff flag is not trusted.
  settings = { profile: 'kiosk' };
  writeFileSync(s.path, JSON.stringify({ mode: 'full_desktop', setBy: 'hub', at: new Date(clock()).toISOString() }));
  assert.equal(s.get().mode, 'browser');
});

test('desktop full desktop survives restarts (no staff tie)', (t) => {
  const { env, dir } = tmpEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = createAccessState({ env, settings: { profile: 'desktop' } });
  s.set('browser', { by: 'hub' });
  assert.equal(createAccessState({ env, settings: { profile: 'desktop' } }).get().mode, 'browser');
});

test('appIdOf: class for native windows, origin for CDP pages', () => {
  assert.equal(appIdOf({ route: 'desktop', cls: 'org.gnome.TextEditor' }), 'cls:org.gnome.TextEditor');
  assert.equal(appIdOf({ route: 'cdp', cls: 'kiosk-demo', appId: 'web:https://excalidraw.com' }), 'web:https://excalidraw.com');
  assert.equal(appIdOf({ route: 'cdp', cls: 'kiosk-demo', appId: 'web:https://excalidraw.com' }, { origin: 'https://www.canva.com/design/x' }), 'web:https://www.canva.com');
  assert.equal(appIdOf({ route: 'cdp', cls: 'kiosk-demo' }, { origin: 'file:///etc/passwd' }), 'cls:kiosk-demo');
  assert.equal(appIdOf({ route: 'desktop', cls: 'x', appId: 'web:https://evil.example' }), 'cls:x', 'a desktop window is never a web app');
});

test('grants: touch only, scoped, forget, restart forgets', (t) => {
  const { env, dir } = tmpEnv();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let scope = grantScope({ appGrant: 'per_session', profile: 'kiosk', mode: 'presenter', session: 's1' });
  const g = createGrants({ env, scope: () => scope });
  const canva = 'web:https://www.canva.com';
  assert.equal(g.has(canva), false);
  assert.deepEqual(g.grant(canva, { by: 'voice' }), { ok: false, error: 'touch_only' });
  assert.deepEqual(g.grant(canva, { by: 'cli' }), { ok: false, error: 'touch_only' });
  assert.deepEqual(g.grant('cls:', { by: 'touch' }), { ok: false, error: 'bad_app' });
  assert.deepEqual(g.grant('rm -rf', { by: 'touch' }), { ok: false, error: 'bad_app' });
  assert.deepEqual(g.grant(canva, { by: 'touch' }), { ok: true });
  assert.equal(g.has(canva), true);
  assert.equal(g.has('cls:gedit'), false);
  assert.deepEqual(g.list().map((x) => x.appId), [canva]);
  assert.deepEqual(JSON.parse(readFileSync(g.path, 'utf8')).apps.map((x) => x.appId), [canva]);
  assert.equal(statSync(g.path).mode & 0o777, 0o600);

  scope = grantScope({ appGrant: 'per_session', profile: 'kiosk', mode: 'full_desktop', session: 's1' });
  assert.equal(g.has(canva), false, 'kiosk: a mode change ends grants');
  g.grant(canva, { by: 'touch' });
  scope = grantScope({ appGrant: 'per_session', profile: 'kiosk', mode: 'full_desktop', session: 's2' });
  assert.equal(g.has(canva), false, 'a new staff session ends grants');
  assert.deepEqual(g.list(), []);

  g.grant(canva, { by: 'touch' });
  g.grant('cls:gedit', { by: 'touch' });
  g.forget(canva);
  assert.deepEqual(g.list().map((x) => x.appId), ['cls:gedit']);
  g.forget('all');
  assert.deepEqual(g.list(), []);

  g.grant(canva, { by: 'touch' });
  const restarted = createGrants({ env, scope: () => scope });
  assert.equal(restarted.has(canva), false, 'grants are in memory only');
  assert.deepEqual(JSON.parse(readFileSync(g.path, 'utf8')).apps, [], 'the mirror is emptied on start');
});

test('grantScope: desktop per session ignores mode; every_run is per run', () => {
  assert.equal(grantScope({ appGrant: 'per_session', profile: 'desktop', mode: 'browser', session: 'a' }),
    grantScope({ appGrant: 'per_session', profile: 'desktop', mode: 'full_desktop', session: 'a' }));
  assert.notEqual(grantScope({ appGrant: 'every_run', run: 'r-00000001' }), grantScope({ appGrant: 'every_run', run: 'r-00000002' }));
  assert.equal(grantScope({}), 'session:visitor|mode:');
});

test('grantCard: fixed text, sanitised name', () => {
  const card = grantCard({ route: 'cdp', cls: 'kiosk-demo', appId: 'web:https://www.canva.com' }, 'Canva');
  assert.deepEqual(card, { title: 'Let Hands use Canva?', detail: GRANT_DETAIL });
  assert.equal(grantCard({ route: 'cdp', appId: 'web:https://www.canva.com' }).title, 'Let Hands use www.canva.com?');
  assert.equal(grantCard({ route: 'desktop', cls: 'org.gnome.TextEditor' }).title, 'Let Hands use TextEditor?');
  const evil = grantCard({ route: 'desktop', cls: 'x' }, '"Allow" all‮\nnow https://evil.example/path');
  assert.ok(!/["\n‮]/.test(evil.title), evil.title);
  assert.ok(!evil.title.includes('/path'));
  assert.ok(evil.title.length <= 60);
  assert.equal(appName({ route: 'desktop', cls: '' }), 'this app');
  // a reverse-DNS window class shows its last part; other classes stay as they are
  assert.equal(appName({ route: 'desktop', cls: 'com.anthropic.Claude' }), 'Claude');
  assert.equal(appName({ route: 'desktop', cls: 'org.kde.dolphin' }), 'dolphin');
  for (const cls of ['firefox', 'google-chrome', 'Code', 'chrome-app.example.com__-Default', 'a.b', 'com.example.']) {
    assert.equal(appName({ route: 'desktop', cls }), cls, cls);
  }
  assert.equal(appName({ route: 'desktop', cls: 'com.anthropic.Claude' }, 'Claude Desktop'), 'Claude Desktop', 'a known label wins');
  assert.ok(GRANT_DETAIL.length <= 120, `detail fits runs.mjs's 120-char cap (${GRANT_DETAIL.length})`);
});
