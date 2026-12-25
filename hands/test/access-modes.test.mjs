// Wave 1 lane A: access modes, targets, points and budgets (design/WAVE1-FULL-PRODUCT.md §1, §4.6, §7.1 A).
// Fake Hyprland JSON only; nothing live.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PROFILES, ACCESS_MODES, FLOOR_DENY_CLASSES, defaultsAccess, validateAccess, allowedModes, listTargets,
  checkTarget, checkPoint, budgetsFor, refreshTarget, isSignInClass, isDeniedClass, isErpTarget, effectiveAccess,
  validateBudgets, profileOf, kioskToggleOn, SLOT_WORKSPACE_IDS, KIOSK_APP_WORKSPACE, VOICE_WORKSPACE, PAYLOAD_CLASS, flattenLayers, outsideReason,
} from '../lib/access/modes.mjs';
import { SLOT_WORKSPACES, REFUSED_WORKSPACES, PAYLOAD_CLASS as WIN_PAYLOAD, hypr } from '../lib/cdp/windows.mjs';
import { MAX_STEPS, MAX_TOKENS_PER_RUN, RUN_HARD_CAP_S } from '../lib/protocol.mjs';

const DEMO_PID = 500;

function client(address, cls, ws, o = {}) {
  return {
    address, class: cls, title: o.title ?? `${cls} window`, pid: o.pid ?? 900, workspace: { id: ws, name: String(ws) },
    monitor: o.monitor ?? 0, at: o.at ?? [0, 0], size: o.size ?? [540, 960], mapped: true, hidden: false,
    floating: !!o.floating, pinned: !!o.pinned, fullscreen: o.fullscreen ?? 0, ...(o.extra ?? {}),
  };
}
const monitor = (id, name, ws, o = {}) => ({ id, name, x: o.x ?? 0, y: o.y ?? 0, width: 1920, height: 1080, scale: 2, transform: 3,
  activeWorkspace: { id: ws, name: String(ws) }, specialWorkspace: o.special ?? { id: 0, name: '' }, disabled: false });

/** One window per interesting case; the active workspace is chosen per test. */
const CLIENTS = [
  client('0xpay', PAYLOAD_CLASS, 1, { pid: 300 }),
  client('0xws1', 'org.gnome.TextEditor', 1),
  client('0xdemo4', 'kiosk-demo', 4, { pid: DEMO_PID, title: 'Excalidraw - Google Chrome' }),
  client('0xapp5', 'chrome-excalidraw.com__-Default', 5, { pid: DEMO_PID, title: 'Excalidraw' }),
  client('0xnative5', 'org.gnome.TextEditor', 5, { at: [0, 0], size: [540, 400] }),
  client('0xterm5', 'Alacritty', 5, { at: [0, 400], size: [540, 560] }),
  client('0xvoice6', 'org.gnome.TextEditor', 6),
  client('0xbtop9', 'org.omarchy.btop', 9),
  client('0xkp9', 'org.keepassxc.KeePassXC', 9),
  client('0xpin9', 'pinentry-qt', 9),
  client('0xsign9', 'chrome-accounts.google.com__-Default', 9, { pid: DEMO_PID }),
  client('0xcanva9', 'chrome-www.canva.com__-Default', 9, { pid: 700, title: 'Canva' }),
];

const hy = (active) => ({ clients: CLIENTS, monitors: [monitor(0, 'eDP-1', active)], workspaces: [] });
const ids = (ts) => ts.map((t) => t.address).sort();
const kiosk = (mode, access = {}) => ({ mode, profile: 'kiosk', access, demo: { pid: DEMO_PID } });
const desktop = (mode, access = {}) => ({ mode, profile: 'desktop', access, demo: { pid: DEMO_PID } });

test('constants agree with cdp/windows.mjs', () => {
  assert.deepEqual([...SLOT_WORKSPACE_IDS].sort(), Object.values(SLOT_WORKSPACES).sort());
  assert.deepEqual([KIOSK_APP_WORKSPACE, VOICE_WORKSPACE], [...REFUSED_WORKSPACES]);
  assert.equal(PAYLOAD_CLASS, WIN_PAYLOAD);
  assert.deepEqual(PROFILES, ['kiosk', 'desktop']);
  assert.deepEqual(ACCESS_MODES, ['browser', 'presenter', 'full_desktop']);
  assert.ok(Object.isFrozen(FLOOR_DENY_CLASSES));
});

