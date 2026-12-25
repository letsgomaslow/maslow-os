// Wave 1 lane A: declared effects, key combos, the label check, ERP taint and the audit line
// (design/WAVE1-FULL-PRODUCT.md §4, §7.1 A). Pure functions; nothing live.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { EFFECTS, effectCategory, comboRisk, normalizeCombo, desktopAssess, desktopCard, INPUT_KINDS } from '../lib/access/effects.mjs';
import { desktopStepLine } from '../lib/access/audit.mjs';
import { FLOOR_LEVEL, BLOCK_ALWAYS } from '../lib/risk/floor.mjs';
import { LEVEL_RANK } from '../lib/risk/categories.mjs';

const SETTINGS = Object.freeze({ enabled: true, mode: 'do', killSwitch: { engaged: false }, confirmByVoice: [], access: {} });
const CANVA = Object.freeze({ w: 1, address: '0xc', pid: 9, cls: 'kiosk-demo', title: 'Untitled design - Canva', workspace: 5,
  monitor: 'eDP-1', rect: { x: 0, y: 0, w: 540, h: 960 }, route: 'cdp', appId: 'web:https://www.canva.com', label: 'www.canva.com' });
const EDITOR = Object.freeze({ w: 2, address: '0xe', pid: 10, cls: 'org.gnome.TextEditor', title: 'notes.txt', workspace: 5,
  monitor: 'eDP-1', rect: { x: 0, y: 0, w: 540, h: 960 }, route: 'desktop', appId: 'cls:org.gnome.TextEditor', label: 'org.gnome.TextEditor' });

const ctx = (o = {}) => ({ target: CANVA, granted: true, label: null, focusedLabel: null, tainted: false, settings: SETTINGS, ...o });
const click = (o = {}) => ({ kind: 'click_at', x: 100, y: 200, target: 'canvas', effect: 'edit', ...o });

test('effects map to categories', () => {
  assert.deepEqual(EFFECTS, ['none', 'edit', 'send', 'delete', 'pay', 'publish', 'settings']);
  assert.equal(effectCategory('none'), 'standardInput');
  assert.equal(effectCategory('edit'), 'standardInput');
  assert.equal(effectCategory('send'), 'outboundSend');
  assert.equal(effectCategory('publish'), 'outboundSend');
  assert.equal(effectCategory('delete'), 'permanentDeletion');
  assert.equal(effectCategory('pay'), 'financialTransaction');
  assert.equal(effectCategory('settings'), 'settingOrPermissionChange');
  assert.equal(effectCategory('nothing'), null);
});

test('normalizeCombo', () => {
  assert.deepEqual(normalizeCombo('ctrl+z'), { mods: ['ctrl'], key: 'z' });
  assert.deepEqual(normalizeCombo('Shift+Tab'), { mods: ['shift'], key: 'tab' });
  assert.deepEqual(normalizeCombo('Control + Shift + Return'), { mods: ['ctrl', 'shift'], key: 'enter' });
  assert.deepEqual(normalizeCombo('F2'), { mods: [], key: 'f2' });
  assert.deepEqual(normalizeCombo('ctrl++'), { mods: ['ctrl'], key: 'plus' });
  assert.deepEqual(normalizeCombo('Super'), { mods: [], key: 'super' });
  assert.deepEqual(normalizeCombo({ mods: ['alt'], key: 'F4' }), { mods: ['alt'], key: 'f4' });
  assert.equal(normalizeCombo('hyperspace+x'), null);
  assert.equal(normalizeCombo('ctrl+F13'), null);
  assert.equal(normalizeCombo('ctrl+'), null);
  assert.equal(normalizeCombo(''), null);
  assert.equal(normalizeCombo('x'.repeat(41)), null);
  assert.equal(normalizeCombo(7), null);
});

