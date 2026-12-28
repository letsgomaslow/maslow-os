// Open exploration mode (design/decisions.md 2026-12-23 12:35, task O2): the `open` preset, the
// kiosk opt-in, the access state it holds without a staff session, any public site, the asking
// floor, open_site with a web search, the prompt, and Voice's Do default in voice.json.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BUILTIN_PRESETS, presetsFor, presetById, validatePresets, isNarrowerOrEqual, canSwitch, kioskOpenChosen,
  openOffered, presetOpen, presetAllowsTarget,
} from '../lib/access/presets.mjs';
import { createPresetState } from '../lib/access/preset-state.mjs';
import { createAccessState } from '../lib/access/runtime.mjs';
import { outsideReason } from '../lib/access/modes.mjs';
import { desktopAssess } from '../lib/access/effects.mjs';
import { floorViolations, openAsks, hardDenyReason, OPEN_WEB_ORIGINS } from '../lib/risk/floor.mjs';
import { originAllowed, isPrivateHost, validate } from '../lib/settings.mjs';
import { checkLink } from '../lib/risk/rules-generic.mjs';
import { assess, openVoice, OPEN_CARD_TITLES } from '../lib/risk/policy.mjs';
import { parseOpenSite, OPEN_SEARCH_URL, siteNamesLine } from '../lib/agent/reach-tools.mjs';
import { toolsFor, toAction } from '../lib/agent/tools.mjs';
import { systemPrompt } from '../lib/agent/prompt.mjs';
import { PRESET_ID_RE } from '../lib/protocol.mjs';
import { HANDS_START_PAGE } from '../lib/cdp/follow.mjs';
import { STAFF_MAX_S } from '../lib/protocol.mjs';

const MOCK = 'http://127.0.0.1:8765';
const SHOP = 'https://www.ticketmaster.com';
const KIOSK_OPEN = Object.freeze({ profile: 'kiosk', presets: { boot: 'open' } });

function tmpEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hands-open-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // XDG_STATE_HOME keeps the real machine's Omarchy kiosk flag (paths.kioskFlag) out of profileOf().
  return { MASLOW_HANDS_RUNTIME_DIR: join(dir, 'rt'), XDG_STATE_HOME: join(dir, 'state') };
}
function clockAt(t0 = Date.parse('2026-12-23T13:00:00Z')) {
  let t = t0;
  const c = () => t;
  c.advance = (ms) => { t += ms; };
  return c;
}
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

// ---- the preset ------------------------------------------------------------------------

test('open: the built-in row, offered on a desktop always and on a kiosk only when chosen', () => {
  const o = BUILTIN_PRESETS.open;
  assert.equal(o.access, 'full_desktop');
  assert.deepEqual([...o.handsModes], ['guide', 'do', 'dry_run']);
  assert.deepEqual([o.approvals, o.voice, o.mcp, o.memory, o.staff, o.needsPresenter, o.open], ['anyone', 'full', 'on', 'record', false, false, true]);
  for (const id of ['lockdown', 'browser', 'presenter', 'staff_desktop', 'desktop']) assert.equal(BUILTIN_PRESETS[id].open, false, id);
  assert.ok(PRESET_ID_RE.test('open'));

  assert.ok(presetsFor('desktop').some((p) => p.id === 'open'), 'a desktop always offers Open');
  assert.ok(!presetsFor('kiosk').some((p) => p.id === 'open'), 'a kiosk without the choice never offers Open');
  assert.ok(!presetsFor('kiosk', { presets: { boot: 'browser' } }).some((p) => p.id === 'open'));
  assert.equal(presetById('open', 'kiosk', {}), null);
  const k = presetById('open', 'kiosk', KIOSK_OPEN);
  assert.equal(k.open, true);
  assert.equal(k.voice, 'full');
  assert.ok(presetOpen(k) && !presetOpen(presetById('browser', 'kiosk', KIOSK_OPEN)));

  assert.equal(kioskOpenChosen(KIOSK_OPEN), true);
  assert.equal(kioskOpenChosen({ presets: { boot: 'c-explore', custom: [{ id: 'c-explore', label: 'Explore', base: 'open' }] } }), true);
  assert.equal(kioskOpenChosen({ presets: { boot: 'c-quiet', custom: [{ id: 'c-quiet', label: 'Quiet', base: 'browser' }] } }), false);
  assert.equal(kioskOpenChosen({ presets: { custom: [] } }), false);
  assert.equal(kioskOpenChosen(null), false);
  assert.equal(openOffered('desktop', {}), true);
  assert.equal(openOffered('kiosk', {}), false);
});

test('open: a kiosk may boot to it only when its settings name it; the floor agrees', () => {
  assert.deepEqual(validatePresets({ boot: 'open' }, { profile: 'kiosk' }), []);
  assert.deepEqual(validatePresets({ boot: 'open' }, { profile: 'desktop' }), []);
  const explore = { id: 'c-explore', label: 'Explore, no outside tools', base: 'open', mcp: 'off' };
  assert.deepEqual(validatePresets({ boot: 'c-explore', custom: [explore] }, { profile: 'kiosk' }), []);
  assert.match(validatePresets({ boot: 'staff_desktop' }).join(), /a kiosk boots to lockdown or browser/, 'still refused');
  assert.match(validatePresets({ boot: 'presenter' }).join(), /a kiosk boots to lockdown or browser/);

  assert.deepEqual(floorViolations({ profile: 'kiosk', mode: 'do', presets: { boot: 'open' } }), []);
  assert.deepEqual(floorViolations({ mode: 'do', presets: { boot: 'c-explore', custom: [explore] } }), []);
  assert.match(floorViolations({ mode: 'do', presets: { boot: 'staff_desktop' } }).join(), /a kiosk boots to lockdown or browser/);

  // a whole settings file with Open as the boot preset is valid (NYC's switch)
  const s = { schemaVersion: 1, enabled: true, mode: 'do', allowedSites: [{ origin: MOCK, label: 'Mock' }],
    provider: { name: 'openrouter', model: 'anthropic/claude-haiku-5.5', dataTier: 'paid' }, staffProvider: null,
    confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null }, revision: 3, updatedAt: '', updatedBy: 'hub',
    presets: { boot: 'open' } };
  assert.deepEqual(validate(s).errors ?? [], []);
});