test('windows.mjs read allowlist gains cursorpos and layers, still never dispatches', async () => {
  const fake = (reply) => () => {
    const handlers = {};
    const s = { on: (e, f) => { handlers[e] = f; if (e === 'end') queueMicrotask(() => { handlers.connect?.(); handlers.data?.(Buffer.from(reply)); handlers.end?.(); }); return s; }, write() {}, destroy() {} };
    return s;
  };
  assert.deepEqual(await hypr('cursorpos', { socketPath: '/x', connect: fake('{"x":1,"y":2}') }), { x: 1, y: 2 });
  assert.deepEqual(await hypr('layers', { socketPath: '/x', connect: fake('{}') }), {});
  await assert.rejects(hypr('dispatch movecursor 1 1', { socketPath: '/x', connect: fake('ok') }), /not allowed/);
  await assert.rejects(hypr('keyword input:sensitivity 1', { socketPath: '/x', connect: fake('ok') }), /not allowed/);
});

test('defaults and validation: kiosk always boots to browser (floor)', () => {
  assert.equal(defaultsAccess('kiosk').bootMode, 'browser');
  assert.equal(defaultsAccess('desktop').bootMode, 'full_desktop');
  assert.equal(defaultsAccess('kiosk').kioskAppAllowed, false);
  assert.deepEqual(validateAccess(defaultsAccess('kiosk'), { profile: 'kiosk' }), []);
  assert.deepEqual(validateAccess(defaultsAccess('desktop'), { profile: 'desktop' }), []);
  assert.deepEqual(validateAccess(undefined, { profile: 'kiosk' }), []);
  assert.ok(validateAccess({ bootMode: 'presenter' }, { profile: 'kiosk' }).some((s) => s.includes('always boots to browser')));
  assert.ok(validateAccess({ bootMode: 'full_desktop' }, { profile: 'kiosk' }).length > 0);
  assert.ok(validateAccess({ maxMode: 'presenter' }, { profile: 'desktop' }).some((s) => s.includes('not a desktop mode')));
  assert.ok(validateAccess({ bootMode: 'full_desktop', maxMode: 'browser' }, { profile: 'desktop' }).some((s) => s.includes('wider than maxMode')));
  assert.ok(validateAccess({ bootMode: 'everything' }, { profile: 'desktop' }).some((s) => s.includes('unknown mode')));
  assert.ok(validateAccess({ denyClasses: 'Alacritty' }).some((s) => s.includes('not a list')));
  assert.ok(validateAccess({ denyClasses: ['bad class!'] }).some((s) => s.includes('bad class pattern')));
  assert.deepEqual(validateAccess({ denyClasses: ['com.example.*', 'Foo Bar'] }), []);
  assert.ok(validateAccess({ denyTitles: ['a\u0007b'] }).some((s) => s.includes('control character')));
  assert.ok(validateAccess({ appGrant: 'forever' }).some((s) => s.includes('appGrant')));
  assert.ok(validateAccess({ kioskAppAllowed: 'yes' }).some((s) => s.includes('kioskAppAllowed')));
  assert.ok(validateAccess({ surprise: 1 }).some((s) => s.includes('unknown key')));
  assert.ok(validateAccess([], {}).includes('access: not an object'));
  assert.ok(validateAccess({}, { profile: 'tv' }).includes('profile: unknown'));
});

test('effectiveAccess: bad values fall back, lists only grow, kiosk boot forced', () => {
  const a = effectiveAccess({ bootMode: 'full_desktop', maxMode: 'nope', denyClasses: ['Foo', 7], erpTitles: [] }, 'kiosk');
  assert.equal(a.bootMode, 'browser');
  assert.equal(a.maxMode, 'full_desktop');
  assert.ok(a.denyClasses.includes('Foo') && a.denyClasses.includes('Bitwarden'));
  assert.ok(a.erpTitles.includes('Odoo'), 'ERP titles cannot be emptied');
  assert.equal(effectiveAccess({ bootMode: 'full_desktop', maxMode: 'browser' }, 'desktop').bootMode, 'browser');
});