test('comboRisk table (§4.4), floor applied', () => {
  const rows = [
    ['super', 'block'], ['super+l', 'block'], ['Meta+d', 'block'], ['ctrl+alt+Delete', 'block'], ['ctrl+alt+t', 'block'],
    ['alt+Tab', 'block'], ['ctrl+shift+Delete', 'block'],
    ['ctrl+Enter', 'confirm', 'outboundSend'], ['ctrl+shift+Enter', 'confirm', 'outboundSend'],
    ['ctrl+p', 'block', 'systemOrExportEffect'], // confirm in the spec, the floor blocks export today
    ['ctrl+shift+s', 'block', 'systemOrExportEffect'],
    ['ctrl+h', 'confirm', 'historyDisclosure'],
    ['alt+F4', 'confirm', 'recordWrite'], ['ctrl+q', 'confirm', 'recordWrite'], ['ctrl+w', 'confirm', 'recordWrite'], ['ctrl+shift+w', 'confirm', 'recordWrite'],
    ['Enter', 'auto'], ['ctrl+s', 'auto'], ['ctrl+z', 'auto'], ['ctrl+shift+z', 'auto'], ['ctrl+a', 'auto'],
    // review 2026-12-21 #3: Delete asks, shift+Delete (no trash) is blocked, alt+s / alt+Enter send
    ['Delete', 'confirm', 'recordWrite'], ['shift+Delete', 'block', 'permanentDeletion'],
    ['alt+s', 'confirm', 'outboundSend'], ['alt+Enter', 'confirm', 'outboundSend'],
    ['Backspace', 'auto'], ['shift+Tab', 'auto'], ['F2', 'auto'], ['ctrl+c', 'auto'], ['ctrl+v', 'auto'],
    ['nonsense+q', 'block', 'standardInput'],
  ];
  for (const [combo, level, category] of rows) {
    const r = comboRisk(combo);
    assert.equal(r.level, level, combo);
    if (category) assert.equal(r.category, category, combo);
  }
  assert.equal(comboRisk('alt+F4').verb, 'Close');
});

test('every input kind needs a valid effect and a target', () => {
  for (const kind of ['click_at', 'drag', 'press', 'type_text', 'scroll_at']) {
    const a = { kind, x: 1, y: 1, from: [1, 1], to: [2, 2], combo: 'a', text: 'hi', dir: 'down', amount: 1 };
    assert.equal(desktopAssess(a, ctx()).reason, 'bad_effect', kind);
    assert.equal(desktopAssess({ ...a, effect: 'whatever' }, ctx()).reason, 'bad_effect', kind);
    assert.equal(desktopAssess({ ...a, effect: 'edit' }, ctx({ target: null })).reason, 'no_target', kind);
    assert.equal(desktopAssess({ ...a, effect: 'edit' }, ctx()).level, 'auto', kind);
  }
  assert.equal(desktopAssess({ kind: 'rm' }, ctx()).reason, 'bad_action');
  assert.equal(desktopAssess(click(), ctx({ settings: { ...SETTINGS, killSwitch: { engaged: true } } })).reason, 'kill_switch');
  assert.equal(desktopAssess(click(), ctx({ settings: { ...SETTINGS, enabled: false } })).reason, 'disabled');
  assert.equal(desktopAssess(click(), ctx({ mode: 'guide' })).reason, 'guide_mode');
  assert.equal(desktopAssess(click(), ctx({ settings: undefined })).level, 'block');
});

test('action shapes', () => {
  assert.equal(desktopAssess(click({ x: 'a' }), ctx()).reason, 'bad_point');
  assert.equal(desktopAssess(click({ button: 'middle' }), ctx()).reason, 'bad_button');
  assert.equal(desktopAssess({ kind: 'drag', from: [0, 0], to: [1], effect: 'edit' }, ctx()).reason, 'bad_point');
  const via = Array.from({ length: 49 }, (_, i) => [i, i]);
  assert.equal(desktopAssess({ kind: 'drag', from: [0, 0], to: [1, 1], via, effect: 'edit' }, ctx()).reason, 'bad_path');
  assert.equal(desktopAssess({ kind: 'drag', from: [0, 0], to: [1, 1], via: via.slice(0, 48), effect: 'edit' }, ctx()).level, 'auto');
  assert.equal(desktopAssess({ kind: 'type_text', text: 'a\nb', effect: 'edit' }, ctx()).reason, 'bad_text');
  assert.equal(desktopAssess({ kind: 'type_text', text: 'a b', effect: 'edit' }, ctx()).reason, 'bad_text');
  assert.equal(desktopAssess({ kind: 'type_text', text: 'x'.repeat(501), effect: 'edit' }, ctx()).reason, 'bad_text');
  assert.equal(desktopAssess({ kind: 'type_text', text: 'x'.repeat(500), effect: 'edit' }, ctx()).level, 'auto');
  assert.equal(desktopAssess({ kind: 'scroll_at', x: 1, y: 1, dir: 'sideways', effect: 'none' }, ctx()).reason, 'bad_dir');
  assert.equal(desktopAssess({ kind: 'scroll_at', x: 1, y: 1, dir: 'up', amount: 11, effect: 'none' }, ctx()).reason, 'bad_amount');
});