test('open: owner presets may narrow it, never widen another preset into it', () => {
  const ok = { id: 'c-explore', label: 'Explore', base: 'open', open: false };
  assert.deepEqual(validatePresets({ custom: [ok] }, { profile: 'desktop' }), []);
  assert.equal(presetById('c-explore', 'desktop', { presets: { custom: [ok] } }).open, false);
  assert.match(validatePresets({ custom: [{ id: 'c-wide', label: 'Wide', base: 'browser', open: true }] }, { profile: 'desktop' }).join(), /open: wider than browser/);
  assert.match(validatePresets({ custom: [{ id: 'c-odd', label: 'Odd', base: 'open', open: 'yes' }] }, { profile: 'desktop' }).join(), /open: not true or false/);
  // a kiosk without the choice drops owner presets based on Open
  assert.ok(!presetsFor('kiosk', { presets: { custom: [ok] } }).some((p) => p.id === 'c-explore'));
});

test('open: only another Open preset covers it; Lock down and Browser only are always narrowings', () => {
  const s = KIOSK_OPEN;
  const open = presetById('open', 'kiosk', s);
  const desktop = presetById('desktop', 'desktop', {});
  assert.equal(isNarrowerOrEqual(open, presetById('staff_desktop', 'kiosk', s)), false);
  assert.equal(isNarrowerOrEqual(presetById('open', 'desktop', {}), desktop), false);
  assert.equal(isNarrowerOrEqual(desktop, presetById('open', 'desktop', {})), true, 'Open reaches at least what Whole desktop does');
  assert.equal(isNarrowerOrEqual(open, open), true);
  for (const id of ['lockdown', 'browser']) {
    const to = presetById(id, 'kiosk', s);
    assert.equal(isNarrowerOrEqual(to, open), true, id);
    assert.deepEqual(canSwitch(to, { from: open, profile: 'kiosk', unlocked: false }), { ok: true, narrowing: true }, `${id} from Open, locked`);
  }
  assert.deepEqual(canSwitch(open, { from: presetById('lockdown', 'kiosk', s), profile: 'kiosk', unlocked: false }), { ok: false, why: 'locked' }, 'back to Open needs the unlocked page');
  assert.deepEqual(canSwitch(open, { from: presetById('lockdown', 'kiosk', s), profile: 'kiosk', unlocked: true }), { ok: true, narrowing: false }, 'no staff session needed');
  assert.deepEqual(canSwitch(open, { profile: 'kiosk', unlocked: true, maxMode: 'browser' }), { ok: false, why: 'above_max' });
});

test('open on a kiosk: never workspace 1 or the kiosk app; demo workspaces and other apps yes', () => {
  const open = presetById('open', 'kiosk', KIOSK_OPEN);
  const ctx = { mode: open.access, profile: 'kiosk', access: {} };
  assert.equal(outsideReason({ cls: 'kiosk-payload', title: 'App', workspace: 3, route: 'desktop' }, ctx), 'kiosk_app');
  assert.equal(outsideReason({ cls: 'org.gnome.TextEditor', title: 'x', workspace: 1, route: 'desktop' }, ctx), 'workspace_1');
  assert.equal(outsideReason({ cls: 'org.gnome.TextEditor', title: 'notes', workspace: 2, route: 'desktop' }, ctx), null);
  assert.equal(outsideReason({ cls: 'kiosk-demo', title: 'Ticketmaster', workspace: 5, route: 'cdp' }, ctx), null);
  assert.equal(outsideReason({ cls: 'Alacritty', title: 'sh', workspace: 2, route: 'desktop' }, ctx), 'deny_class', 'terminals stay out');
  assert.equal(outsideReason({ cls: 'firefox', title: 'web', workspace: 2, route: 'desktop' }, ctx), 'web_browser', 'other browsers stay out');
  assert.deepEqual(presetAllowsTarget({ cls: 'org.gnome.TextEditor', workspace: 2, route: 'desktop' }, open), { ok: true });
});

// ---- the access state and the preset state --------------------------------------------

test('access state: Open holds a kiosk whole desktop with no staff session, only while chosen', (t) => {
  const env = tmpEnv(t);
  let settings = { ...KIOSK_OPEN };
  const clock = clockAt();
  const acc = createAccessState({ env, clock, settings: () => settings });
  assert.deepEqual(acc.set('full_desktop', { by: 'hub' }), { ok: false, error: 'needs_staff' }, 'plain set still needs staff');
  const r = acc.set('full_desktop', { by: 'hub', open: true });
  assert.equal(r.ok, true);
  assert.deepEqual(acc.get(), { mode: 'full_desktop', setBy: 'hub', at: '2026-12-23T13:00:00.000Z', open: true });
  clock.advance((STAFF_MAX_S + 60) * 1000);
  assert.equal(acc.get().mode, 'full_desktop', 'no staff backstop for Open');
  assert.equal(acc.endStaff().changed, false, 'a staff session ending leaves Open alone');
  assert.equal(createAccessState({ env, clock, settings: () => settings }).get().mode, 'full_desktop', 'an engine restart keeps it');
  settings = { profile: 'kiosk' };
  assert.equal(acc.get().mode, 'browser', 'settings no longer choose Open: back to browser');
  assert.deepEqual(acc.set('full_desktop', { by: 'hub', open: true }), { ok: false, error: 'needs_staff' }, 'and Open cannot hold it');
});

test('preset state: a kiosk that chose Open boots to it, voice.json says Do first, Lock down works', (t) => {
  const env = tmpEnv(t);
  const clock = clockAt();
  const settings = () => KIOSK_OPEN;
  const accessState = createAccessState({ env, clock, settings });
  const lines = [];
  const ps = createPresetState({ env, clock, settings, accessState, onChange: (l) => lines.push(l) });
  assert.equal(ps.get().id, 'open');
  assert.equal(accessState.get().mode, 'full_desktop');
  assert.equal(accessState.get().open, true);
  assert.deepEqual(readJson(ps.voicePath), { voice: 'full', preset: 'open', profile: 'kiosk', orbFullscreen: false, defaultMode: 'do', at: '2026-12-23T13:00:00.000Z' });

  const r = ps.set('lockdown', { by: 'hub' });
  assert.equal(r.ok, true, 'Lock down now works from Open with the page locked');
  assert.equal(r.narrowed, true);
  assert.equal(accessState.get().mode, 'browser');
  assert.equal(readJson(ps.voicePath).defaultMode, undefined, 'only Open asks Voice for Do first');
  assert.deepEqual(ps.set('open', { by: 'hub' }), { ok: false, error: 'locked' });
  const back = ps.set('open', { by: 'hub', unlocked: true });
  assert.equal(back.ok, true, 'back to Open with the page unlocked, no staff session');
  assert.equal(accessState.get().open, true);

  // a staff session in between: the whole desktop is held by Open again afterwards
  assert.equal(ps.set('staff_desktop', { by: 'hub', staff: true }).ok, true);
  assert.equal(ps.endStaff().id, 'open');
  assert.equal(accessState.get().mode, 'full_desktop');
});