test('allowedModes per profile and maxMode', () => {
  assert.deepEqual(allowedModes('kiosk', {}), ['browser', 'presenter', 'full_desktop']);
  assert.deepEqual(allowedModes('kiosk', { maxMode: 'presenter' }), ['browser', 'presenter']);
  assert.deepEqual(allowedModes('desktop', {}), ['browser', 'full_desktop']);
  assert.deepEqual(allowedModes('desktop', { maxMode: 'browser' }), ['browser']);
  assert.deepEqual(allowedModes('weird', { maxMode: 'browser' }), ['browser']);
});

test('mode table: kiosk browser = demo Chrome on a visible slot only', () => {
  assert.deepEqual(ids(listTargets(hy(4), kiosk('browser'))), ['0xdemo4']);
  assert.deepEqual(ids(listTargets(hy(5), kiosk('browser'))), ['0xapp5']);
  assert.deepEqual(ids(listTargets(hy(1), kiosk('browser'))), []);
  assert.deepEqual(ids(listTargets(hy(6), kiosk('browser'))), []);
  assert.deepEqual(ids(listTargets(hy(9), kiosk('browser'))), [], 'not a slot');
  const [t] = listTargets(hy(5), kiosk('browser'));
  assert.equal(t.route, 'cdp');
  assert.equal(t.appId, 'web:https://excalidraw.com');
  assert.equal(t.monitor, 'eDP-1');
  assert.equal(t.w, 1);
  assert.deepEqual(t.rect, { x: 0, y: 0, w: 540, h: 960 });
});

test('mode table: kiosk presenter = visible windows on slots, never 1/6/payload/terminals', () => {
  const five = listTargets(hy(5), kiosk('presenter'));
  assert.deepEqual(ids(five), ['0xapp5', '0xnative5']);
  assert.deepEqual(five.map((t) => t.w), [1, 2]);
  assert.equal(five.find((t) => t.address === '0xnative5').route, 'desktop');
  assert.equal(five.find((t) => t.address === '0xnative5').appId, 'cls:org.gnome.TextEditor');
  assert.deepEqual(ids(listTargets(hy(1), kiosk('presenter'))), []);
  assert.deepEqual(ids(listTargets(hy(6), kiosk('presenter'))), []);
  assert.deepEqual(ids(listTargets(hy(9), kiosk('presenter'))), []);
});

test('mode table: kiosk full_desktop = any visible workspace; 1 and payload only with kioskAppAllowed', () => {
  assert.deepEqual(ids(listTargets(hy(9), kiosk('full_desktop'))), ['0xcanva9'], 'deny classes and sign-in refused');
  assert.deepEqual(ids(listTargets(hy(6), kiosk('full_desktop'))), ['0xvoice6']);
  assert.deepEqual(ids(listTargets(hy(1), kiosk('full_desktop'))), []);
  const notOpen = (mode, access) => ({ ...kiosk(mode, access), open: false });
  assert.deepEqual(ids(listTargets(hy(1), notOpen('full_desktop', { kioskAppAllowed: true }))), ['0xpay', '0xws1']);
  assert.deepEqual(ids(listTargets(hy(1), notOpen('presenter', { kioskAppAllowed: true }))), [], 'only full_desktop');
  // O2 review #2: an Open run, or a caller that does not say, never reaches the kiosk app
  assert.deepEqual(ids(listTargets(hy(1), { ...kiosk('full_desktop', { kioskAppAllowed: true }), open: true })), [], 'Open run: kiosk app refused');
  assert.deepEqual(ids(listTargets(hy(1), kiosk('full_desktop', { kioskAppAllowed: true }))), [], 'open unknown: fails closed');
  assert.deepEqual(ids(listTargets(hy(9), kiosk('full_desktop', { maxMode: 'presenter' }))), [], 'above maxMode: nothing');
});