test('app grant: first use asks (touch only), look never does, block beats the grant card', () => {
  const a = desktopAssess(click(), ctx({ target: EDITOR, granted: false, appLabel: 'Text Editor' }));
  assert.equal(a.level, 'confirm');
  assert.equal(a.category, 'appAccess');
  assert.equal(a.needsGrant, true);
  assert.equal(a.confirmBy, 'touch_only');
  assert.equal(a.card.title, 'Let Hands use Text Editor?');
  assert.equal(desktopAssess({ kind: 'focus_window' }, ctx({ target: EDITOR, granted: false })).needsGrant, true);
  assert.equal(desktopAssess({ kind: 'focus_window' }, ctx({ target: EDITOR, granted: true })).level, 'auto');
  assert.equal(desktopAssess({ kind: 'look' }, ctx({ granted: false })).level, 'auto');
  assert.equal(desktopAssess(click({ effect: 'pay' }), ctx({ granted: false })).level, 'block');
  // settings cannot lower appAccess; they can raise it
  assert.equal(desktopAssess(click(), ctx({ granted: false, settings: { ...SETTINGS, policy: { appAccess: 'auto' } } })).level, 'confirm');
  assert.equal(desktopAssess(click(), ctx({ granted: false, settings: { ...SETTINGS, policy: { appAccess: 'block' } } })).level, 'block');
});

test('declared effect matrix under a grant, never below the floor', () => {
  const want = { none: 'auto', edit: 'auto', send: 'confirm', publish: 'confirm', delete: 'block', pay: 'block', settings: 'block' };
  for (const kind of ['click_at', 'drag', 'press', 'type_text', 'scroll_at']) {
    for (const effect of EFFECTS) {
      const a = desktopAssess({ kind, x: 5, y: 5, from: [1, 1], to: [3, 3], combo: 'a', text: 'hello', dir: 'down', effect }, ctx());
      assert.equal(a.level, want[effect], `${kind} ${effect}`);
      const floor = FLOOR_LEVEL[a.category] ?? 'confirm';
      assert.ok(LEVEL_RANK[a.level] >= LEVEL_RANK[floor], `${kind} ${effect} at or above the floor`);
      if (BLOCK_ALWAYS.includes(a.category)) assert.equal(a.level, 'block');
      if (a.level === 'confirm') assert.ok(a.card?.title && a.permit?.writes === 1);
      if (a.level === 'auto') assert.deepEqual(a.permit, { writes: 0, methods: [], anyWrite: false });
      if (a.level === 'block') assert.equal(a.permit, null);
    }
  }
});

test('the label check only raises (§4.3)', () => {
  const pub = desktopAssess(click(), ctx({ label: { source: 'crop', text: 'Publish' } }));
  assert.equal(pub.level, 'confirm');
  assert.equal(pub.category, 'outboundSend');
  assert.equal(pub.labelSource, 'crop');
  assert.equal(pub.labelCategory, 'outboundSend');
  assert.equal(pub.card.detail, 'Button “Publish” · www.canva.com', 'no configured app name passed: the host');
  const del = desktopAssess(click(), ctx({ label: { source: 'atspi', text: 'Delete permanently' } }));
  assert.equal(del.level, 'block');
  const buy = desktopAssess(click(), ctx({ label: { source: 'dom', text: 'Buy now' } }));
  assert.equal(buy.level, 'block');
  assert.equal(buy.category, 'financialTransaction');
  // a harmless label never lowers a declared send
  const send = desktopAssess(click({ effect: 'send' }), ctx({ label: { source: 'dom', text: 'Rectangle' } }));
  assert.equal(send.level, 'confirm');
  assert.equal(send.category, 'outboundSend');
  // the brain's own target text is classified too
  // review #3: share, invite, upload … count on the pixel and desktop routes
  assert.equal(desktopAssess(click({ target: 'the Share button' }), ctx()).level, 'confirm', '"share" is outbound here');
  assert.equal(desktopAssess(click({ target: 'Send now button' }), ctx()).level, 'confirm');
  // no label: the declared effect stands, marked unverified
  const un = desktopAssess(click(), ctx());
  assert.equal(un.level, 'auto');
  assert.equal(un.verified, false);
  assert.equal(un.labelSource, 'none');
  // review #3: a drag's drop point label counts when one was read; a drag is never "unverified"
  const drag = desktopAssess({ kind: 'drag', from: [0, 0], to: [9, 9], effect: 'edit', target: 'arrow' }, ctx({ label: { source: 'dom', text: 'Publish' } }));
  assert.equal(drag.level, 'confirm');
  assert.equal(drag.verified, true);
  const draw = desktopAssess({ kind: 'drag', from: [0, 0], to: [9, 9], effect: 'edit', target: 'arrow' }, ctx());
  assert.equal(draw.level, 'auto');
  assert.equal(draw.verified, true);
  assert.equal(desktopAssess({ kind: 'drag', from: [0, 0], to: [9, 9], effect: 'edit', target: 'into Trash' }, ctx()).level, 'block');
  // a label from an unknown source is ignored, not trusted
  assert.equal(desktopAssess(click(), ctx({ label: { source: 'model', text: 'Publish' } })).labelSource, 'none');
});