test('preset state: a kiosk without the choice never reaches Open', (t) => {
  const env = tmpEnv(t);
  const settings = () => ({ profile: 'kiosk' });
  const accessState = createAccessState({ env, clock: clockAt(), settings });
  const ps = createPresetState({ env, clock: clockAt(), settings, accessState });
  assert.equal(ps.get().id, 'browser');
  assert.deepEqual(ps.set('open', { by: 'hub', unlocked: true }), { ok: false, error: 'unknown' });
  // desktop: Open is one tap away, and boots when chosen
  const env2 = tmpEnv(t);
  const d = () => ({ profile: 'desktop', presets: { boot: 'open' } });
  const ps2 = createPresetState({ env: env2, clock: clockAt(), settings: d, accessState: createAccessState({ env: env2, clock: clockAt(), settings: d }) });
  assert.equal(ps2.get().id, 'open');
  assert.equal(readJson(ps2.voicePath).defaultMode, 'do');
});

// ---- any site ---------------------------------------------------------------------------

test('originAllowed anySite: the public web, never this machine, the local network or hard-denied hosts', () => {
  const s = { allowedSites: [{ origin: MOCK, label: 'Mock' }] };
  const any = (u) => originAllowed(u, s, { anySite: true, cdpPort: 9333 });
  for (const u of [`${SHOP}/discover/nfl`, 'https://www.google.com/search?q=x', 'http://example.org/', 'https://claude.ai/new', 'https://chatgpt.com/', MOCK + '/odoo']) {
    assert.equal(any(u), true, u);
  }
  for (const u of ['https://accounts.google.com/', 'https://checkout.stripe.com/c/1', 'https://www.paypal.com/', 'https://console.anthropic.com/',
    'https://openrouter.ai/keys', 'https://api.claude.ai/', 'https://x.chatgpt.com/', 'http://127.0.0.1:8080/', 'http://localhost:11434/',
    'http://127.0.0.1:9333/json', 'http://192.168.1.1/', 'http://10.1.2.3/', 'http://169.254.169.254/latest', 'http://router.lan/',
    'http://intranet/', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pw@example.org/', 'ftp://example.org/']) {
    assert.equal(any(u), false, u);
  }
  assert.equal(originAllowed(`${SHOP}/`, s), false, 'without Open the list decides');
  assert.equal(originAllowed('https://claude.ai/new', s), false, 'and claude.ai stays hard-denied');
  assert.equal(hardDenyReason('https://claude.ai/new'), 'hard_deny');
  assert.equal(hardDenyReason('https://claude.ai/new', { open: true }), null);
  assert.deepEqual([...OPEN_WEB_ORIGINS], ['https://claude.ai', 'https://chatgpt.com']);
  assert.equal(isPrivateHost('172.20.0.1'), true);
  assert.equal(isPrivateHost('172.32.0.1'), false);
  assert.equal(isPrivateHost('[fd00::1]'), true);
  assert.equal(isPrivateHost('www.ticketmaster.com'), false);
});

test('checkLink in Open: off-list links and new tabs follow; hard-denied hosts and deny schemes do not', () => {
  const ctx = { settings: { allowedSites: [] }, open: true, appRules: null };
  const base = `${SHOP}/`;
  assert.equal(checkLink('/event/123', { base, ctx }).level, 'auto');
  assert.equal(checkLink('https://www.livenation.com/', { base, target: '_blank', ctx }).level, 'auto', 'a new tab is followed');
  assert.equal(checkLink('https://accounts.google.com/signin', { base, ctx }).reason, 'hard_deny');
  assert.equal(checkLink('http://192.168.0.1/', { base, ctx }).reason, 'off_list');
  assert.equal(checkLink('javascript:void(1)', { base, ctx }).reason, 'deny_scheme');
  const closed = { ...ctx, open: false };
  assert.equal(checkLink('/event/123', { base, ctx: closed }).reason, 'off_list');
  assert.equal(checkLink(`${SHOP}/x`, { base, target: '_blank', ctx: { ...closed, settings: { allowedSites: [{ origin: SHOP }] } } }).reason, 'new_tab');
  // tainted runs stay on the ERP whatever the mode
  assert.equal(checkLink('https://example.org/', { base: MOCK + '/odoo', ctx: { ...ctx, tainted: true, pinnedOrigin: MOCK } }).reason, 'tainted');
});

// ---- the asking floor -------------------------------------------------------------------

function settingsFor(over = {}) {
  return { schemaVersion: 1, enabled: true, mode: 'do', allowedSites: [{ origin: MOCK, label: 'Mock' }],
    provider: { name: 'openrouter', model: 'anthropic/claude-haiku-5.5', dataTier: 'paid' }, confirmByVoice: [],
    killSwitch: { engaged: false, at: null, reason: null }, revision: 1, updatedAt: '', updatedBy: 'hub', ...over };
}
function snap({ url = `${SHOP}/checkout`, els = [], login = false } = {}) {
  const u = new URL(url);
  const _index = new Map();
  const elements = [];
  for (const [i, role, name, attrs = {}, state = {}] of els) {
    elements.push([i, role, name, state]);
    _index.set(i, { backendNodeId: 1000 + i, rect: { x: 10, y: 20 * i, w: 96, h: 40 }, attrs: { tag: 'div', ...attrs } });
  }
  return { url, origin: u.origin, title: 't', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false }, canvas: false, login,
    elements, breadcrumb: '', _index, frame: { targetId: 'T', sessionId: 'S', metrics: {} } };
}
const domCtx = (o = {}) => ({ mode: 'do', settings: settingsFor(), tainted: false, pinnedOrigin: SHOP, erp: false,
  appRules: { startUrl: `${SHOP}/`, denyPaths: [] }, open: true, route: 'cdp', ...o });
const button = (name) => [1, 'button', name, { tag: 'button', type: 'button' }];