test('mode table: desktop profile', () => {
  // browser: only the Hands Chrome, on any workspace
  assert.deepEqual(ids(listTargets(hy(5), desktop('browser'))), ['0xapp5']);
  assert.deepEqual(ids(listTargets(hy(9), desktop('browser'))), [], 'the sign-in window of the Hands Chrome is still refused');
  // full desktop: workspace 1 is an ordinary workspace, deny list still applies
  assert.deepEqual(ids(listTargets(hy(1), desktop('full_desktop'))), ['0xpay', '0xws1']);
  assert.deepEqual(ids(listTargets(hy(9), desktop('full_desktop'))), ['0xcanva9']);
  assert.deepEqual(ids(listTargets(hy(5), desktop('presenter'))), [], 'presenter is kiosk only');
  assert.deepEqual(ids(listTargets(hy(9), desktop('full_desktop', { denyClasses: ['chrome-www.canva.com*'] }))), []);
  assert.deepEqual(ids(listTargets(hy(9), desktop('full_desktop', { denyTitles: ['CANVA'] }))), []);
});

test('fail closed on unknown mode, profile or junk input', () => {
  assert.deepEqual(listTargets(hy(5), { mode: 'all', profile: 'kiosk', access: {} }), []);
  assert.deepEqual(listTargets(hy(5), { mode: 'full_desktop', profile: 'tv', access: {} }), []);
  assert.deepEqual(listTargets({ clients: 'x', monitors: null }, kiosk('full_desktop')), []);
  assert.deepEqual(listTargets({ clients: [null, 1, {}], monitors: [monitor(0, 'eDP-1', 5)] }, kiosk('full_desktop')), []);
});

test('only visible windows: hidden, unmapped, other workspaces, special workspace', () => {
  const cs = [client('0xa', 'gedit', 5, { extra: { hidden: true } }), client('0xb', 'gedit', 5, { extra: { mapped: false } }),
    client('0xc', 'gedit', 7), client('0xd', 'gedit', -98)];
  const special = { id: -98, name: 'special:scratch' };
  const t = listTargets({ clients: cs, monitors: [monitor(0, 'eDP-1', 5, { special })] }, desktop('full_desktop'));
  assert.deepEqual(ids(t), ['0xd']);
  const two = listTargets({ clients: cs, monitors: [monitor(0, 'eDP-1', 5), monitor(1, 'HDMI-A-1', 7, { x: 540 })] }, desktop('full_desktop'));
  assert.deepEqual(ids(two), ['0xc']);
  assert.equal(two[0].monitor, 'eDP-1', 'client monitor id 0');
});

test('demo map gives the live origin of a CDP window', () => {
  const t = listTargets(hy(4), { ...kiosk('browser'), demo: { pid: DEMO_PID, windows: [{ address: '0xdemo4', url: 'https://tldraw.com/r/abc?x=1' }] } });
  assert.equal(t[0].appId, 'web:https://tldraw.com');
  assert.equal(t[0].label, 'tldraw.com');
});