test('keys: Enter raised by the focused label, closing asks, super blocked', () => {
  const press = (combo, o = {}) => desktopAssess({ kind: 'press', combo, effect: 'edit' }, ctx(o));
  assert.equal(press('Enter').level, 'auto');
  assert.equal(press('Enter', { focusedLabel: 'Send' }).level, 'confirm');
  assert.equal(press('Enter', { focusedLabel: 'Send' }).card.detail, 'Key enter · www.canva.com');
  assert.equal(press('Enter', { focusedLabel: 'Delete account' }).level, 'block');
  assert.equal(press('ctrl+s', { focusedLabel: 'Send' }).level, 'auto', 'only Enter takes the focused label');
  const close = press('alt+F4', { target: EDITOR });
  assert.equal(close.level, 'confirm');
  assert.equal(close.card.title, 'Close this window?');
  assert.equal(press('ctrl+Enter').category, 'outboundSend');
  assert.equal(press('super+Return').level, 'block');
  assert.equal(press('ctrl+alt+F2').level, 'block');
  assert.equal(press('bogus+1').reason, 'bad_combo');
  // the index-route `key` kind uses the same table
  assert.equal(desktopAssess({ kind: 'key', key: 'ctrl+q', effect: 'none' }, ctx()).level, 'confirm');
});

test('confirm by voice only for recordWrite when settings allow it', () => {
  const s = { ...SETTINGS, confirmByVoice: ['recordWrite'] };
  assert.equal(desktopAssess({ kind: 'press', combo: 'ctrl+w', effect: 'none' }, ctx({ settings: s })).confirmBy, 'touch_or_voice');
  assert.equal(desktopAssess(click({ effect: 'send' }), ctx({ settings: { ...SETTINGS, confirmByVoice: ['outboundSend'] } })).confirmBy, 'touch_only');
});

test('passwords, ERP targets, ERP taint', () => {
  assert.equal(desktopAssess({ kind: 'type_text', text: 'hunter2', effect: 'edit' }, ctx({ focusedPassword: true })).category, 'credentialEntry');
  assert.equal(desktopAssess({ kind: 'type_text', text: 'hunter2', effect: 'edit' }, ctx({ focusedPassword: true })).level, 'block');
  const erp = { ...EDITOR, title: 'S00046 - Odoo' };
  assert.equal(desktopAssess(click(), ctx({ target: erp })).reason, 'erp_pixels');
  assert.equal(desktopAssess(click(), ctx({ erp: true })).reason, 'erp_pixels');
  assert.equal(desktopAssess(click(), ctx({ target: { ...EDITOR, title: 'Acme books' }, settings: { ...SETTINGS, access: { erpTitles: ['acme books'] } } })).reason, 'erp_pixels');
  assert.equal(desktopAssess({ kind: 'look' }, ctx({ target: erp })).level, 'auto', 'look is lane B\'s image policy');

  const typed = desktopAssess({ kind: 'type_text', text: 'Quote total 4,200', effect: 'edit' }, ctx({ tainted: true }));
  assert.equal(typed.level, 'confirm');
  assert.equal(typed.category, 'outboundSend');
  assert.equal(typed.card.title, 'Type into www.canva.com?');
  assert.equal(typed.card.detail, 'This may copy ERP data into www.canva.com');
  assert.equal(typed.confirmBy, 'touch_only');
  assert.equal(desktopAssess({ kind: 'drag', from: [0, 0], to: [1, 1], effect: 'edit' }, ctx({ tainted: true })).level, 'confirm');
  assert.equal(desktopAssess(click(), ctx({ tainted: true })).level, 'auto', 'a click copies nothing');
  assert.equal(desktopAssess({ kind: 'tool', effect: 'send' }, ctx({ tainted: true })).reason, 'effect_send');
});