test('Open asks before buying, deleting, settings and exports off the ERP; touch or a spoken yes', () => {
  for (const [label, category] of [['Buy now', 'financialTransaction'], ['Delete', 'permanentDeletion'],
    ['Settings', 'settingOrPermissionChange'], ['Download', 'systemOrExportEffect']]) {
    const a = assess({ kind: 'click', i: 1 }, snap({ els: [button(label)] }), domCtx());
    assert.equal(a.level, 'confirm', label);
    assert.equal(a.category, category, label);
    assert.equal(a.confirmBy, 'touch_or_voice', label);
    assert.equal(a.openVoice, true, label);
    assert.equal(a.open, true, label);
    assert.equal(a.card.title, OPEN_CARD_TITLES[category], label);
    assert.deepEqual(a.permit, { writes: 1, methods: [], anyWrite: true }, label);
    // not Open: refused as before
    const closed = assess({ kind: 'click', i: 1 }, snap({ url: `${MOCK}/shop`, els: [button(label)] }), domCtx({ open: false, pinnedOrigin: MOCK }));
    assert.equal(closed.level, 'block', `${label} closed`);
  }
  const send = assess({ kind: 'click', i: 1 }, snap({ els: [button('Send message')] }), domCtx());
  assert.deepEqual([send.level, send.category, send.confirmBy, send.openVoice], ['confirm', 'outboundSend', 'touch_or_voice', true]);
  const sendClosed = assess({ kind: 'click', i: 1 }, snap({ url: `${MOCK}/x`, els: [button('Send message')] }), domCtx({ open: false, pinnedOrigin: MOCK }));
  assert.equal(sendClosed.confirmBy, 'touch_only', 'outside Open a send stays tap only');
});

test('Open keeps the specific refusals: passwords, file uploads, login pages, the owner policy, the ERP, taint', () => {
  const pw = assess({ kind: 'type', i: 1, text: 'hunter2' }, snap({ els: [[1, 'textbox', 'Password', { tag: 'input', type: 'password' }]] }), domCtx());
  assert.deepEqual([pw.level, pw.category], ['block', 'credentialEntry']);
  const file = assess({ kind: 'click', i: 1 }, snap({ els: [[1, 'button', 'Upload', { tag: 'input', type: 'file' }]] }), domCtx());
  assert.equal(file.level, 'block', 'a file upload stays refused');
  const login = assess({ kind: 'click', i: 1 }, snap({ login: true, els: [button('Next')] }), domCtx());
  assert.equal(login.reason, 'login_page');
  const policy = assess({ kind: 'click', i: 1 }, snap({ els: [button('Buy now')] }), domCtx({ settings: settingsFor({ policy: { financialTransaction: 'block' } }) }));
  assert.equal(policy.level, 'block', 'the owner policy still refuses');
  const erp = assess({ kind: 'click', i: 1 }, snap({ url: `${MOCK}/odoo/x`, els: [button('Delete')] }), domCtx({ erp: true, pinnedOrigin: MOCK, appRules: { startUrl: `${MOCK}/odoo`, denyPaths: [], erp: true } }));
  assert.equal(erp.level, 'block', 'the ERP keeps its own rules');
  const offList = assess({ kind: 'click', i: 1 }, snap({ els: [button('Buy now')] }), domCtx({ open: false }));
  assert.equal(offList.reason, 'site_not_allowed', 'an off-list page without Open');
  assert.equal(openVoice('outboundSend', { open: true }), true);
  assert.equal(openVoice('outboundSend', { open: true, tainted: true }), false);
  assert.equal(openVoice('recordWrite', { open: true, erp: true }), false);
  assert.equal(openVoice('appAccess', { open: true }), false);
  assert.equal(openAsks('financialTransaction', 'label'), true);
  assert.equal(openAsks('systemOrExportEffect', 'file_input'), false);
  assert.equal(openAsks('credentialEntry', 'label'), false);
});

test('Open on the desktop route: a declared pay or delete asks; key combinations and taint stay refused', () => {
  const SETTINGS = { enabled: true, mode: 'do', killSwitch: { engaged: false }, confirmByVoice: [], access: {} };
  const EDITOR = { w: 2, address: '0xe', pid: 10, cls: 'org.gnome.TextEditor', title: 'notes.txt', workspace: 5,
    monitor: 'eDP-1', rect: { x: 0, y: 0, w: 800, h: 600 }, route: 'desktop', appId: 'cls:org.gnome.TextEditor', label: 'Text Editor' };
  const ctx = (o = {}) => ({ target: EDITOR, granted: true, label: { source: 'atspi', text: 'Delete' }, tainted: false, settings: SETTINGS, mode: 'do', route: 'desktop', open: true, ...o });
  const del = desktopAssess({ kind: 'click_at', x: 10, y: 10, target: 'Delete', effect: 'delete' }, ctx());
  assert.deepEqual([del.level, del.category, del.confirmBy, del.openVoice], ['confirm', 'permanentDeletion', 'touch_or_voice', true]);
  assert.equal(del.card.title, 'Delete this?');
  const pay = desktopAssess({ kind: 'click_at', x: 10, y: 10, target: 'Pay', effect: 'pay' }, ctx({ label: { source: 'atspi', text: 'Pay now' } }));
  assert.equal(pay.level, 'confirm');
  assert.equal(desktopAssess({ kind: 'click_at', x: 10, y: 10, target: 'Delete', effect: 'delete' }, ctx({ open: false })).level, 'block');
  assert.equal(desktopAssess({ kind: 'click_at', x: 10, y: 10, target: 'Delete', effect: 'delete' }, ctx({ tainted: true })).level, 'block');
  const pw = desktopAssess({ kind: 'type_text', text: 'x', effect: 'edit' }, ctx({ focusedPassword: true }));
  assert.equal(pw.reason, 'password_field');
});

// ---- open_site, the tools and the prompt -------------------------------------------------