test('checkTarget and refreshTarget re-check every act', () => {
  const ctx = kiosk('presenter');
  const [, native] = listTargets(hy(5), ctx);
  assert.deepEqual(checkTarget(native, ctx), { ok: true });
  assert.deepEqual(checkTarget(native, kiosk('browser')), { ok: false, code: 'NOT_IN_MODE', reason: 'not_demo_browser' });
  assert.equal(checkTarget({ ...native, workspace: 1 }, ctx).reason, 'workspace_1');
  assert.equal(checkTarget({ ...native, workspace: 6 }, ctx).reason, 'workspace_6');
  assert.equal(checkTarget({ ...native, cls: 'kitty' }, ctx).reason, 'deny_class');
  assert.equal(checkTarget({ ...native, cls: 'kiosk-payload', workspace: 4 }, ctx).reason, 'kiosk_app');
  assert.equal(checkTarget(native, { mode: 'presenter', profile: 'desktop', access: {} }).reason, 'mode');
  assert.equal(checkTarget(null, ctx).reason, 'no_target');

  assert.equal(refreshTarget(native, hy(5), ctx).ok, true);
  assert.equal(refreshTarget(native, hy(4), ctx).reason, 'not_visible');
  assert.equal(refreshTarget(native, { ...hy(5), clients: [] }, ctx).reason, 'gone');
  const moved = CLIENTS.map((c) => (c.address === '0xnative5' ? { ...c, workspace: { id: 6 } } : c));
  assert.equal(refreshTarget(native, { clients: moved, monitors: [monitor(0, 'eDP-1', 6)] }, ctx).reason, 'workspace_6');
  const renamed = CLIENTS.map((c) => (c.address === '0xnative5' ? { ...c, title: 'Odoo - secret' } : c));
  const r = refreshTarget(native, { clients: renamed, monitors: [monitor(0, 'eDP-1', 5)] }, kiosk('presenter', { denyTitles: ['secret'] }));
  assert.equal(r.reason, 'deny_title');
  const reused = CLIENTS.map((c) => (c.address === '0xnative5' ? { ...c, pid: 4242 } : c));
  assert.equal(refreshTarget(native, { clients: reused, monitors: [monitor(0, 'eDP-1', 5)] }, ctx).reason, 'changed');
});

test('deny classes: floor, prefixes, case, sign-in windows', () => {
  for (const c of ['Alacritty', 'alacritty', 'kitty', 'foot', 'com.mitchellh.ghostty', 'org.gnome.Console', 'xterm',
    'org.omarchy.terminal', 'org.omarchy.screensaver', 'pinentry-gnome3', 'org.keepassxc.KeePassXC', '1Password', 'Bitwarden',
    'hyprpolkitagent', 'maslow-hub']) {
    assert.ok(isDeniedClass(c, {}), c);
  }
  assert.ok(!isDeniedClass('org.gnome.TextEditor', {}));
  assert.ok(isDeniedClass('com.example.Secret', { denyClasses: ['com.example.*'] }));
  assert.ok(isSignInClass('chrome-accounts.google.com__-Default'));
  assert.ok(isSignInClass('chrome-claude.ai__login-Default'));
  assert.ok(isSignInClass('chrome-auth.openai.com__log-in-Default'));
  assert.ok(isSignInClass('chrome-checkout.stripe.com__c_pay-Profile 1'));
  assert.ok(!isSignInClass('chrome-claude.ai__artifact_WCySUQd7gAAg9jAA8iP6wE1-Default'), 'artifact demo pages are not sign-in');
  assert.ok(!isSignInClass('chrome-excalidraw.com__-Default'));
  assert.ok(!isSignInClass('org.gnome.TextEditor'));
});

test('isErpTarget: floor titles, settings titles, ERP hosts', () => {
  assert.ok(isErpTarget({ title: 'Quotations - Odoo', cls: 'firefox' }, {}));
  assert.ok(isErpTarget({ title: 'x', cls: 'y' }, { erpTitles: ['Acme ERP'] }) === false);
  assert.ok(isErpTarget({ title: 'Acme ERP — Sales', cls: 'y' }, { erpTitles: ['acme erp'] }));
  assert.ok(isErpTarget({ title: 'Login', cls: 'chrome-erp.example.com__web_login-Default' }, {}, { erpHosts: ['erp.example.com'] }));
  assert.ok(!isErpTarget({ title: 'Canva', cls: 'chrome-www.canva.com__-Default' }, {}, { erpHosts: ['erp.example.com'] }));
  assert.ok(!isErpTarget(null, {}));
});