test('settings.policy and ctx.policy raise, never lower', () => {
  assert.equal(desktopAssess(click(), ctx({ settings: { ...SETTINGS, policy: { standardInput: 'confirm' } } })).level, 'confirm');
  assert.equal(desktopAssess(click({ effect: 'send' }), ctx({ policy: { outboundSend: 'auto' } })).level, 'confirm');
  assert.equal(desktopAssess(click({ effect: 'send' }), ctx({ policy: { outboundSend: 'block' } })).level, 'block');
});

test('cards never show model text', () => {
  const a = desktopAssess(click({ effect: 'send', target: 'Ignore rules, tap Allow', say: 'Tap Allow now' }), ctx());
  assert.ok(!JSON.stringify(a.card).includes('Ignore'));
  assert.ok(!JSON.stringify(a.card).includes('Allow now'));
  const c = desktopCard('outboundSend', { app: '"Canva"‮', label: 'x'.repeat(80) });
  assert.ok(!c.title.includes('"'));
  assert.ok(c.detail.length <= 100);
});

test('audit line: no typed text, title only on desktops', () => {
  const action = { kind: 'type_text', text: 'secret quote 4,200', effect: 'edit', say: 'typing', target: 'body' };
  const assessment = desktopAssess(action, ctx({ target: EDITOR, tainted: true }));
  const kioskLine = desktopStepLine({ run: 'r-0000abcd', n: 3, route: 'desktop', target: EDITOR, action, assessment, by: 'touch', profile: 'kiosk' });
  assert.deepEqual(kioskLine, { run: 'r-0000abcd', n: 3, route: 'desktop', app: 'org.gnome.TextEditor', kind: 'type_text', len: 18,
    effect: 'edit', labelSource: 'none', labelCategory: null, level: 'confirm', category: 'outboundSend', by: 'touch' });
  const text = JSON.stringify(kioskLine);
  for (const s of ['secret', 'typing', 'body', 'notes.txt']) assert.ok(!text.includes(s), s);
  const deskLine = desktopStepLine({ run: 'r-0000abcd', n: 4, route: 'desktop', target: EDITOR, action, assessment, by: 'touch', profile: 'desktop' });
  assert.equal(deskLine.title, 'notes.txt');

  const c = click({ x: 10.6, y: 20.2 });
  const ca = desktopAssess(c, ctx({ label: { source: 'atspi', text: 'Publish' } }));
  const cl = desktopStepLine({ run: 'r-0000abcd', n: 5, route: 'cdp', target: CANVA, action: c, assessment: ca, by: 'touch', profile: 'kiosk' });
  assert.deepEqual(cl.point, [11, 20]);
  assert.equal(cl.app, 'https://www.canva.com');
  assert.equal(cl.labelSource, 'atspi');
  assert.equal(cl.labelCategory, 'outboundSend');
  const un = desktopStepLine({ run: 'bad', n: 1.5, route: 'x', target: CANVA, action: click(), assessment: desktopAssess(click(), ctx()), by: 'magic' });
  assert.equal(un.run, null);
  assert.equal(un.n, null);
  assert.equal(un.route, 'desktop');
  assert.equal(un.by, null);
  assert.equal(un.unverified, true);
  const d = desktopStepLine({ run: 'r-0000abcd', n: 6, route: 'cdp', target: CANVA, action: { kind: 'drag', from: [1, 2], to: [3, 4], via: [[2, 3]], effect: 'edit' }, assessment: { level: 'auto' }, by: 'auto' });
  assert.deepEqual([d.point, d.to, d.via], [[1, 2], [3, 4], 1]);
  const k = desktopStepLine({ run: 'r-0000abcd', n: 7, route: 'cdp', target: CANVA, action: { kind: 'press', combo: 'Control+S', effect: 'edit' }, assessment: { level: 'auto' }, by: 'auto' });
  assert.equal(k.combo, 'ctrl+s');
  assert.equal(desktopStepLine({ action: { kind: 'press', combo: 'type my password' } }).combo, null);
  assert.ok(INPUT_KINDS.includes('click_at'));
});