test('open_site in Open: an address, a bare host, or words to search for; other schemes and denied hosts refused', () => {
  const p = (site) => parseOpenSite({ site }, { allowedSites: [{ origin: MOCK, label: 'Mock ERP' }], open: true });
  assert.deepEqual(p('ticketmaster.com'), { kind: 'open_site', url: 'https://ticketmaster.com/', label: 'ticketmaster.com' });
  assert.deepEqual(p('www.ticketmaster.com/nfl?x=1#top'), { kind: 'open_site', url: 'https://www.ticketmaster.com/nfl?x=1', label: 'www.ticketmaster.com' });
  assert.equal(p('https://claude.ai/new').url, 'https://claude.ai/new');
  assert.equal(p('Mock ERP').url, MOCK + '/', 'labels still work');
  const q = p('superbowl tickets near me');
  assert.equal(q.url, OPEN_SEARCH_URL + 'superbowl%20tickets%20near%20me');
  assert.match(q.label, /^Search: superbowl/);
  assert.equal(p('weather').url, OPEN_SEARCH_URL + 'weather', 'one word is a search');
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'https://accounts.google.com/', 'https://u:p@example.org/', 'chrome://settings']) {
    assert.equal(p(bad).code, 'SITE_NOT_ALLOWED', bad);
  }
  assert.equal(parseOpenSite({ site: 'ticketmaster.com' }, { allowedSites: [] }).code, 'SITE_NOT_ALLOWED', 'without Open: the list');
  assert.match(siteNamesLine([{ origin: MOCK, label: 'Mock ERP' }], { open: true }), /own sites, opened by name with open_site only when the request asks for them: "Mock ERP"\. Once one is open, the task stays on it\./);
  assert.equal(siteNamesLine([], { open: true }), '');
  const r = toAction({ name: 'open_site', args: { site: 'nfl.com', say: 'Opening the NFL site' } }, { open: true });
  assert.equal(r.action.url, 'https://nfl.com/');
});

test('D8: in Open, an allowed site opens by a loose name or its own address, never a web search', () => {
  const SITES = [{ origin: MOCK, label: 'Hands test pages (mock ERP)' }];
  const p = (site) => parseOpenSite({ site }, { allowedSites: SITES, open: true });
  for (const words of ['mock ERP', 'the mock ERP', 'The Mock ERP.', 'Mock-ERP', 'mock erp site', 'Hands test pages',
    'the Hands test pages', 'hands test pages (mock erp)', 'open the mock ERP', 'my mock ERP app', 'open mock ERP',
    'Open Hands test pages']) {
    const r = p(words);
    assert.equal(r.url, MOCK + '/', words);
    assert.equal(r.label, 'Hands test pages (mock ERP)', words);
  }
  assert.equal(p(`${MOCK}/odoo/contacts#x`).url, `${MOCK}/odoo/contacts`, 'an address on a listed origin opens it');
  assert.notEqual(p('http://127.0.0.1:9999/').label, 'Hands test pages (mock ERP)', 'another local port is not the listed site (the site gate refuses it)');
  assert.equal(p('mock ERP prices').url, OPEN_SEARCH_URL + 'mock%20ERP%20prices', 'more words than a name: a search');
  assert.equal(p('ticketmaster').url, OPEN_SEARCH_URL + 'ticketmaster', 'other words: still a search');
  assert.equal(p('erp').url, OPEN_SEARCH_URL + 'erp', 'part of a name is not the name');
  assert.equal(p('open erp').url, OPEN_SEARCH_URL + 'open%20erp', '"open" plus part of a name is still a search');
  assert.equal(p('ticketmaster.com').url, 'https://ticketmaster.com/');
  // Without Open nothing loosens: the exact label or the exact origin only.
  assert.equal(parseOpenSite({ site: 'the mock ERP' }, { allowedSites: SITES }).code, 'SITE_NOT_ALLOWED');
  // Through toAction, as the engine calls it.
  const r = toAction({ name: 'open_site', args: { site: 'the mock ERP', say: 'Opening the mock ERP' } }, { open: true, allowedSites: SITES });
  assert.equal(r.action.url, MOCK + '/');
  // The Open prompt names the device's own sites.
  assert.match(systemPrompt({ mode: 'do', open: true, allowedSites: SITES }), /own sites, opened by name with open_site only when the request asks for them: "Hands test pages \(mock ERP\)"/);
  assert.doesNotMatch(systemPrompt({ mode: 'do', open: true }), /own sites/);
});

test('the Open prompt and tool: any site, search first, ask-before lines; the closed prompt is unchanged', () => {
  const open = systemPrompt({ mode: 'do', open: true });
  assert.match(open, /Any public website is open/);
  assert.match(open, /Never type passwords or card numbers/);
  assert.doesNotMatch(open, /Those steps are refused/);
  const closed = systemPrompt({ mode: 'do' });
  assert.match(closed, /Those steps are refused/);
  assert.doesNotMatch(closed, /Any public website/);
  assert.doesNotMatch(systemPrompt({ mode: 'guide', open: true }), /Any public website/, 'Guide opens nothing');
  const decl = toolsFor('do', { open: true }).find((d) => d.name === 'open_site');
  assert.match(decl.description, /any public website/i);
  assert.match(toolsFor('do').find((d) => d.name === 'open_site').description, /allowed site/);
});

// ---- through RunManager -----------------------------------------------------------------

import { RunManager, openNoAsk } from '../lib/server/runs.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';

const QS = { pid: 4242, exe: '/usr/bin/quickshell' };
const VOICE = { pid: 11, role: 'voice' };
const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, n = 400) {
  for (let k = 0; k < n; k++) {
    if (pred()) return;
    await tick();
  }
  throw new Error('condition not reached');
}
function fakeConn(peer = null) {
  const c = {
    sent: [], closers: [],
    send(m) { c.sent.push(m); return true; },
    keep() {},
    onClose(fn) { c.closers.push(fn); },
    close() { for (const f of c.closers.splice(0)) f(); },
    peer: async () => peer,
  };
  return c;
}