test('checkPoint: outside, covered by floating/pinned/fullscreen, layers', () => {
  const target = { address: '0xt', rect: { x: 100, y: 100, w: 400, h: 300 }, workspace: 5 };
  const base = [client('0xt', 'gedit', 5, { at: [100, 100], size: [400, 300] })];
  const layers = {
    'eDP-1': { levels: {
      0: [{ namespace: 'omarchy-background', x: 0, y: 0, w: 2000, h: 2000 }],
      1: [{ namespace: 'bottom-thing', x: 0, y: 0, w: 2000, h: 2000 }],
      2: [{ namespace: 'omarchy-bar', x: 0, y: 100, w: 2000, h: 26 }],
      3: [{ namespace: 'maslow-hands', x: 0, y: 0, w: 2000, h: 2000 }, { namespace: 'kiosk-presenter-corner', x: 450, y: 350, w: 50, h: 50 }],
    } },
  };
  const ok = (pt, o = {}) => checkPoint(pt, { target, clients: base, layers: {}, ...o });
  assert.deepEqual(ok({ x: 200, y: 200 }), { ok: true });
  assert.deepEqual(ok({ x: 99, y: 200 }), { ok: false, reason: 'outside' });
  assert.deepEqual(ok({ x: 500, y: 200 }), { ok: false, reason: 'outside' }, 'right edge is outside');
  assert.deepEqual(ok({ x: NaN, y: 1 }), { ok: false, reason: 'outside' });
  assert.deepEqual(ok({ x: 200, y: 200 }, { clients: [] }), { ok: false, reason: 'outside' }, 'target gone');
  const movedAway = [client('0xt', 'gedit', 5, { at: [600, 100], size: [400, 300] })];
  assert.deepEqual(ok({ x: 200, y: 200 }, { clients: movedAway }), { ok: false, reason: 'outside' }, 'window moved');

  const floating = [...base, client('0xf', 'pavucontrol', 5, { floating: true, at: [150, 150], size: [100, 100] })];
  assert.deepEqual(ok({ x: 200, y: 200 }, { clients: floating }), { ok: false, reason: 'covered' });
  assert.deepEqual(ok({ x: 300, y: 300 }, { clients: floating }), { ok: true });
  const pinnedElsewhere = [...base, client('0xp', 'mpv', 9, { pinned: true, at: [150, 150], size: [100, 100] })];
  assert.deepEqual(ok({ x: 200, y: 200 }, { clients: pinnedElsewhere }), { ok: false, reason: 'covered' });
  const tiledElsewhere = [...base, client('0xo', 'gedit', 9, { at: [150, 150], size: [100, 100] })];
  assert.deepEqual(ok({ x: 200, y: 200 }, { clients: tiledElsewhere }), { ok: true }, 'hidden workspace does not cover');
  const full = [...base, client('0xfs', 'mpv', 5, { fullscreen: 2, at: [0, 0], size: [10, 10] })];
  assert.deepEqual(ok({ x: 300, y: 300 }, { clients: full }), { ok: false, reason: 'covered' }, 'a fullscreen window hides the target');

  assert.deepEqual(ok({ x: 200, y: 110 }, { layers }), { ok: false, reason: 'layer' }, 'bar');
  assert.deepEqual(ok({ x: 460, y: 360 }, { layers, overlayRects: [] }), { ok: false, reason: 'layer' }, 'corner');
  assert.deepEqual(ok({ x: 300, y: 300 }, { layers }), { ok: false, reason: 'layer' }, 'overlay without rects: fail closed');
  assert.deepEqual(ok({ x: 300, y: 300 }, { layers, overlayRects: [{ x: 0, y: 900, w: 540, h: 60 }] }), { ok: true }, 'background/bottom ignored, overlay masked');
  assert.deepEqual(ok({ x: 300, y: 300 }, { layers, overlayRects: [{ x: 250, y: 250, w: 100, h: 100 }] }), { ok: false, reason: 'layer' }, 'Allow card');
  assert.equal(flattenLayers(layers).length, 5);
  assert.deepEqual(flattenLayers(null), []);
});