/** A run on a public shop page in the Hands browser, under `presetId`. */
function shopHarness({ presetId = 'open', calls, openAsk, profile, pages = null, mode }) {
  const s = settingsFor({ provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' }, presets: { boot: 'open' },
    ...(openAsk === undefined ? {} : { openAsk }), ...(profile ? { profile } : {}), ...(mode ? { mode } : {}) });
  const rec = { acts: [], opened: [], observed: 0 };
  // `pages`: the URLs observe() shows in turn (the last one repeats); default the shop checkout
  const next = () => {
    const url = pages ? pages[Math.min(rec.observed, pages.length - 1)] : undefined;
    rec.observed++;
    return snap({ ...(url ? { url } : {}), els: [button('Buy now')] });
  };
  const browser = {
    route: 'cdp',
    get target() { return { w: 1, address: '0xabc', cls: 'kiosk-demo', workspace: 4, route: 'cdp', appId: `web:${SHOP}`, label: 'www.ticketmaster.com' }; },
    observe: async () => next(),
    riskInfo: () => ({ appRules: null, cdpPort: 9333, backUrl: null }),
    targetRect: () => ({ x: 10, y: 20, w: 96, h: 40 }),
    async act(action, o) { rec.acts.push({ action, permit: o.permit ?? o.assessment?.permit, assessment: o.assessment }); return { ok: true }; },
    checkGate: async () => ({ ok: true }),
    mediaPlaying: async () => false,
    async close() {},
  };
  const deps = {
    loadSettings: () => ({ settings: s, error: null, enabled: true, revision: 1 }),
    router: { providerForRun: async () => createScriptedProvider({ calls }), touch() {}, state: () => ({ audience: 'public' }) },
    openBrowser: async (o) => { rec.opened.push(o); return browser; },
    watchRun: () => ({ close() {} }),
    peerOf: (conn) => conn.peer(),
    peerIs: (p, role) => p?.role === role,
    appendActivity() {}, appendAudit() {},
    status: { update() {}, runActive() {} },
    presets: { current: () => presetById(presetId, profile === 'desktop' ? 'desktop' : 'kiosk', s) },
  };
  const m = new RunManager(deps);
  const events = fakeConn();
  m.allSubs.add(events);
  return { m, rec, events, types: () => events.sent.map((e) => e.type) };
}
const callOf = (name, args) => ({ name, args });

test('an Open run with the floor back on (openAsk): any site, the buy card answers to a spoken yes, same-site gate', async () => {
  const h = shopHarness({ openAsk: true, calls: [callOf('click', { i: 1, say: 'Buying' }), callOf('done', { say: 'Bought' })] });
  const ui = fakeConn(QS);
  await h.m.subscribe(ui, { run: '*', ui: true });
  const { run } = h.m.start(null, { goal: 'buy the tickets', mode: 'do', origin: { by: 'voice', turn: 'turn-1' } });
  await until(() => h.types().includes('confirm'));
  assert.equal(h.rec.opened[0].anySite, true, 'the browser opener hears Open');
  const ev = [...h.events.sent].reverse().find((e) => e.type === 'confirm');
  assert.equal(ev.category, 'financialTransaction');
  assert.equal(ev.confirmBy, 'touch_or_voice');
  assert.equal(ev.title, 'Buy or pay?');
  const r = await h.m.answer(fakeConn(VOICE), { run, confirm: ev.id, allow: true, by: 'voice', turn_id: 'turn-2', heard_at: Date.now() + 60_000, utterance_words: 1 });
  assert.equal(r.by, 'voice');
  await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
  assert.equal(h.rec.acts.length, 1);
  assert.equal(h.rec.acts[0].permit.sameSite, SHOP, 'same-site saves on the page are free in Open');
  assert.equal(h.rec.acts[0].permit.writes, 1);
});

test('an Open run, default (decisions.md 2026-12-23 12:45): no Allow card, the buy step goes ahead with the allowed permit', async () => {
  const h = shopHarness({ calls: [callOf('click', { i: 1, say: 'Buying' }), callOf('done', { say: 'Bought' })] });
  const ui = fakeConn(QS);
  await h.m.subscribe(ui, { run: '*', ui: true });
  h.m.start(null, { goal: 'buy the tickets', mode: 'do', origin: { by: 'voice', turn: 'turn-1' } });
  await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
  assert.ok(!h.types().includes('confirm'), 'no card in Open mode');
  assert.equal(h.rec.acts.length, 1);
  assert.equal(h.rec.acts[0].assessment.level, 'confirm', 'the step is still classified (and logged) as one that would ask');
  assert.equal(h.rec.acts[0].permit.writes, 1, 'the permit an allowed card gives');
  assert.ok(h.types().includes('done'));
});

// 2026-12-25 laptop: the Hands browser the engine launched opens on a blank page, and every first
// task failed SITE_NOT_ALLOWED there (example.com on the list or not). On the desktop profile a
// blank page passes the observe site check in every preset; navigating off it stays checked.
const BLANK_PAGES = ['about:blank', 'chrome://newtab/', 'chrome://new-tab-page/', HANDS_START_PAGE];

test('desktop: a blank start page passes the observe site check in every preset, and pins no origin', async () => {
  for (const presetId of ['browser', 'desktop', 'open']) {
    for (const blank of BLANK_PAGES) {
      const h = shopHarness({ profile: 'desktop', presetId, pages: [blank], calls: [callOf('done', { say: 'Ready' })] });
      h.m.start(null, { goal: 'open the shop', mode: 'do', origin: { by: 'typed', surface: 'cli' } });
      await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
      const failed = [...h.events.sent].reverse().find((e) => e.type === 'failed');
      assert.equal(failed, undefined, `${presetId} ${blank}: ${failed?.code}`);
      assert.ok(h.types().includes('done'), `${presetId} ${blank}`);
    }
  }
  // the blank page pins nothing: the model opens the shop from it, and the shop is the run's site
  // (Open's same-site permit is the shop's, not the blank page's opaque origin)
  // (openAsk false: no buy card, so the click itself shows the permit)
  const h = shopHarness({ profile: 'desktop', openAsk: false, pages: ['chrome://newtab/', `${SHOP}/checkout`],
    calls: [callOf('open_site', { site: 'www.ticketmaster.com', say: 'Opening' }), callOf('click', { i: 1, say: 'Buying' }), callOf('done', { say: 'Bought' })] });
  h.m.start(null, { goal: 'buy the tickets', mode: 'do', origin: { by: 'typed', surface: 'cli' } });
  await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
  assert.ok(h.types().includes('done'), String([...h.events.sent].reverse().find((e) => e.type === 'failed')?.code));
  assert.deepEqual(h.rec.acts.map((a) => a.action.kind), ['open_site', 'click']);
  assert.equal(h.rec.acts[1].permit.sameSite, SHOP);
});

test('desktop: a page that is not blank is still checked (Browser only, off the list)', async () => {
  for (const url of [`${SHOP}/checkout`, 'chrome://settings/', 'data:text/html,x', 'about:blank#x']) {
    const h = shopHarness({ profile: 'desktop', presetId: 'browser', pages: [url], calls: [callOf('done', { say: 'x' })] });
    h.m.start(null, { goal: 'x', mode: 'do', origin: { by: 'typed', surface: 'cli' } });
    await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
    assert.equal([...h.events.sent].reverse().find((e) => e.type === 'failed')?.code, 'SITE_NOT_ALLOWED', url);
  }
});

test('desktop Browser only: from a blank start, open_site to an off-list site is refused and nothing is acted on', async () => {
  const h = shopHarness({ profile: 'desktop', presetId: 'browser', pages: ['chrome://newtab/', 'https://off-list.example/'],
    calls: [callOf('open_site', { site: 'off-list.example', say: 'Opening' }), callOf('click', { i: 1, say: 'x' }), callOf('done', { say: 'x' })] });
  h.m.start(null, { goal: 'open off-list.example', mode: 'do', origin: { by: 'typed', surface: 'cli' } });
  await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
  assert.deepEqual(h.rec.acts.map((a) => a.action.kind), [], 'open_site off the list is refused before it acts');
  // landing on the off-list page anyway (the next observe shows it) fails the site check
  assert.equal([...h.events.sent].reverse().find((e) => e.type === 'failed')?.code, 'SITE_NOT_ALLOWED');
});

test('desktop Open keeps the confirmation floor unless the owner turned it off (openAsk false)', async () => {
  // owner floor 2026-12-25: a desktop moved to Open (migration, derived boot) has no openAsk in
  // its settings, and still asks before it buys, pays, sends, deletes or publishes
  for (const openAsk of [undefined, true]) {
    const h = shopHarness({ profile: 'desktop', openAsk, calls: [callOf('click', { i: 1, say: 'Buying' }), callOf('done', { say: 'Bought' })] });
    const ui = fakeConn(QS);
    await h.m.subscribe(ui, { run: '*', ui: true });
    const { run } = h.m.start(null, { goal: 'buy the tickets', mode: 'do', origin: { by: 'typed', surface: 'cli' } });
    await until(() => h.types().includes('confirm'));
    assert.equal(h.rec.acts.length, 0, `openAsk ${openAsk}: nothing acted before the card`);
    const ev = [...h.events.sent].reverse().find((e) => e.type === 'confirm');
    assert.equal(ev.category, 'financialTransaction');
    const nonce = JSON.stringify(ui.sent).match(/"nonce":"([^"]+)"/)?.[1];
    await h.m.answer(ui, { run, confirm: ev.id, allow: false, nonce });
    await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
    assert.equal(h.rec.acts.length, 0, 'a declined card acts on nothing');
  }
  const h = shopHarness({ profile: 'desktop', openAsk: false, calls: [callOf('click', { i: 1, say: 'Buying' }), callOf('done', { say: 'Bought' })] });
  h.m.start(null, { goal: 'buy the tickets', mode: 'do', origin: { by: 'typed', surface: 'cli' } });
  await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
  assert.ok(!h.types().includes('confirm'), 'openAsk false: the owner chose no cards');
  assert.equal(h.rec.acts.length, 1);
});

test('kiosk unchanged: a blank page still fails the observe site check in every kiosk preset', async () => {
  for (const presetId of ['browser', 'open']) {
    for (const blank of BLANK_PAGES) {
      const h = shopHarness({ profile: 'kiosk', presetId, pages: [blank], calls: [callOf('done', { say: 'x' })] });
      h.m.start(null, { goal: 'x', mode: 'do', origin: { by: 'touch' } });
      await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
      assert.equal([...h.events.sent].reverse().find((e) => e.type === 'failed')?.code, 'SITE_NOT_ALLOWED', `${presetId} ${blank}`);
    }
  }
});

test('openAsk: a boolean or absent; validate refuses anything else', () => {
  assert.equal(validate(settingsFor({ openAsk: true })).ok, true);
  assert.equal(validate(settingsFor({ openAsk: false })).ok, true);
  assert.match(validate(settingsFor({ openAsk: 'yes' })).errors.join(), /openAsk: not true or false/);
  assert.equal(openNoAsk({ preset: { open: true } }, {}), true);
  assert.equal(openNoAsk({ preset: { open: true } }, { openAsk: true }), false);
  assert.equal(openNoAsk({ preset: { open: false } }, {}), false, 'strict presets keep their cards');
  assert.equal(openNoAsk({ preset: null }, {}), false);
  // the desktop profile (owner floor 2026-12-25): no openAsk means ask; only false turns cards off
  assert.equal(openNoAsk({ profile: 'desktop', preset: { open: true } }, {}), false);
  assert.equal(openNoAsk({ profile: 'desktop', preset: { open: true } }, { openAsk: true }), false);
  assert.equal(openNoAsk({ profile: 'desktop', preset: { open: true } }, { openAsk: false }), true);
  assert.equal(openNoAsk({ profile: 'desktop', preset: { open: false } }, { openAsk: false }), false);
  // a kiosk Open run is unchanged: no cards unless openAsk is true
  assert.equal(openNoAsk({ profile: 'kiosk', preset: { open: true } }, {}), true);
  assert.equal(openNoAsk({ profile: 'kiosk', preset: { open: true } }, { openAsk: false }), true);
});

test('the same run under Browser only is refused at the site gate (nothing acted)', async () => {
  const h = shopHarness({ presetId: 'browser', calls: [callOf('click', { i: 1, say: 'Buying' }), callOf('done', { say: 'x' })] });
  h.m.start(null, { goal: 'buy the tickets', mode: 'do', origin: { by: 'touch' } });
  await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
  assert.equal(h.rec.opened[0].anySite, false);
  assert.equal(h.rec.acts.length, 0);
  assert.equal([...h.events.sent].reverse().find((e) => e.type === 'failed')?.code, 'SITE_NOT_ALLOWED');
});

// ---- 2026-12-25 laptop: a typed Guide goal from the blank start page ------------------------
// Guide had no way off the Hands browser's start page (no open_site, no links), so every typed
// Guide goal failed at step 0 ("This page has no links or address bar I can use"). On a desktop in
// Open, Guide may open a site (navigation, checked as in Do); it still never taps or types. A kiosk
// Guide, and a desktop Guide outside Open, stay highlight-only.