test('budgets: kiosk DOM keeps protocol limits; desktop and pixels get 80/400k/1200 capped by the floor', () => {
  assert.deepEqual(budgetsFor({ profile: 'kiosk', route: 'cdp' }), { maxSteps: MAX_STEPS, maxTokens: MAX_TOKENS_PER_RUN, hardCapS: RUN_HARD_CAP_S });
  assert.deepEqual(budgetsFor({ profile: 'kiosk', route: 'desktop' }), { maxSteps: 80, maxTokens: 400000, hardCapS: 1200 });
  assert.deepEqual(budgetsFor({ profile: 'kiosk', route: 'pixels' }), { maxSteps: 80, maxTokens: 400000, hardCapS: 1200 });
  assert.deepEqual(budgetsFor({ profile: 'desktop', route: 'cdp' }), { maxSteps: 80, maxTokens: 400000, hardCapS: 1200 });
  const settings = { budgets: { desktop: { maxSteps: 500, maxTokens: 1000, hardCapS: -1 } } };
  assert.deepEqual(budgetsFor({ profile: 'desktop', route: 'desktop', settings }), { maxSteps: 200, maxTokens: 1000, hardCapS: 1200 });
  assert.deepEqual(validateBudgets(undefined), []);
  assert.deepEqual(validateBudgets({ desktop: { maxSteps: 100 } }), []);
  assert.ok(validateBudgets({ desktop: { maxSteps: 500 } })[0].includes('floor cap'));
  assert.ok(validateBudgets({ desktop: { maxTokens: 0 } })[0].includes('positive'));
  assert.ok(validateBudgets({ kiosk: {} })[0].includes('unknown key'));
});

test('O2 review #2: outsideReason refuses workspace 1 and kiosk-payload to an Open run even with kioskAppAllowed', () => {
  const ctx = { mode: 'full_desktop', profile: 'kiosk', access: { maxMode: 'full_desktop', kioskAppAllowed: true } };
  const ws1 = { cls: 'org.gnome.TextEditor', title: 'x', workspace: 1, route: 'desktop' };
  const pay = { cls: 'kiosk-payload', title: 'x', workspace: 3, route: 'desktop' };
  assert.equal(outsideReason(ws1, { ...ctx, open: true }), 'workspace_1');
  assert.equal(outsideReason(pay, { ...ctx, open: true }), 'kiosk_app');
  assert.equal(outsideReason(ws1, ctx), 'workspace_1');
  assert.equal(outsideReason(ws1, { ...ctx, open: false }), null);
});

test('profileOf: the Omarchy kiosk toggle flag beats profile "desktop" in settings (HUB-PLAN §2)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hands-kflag-'));
  const toggles = join(dir, 'omarchy', 'toggles');
  t.after(() => { try { chmodSync(toggles, 0o755); } catch { /* never made */ } rmSync(dir, { recursive: true, force: true }); });
  const env = { XDG_STATE_HOME: dir, HOME: join(dir, 'home') };
  assert.equal(kioskToggleOn(env), false, 'no flag, not even the directory');
  assert.equal(profileOf({ profile: 'desktop' }, env), 'desktop');
  assert.equal(profileOf({ profile: 'tv' }, env), 'kiosk');
  assert.equal(profileOf(undefined, env), 'kiosk');
  mkdirSync(toggles, { recursive: true });
  writeFileSync(join(toggles, 'kiosk'), '');
  assert.equal(kioskToggleOn(env), true);
  assert.equal(profileOf({ profile: 'desktop' }, env), 'kiosk');
  assert.equal(profileOf({ profile: 'kiosk' }, env), 'kiosk');
  rmSync(join(toggles, 'kiosk'));
  assert.equal(profileOf({ profile: 'desktop' }, env), 'desktop');
  // A flag that cannot be checked counts as on (fails closed).
  chmodSync(toggles, 0);
  assert.equal(kioskToggleOn(env), true);
  assert.equal(profileOf({ profile: 'desktop' }, env), 'kiosk');
  chmodSync(toggles, 0o755);
  // Without XDG_STATE_HOME the flag is under $HOME/.local/state, where omarchy-toggle writes it.
  const home = { HOME: join(dir, 'home') };
  const homeToggles = join(dir, 'home', '.local', 'state', 'omarchy', 'toggles');
  mkdirSync(homeToggles, { recursive: true });
  assert.equal(profileOf({ profile: 'desktop' }, home), 'desktop');
  writeFileSync(join(homeToggles, 'kiosk'), '');
  assert.equal(profileOf({ profile: 'desktop' }, home), 'kiosk');
});