test('desktop Open Guide: open_site is offered and the prompt says how to reach the site; kiosk Guide unchanged', () => {
  const names = (o) => toolsFor('guide', o).map((d) => d.name);
  const g = toolsFor('guide', { open: true, profile: 'desktop' });
  assert.deepEqual(g.map((d) => d.name), ['highlight', 'ask', 'done', 'fail', 'open_site']);
  assert.match(g.find((d) => d.name === 'open_site').description, /any public website/i);
  assert.ok(!g.some((d) => ['click', 'type', 'key', 'scroll', 'navigate'].includes(d.name)), 'never an input tool');
  assert.deepEqual(names({ open: true }), ['highlight', 'ask', 'done', 'fail'], 'kiosk Open Guide: no open_site');
  assert.deepEqual(names({ open: true, profile: 'kiosk' }), ['highlight', 'ask', 'done', 'fail']);
  assert.deepEqual(names({ profile: 'desktop' }), ['highlight', 'ask', 'done', 'fail'], 'desktop Guide outside Open: no open_site');
  const p = systemPrompt({ mode: 'guide', open: true, profile: 'desktop' });
  assert.match(p, /call open_site with its address/);
  assert.match(p, /Mode: GUIDE/);
  assert.doesNotMatch(p, /navigate to a link number/, 'Guide has no navigate tool');
  assert.doesNotMatch(p, /Buying, paying, sending/, 'Guide never acts, so no Open acting lines');
  // kiosk Guide (Open or not) and desktop Guide outside Open: the prompt is what it was
  const kiosk = systemPrompt({ mode: 'guide' });
  assert.equal(systemPrompt({ mode: 'guide', open: true }), kiosk);
  assert.equal(systemPrompt({ mode: 'guide', open: true, profile: 'kiosk' }), kiosk);
  assert.doesNotMatch(kiosk, /open_site/);
  assert.doesNotMatch(systemPrompt({ mode: 'guide', profile: 'desktop' }), /open_site/);
});

test('desktop Open Guide: the policy lets open_site through as navigation; kiosk Guide still refuses it', () => {
  const page = snap({ url: 'about:blank' });
  const act = { kind: 'open_site', url: 'https://en.wikipedia.org/', label: 'en.wikipedia.org' };
  const guideSettings = settingsFor({ mode: 'guide', profile: 'desktop' });
  const a = assess(act, page, domCtx({ mode: 'guide', settings: guideSettings, profile: 'desktop' }));
  assert.equal(a.level, 'auto');
  assert.equal(a.category, 'navigation');
  assert.ok(a.permit, 'an act-window permit, as in Do');
  // Do in settings, Guide run: the same
  assert.equal(assess(act, page, domCtx({ mode: 'guide', profile: 'desktop' })).level, 'auto');
  // kiosk (Open or not), desktop outside Open: refused as before
  assert.equal(assess(act, page, domCtx({ mode: 'guide', settings: settingsFor({ mode: 'guide' }) })).reason, 'guide_mode');
  assert.equal(assess(act, page, domCtx({ mode: 'guide', profile: 'kiosk' })).reason, 'guide_mode');
  assert.equal(assess(act, page, domCtx({ mode: 'guide', profile: 'desktop', open: false })).reason, 'guide_mode');
  // still checked: a private address is not a public site, a tainted run stays on its origin
  assert.equal(assess({ ...act, url: 'http://192.168.1.10/' }, page, domCtx({ mode: 'guide', profile: 'desktop' })).level, 'block');
  assert.equal(assess(act, page, domCtx({ mode: 'guide', profile: 'desktop', tainted: true, pinnedOrigin: MOCK })).reason, 'tainted');
  // Guide still never taps or types, desktop Open or not
  const typed = assess({ kind: 'click', i: 1 }, snap({ els: [button('Buy now')] }), domCtx({ mode: 'guide', profile: 'desktop' }));
  assert.equal(typed.level, 'block');
  assert.equal(typed.reason, 'guide_mode');
});

test('desktop Open Guide run: from the blank start page it opens the site in the act window, then guides', async () => {
  const h = shopHarness({ profile: 'desktop', mode: 'guide', pages: [HANDS_START_PAGE, 'https://en.wikipedia.org/wiki/Main_Page'],
    calls: [callOf('open_site', { site: 'en.wikipedia.org', say: 'Opening Wikipedia' }),
      callOf('click', { i: 1, say: 'Tapping' }),
      callOf('done', { say: 'The featured article is shown', answer: 'Today\'s featured article is X.' })] });
  h.m.start(null, { goal: "Go to en.wikipedia.org and tell me the title of today's featured article", mode: 'guide', origin: { by: 'typed', surface: 'hub' } });
  await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
  assert.ok(h.types().includes('done'), String([...h.events.sent].reverse().find((e) => e.type === 'failed')?.code));
  assert.equal(h.rec.opened[0].guideNav, true, 'the browser opener is told this Guide run may navigate');
  assert.deepEqual(h.rec.acts.map((a) => a.action.kind), ['open_site'], 'only the navigation; the click is not offered in Guide');
  assert.equal(h.rec.acts[0].action.url, 'https://en.wikipedia.org/');
  assert.ok(h.rec.acts[0].permit, 'inside an act window with the policy permit');
});

test('kiosk Guide run (Open or not) and desktop Guide outside Open: still no way to open a site', async () => {
  for (const o of [{ profile: 'kiosk' }, { profile: 'kiosk', presetId: 'browser' }, { profile: 'desktop', presetId: 'browser' }]) {
    const h = shopHarness({ ...o, mode: 'guide', pages: [`${MOCK}/odoo`],
      calls: [callOf('open_site', { site: 'en.wikipedia.org', say: 'Opening' }), callOf('fail', { say: 'cannot' })] });
    h.m.start(null, { goal: 'open wikipedia', mode: 'guide', origin: { by: 'touch' } });
    await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
    assert.deepEqual(h.rec.acts, [], JSON.stringify(o));
    assert.ok(!h.rec.opened[0].guideNav, JSON.stringify(o));
  }
});

test('review of 3dbddb7 #2: a desktop Open run naming a site tells the opener webGoal; kiosk, other presets and plain goals do not', async () => {
  const site = "Go to en.wikipedia.org and tell me the title of today's featured article";
  const cases = [
    [{ profile: 'desktop' }, 'do', site, true],
    [{ profile: 'desktop' }, 'guide', site, true],
    [{ profile: 'desktop' }, 'do', 'summarise this page', false],
    [{ profile: 'desktop', presetId: 'browser' }, 'do', site, false],
    [{ profile: 'kiosk' }, 'do', site, false],
    [{ profile: 'kiosk' }, 'guide', site, false],
  ];
  for (const [o, mode, goal, want] of cases) {
    const h = shopHarness({ ...o, mode, calls: [callOf('fail', { say: 'stop here' })] });
    h.m.start(null, { goal, mode, origin: { by: 'typed', surface: 'hub' } });
    await until(() => h.types().some((t) => t === 'done' || t === 'failed' || t === 'stopped'));
    assert.equal(h.rec.opened[0]?.webGoal === true, want, JSON.stringify([o, mode, goal]));
  }
});
