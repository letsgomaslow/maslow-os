import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseCombo, cdpKeyEvents, xkbName, hyprMods, formatCombo, KEY_ALLOWLIST, MOD_BITS } from '../lib/desktop/keys.mjs';

test('parseCombo: accepted combos, canonical form', () => {
  const ok = [
    ['ctrl+z', ['ctrl'], 'z'],
    ['Ctrl+Z', ['ctrl'], 'z'],
    ['shift+Tab', ['shift'], 'Tab'],
    ['F2', [], 'F2'],
    ['f12', [], 'F12'],
    ['shift+ctrl+Enter', ['ctrl', 'shift'], 'Enter'],
    ['alt+shift+ctrl+a', ['ctrl', 'shift', 'alt'], 'a'],
    ['control+s', ['ctrl'], 's'],
    ['Esc', [], 'Escape'],
    ['Return', [], 'Enter'],
    ['ctrl+-', ['ctrl'], 'Minus'],
    ['ctrl+=', ['ctrl'], 'Equal'],
    [' ctrl + shift + 7 ', ['ctrl', 'shift'], '7'],
    ['Delete', [], 'Delete'],
    ['up', [], 'ArrowUp'],
    ['Space', [], 'Space'],
    ['pgdn', [], 'PageDown'],
  ];
  for (const [s, mods, key] of ok) assert.deepEqual(parseCombo(s), { mods, key }, s);
  assert.equal(formatCombo(parseCombo('shift+ctrl+z')), 'ctrl+shift+z');
});

test('parseCombo: refused combos', () => {
  const bad = ['', '   ', 'super+l', 'meta+a', 'Super', 'win+d', 'ctrl', 'ctrl+', 'ctrl++', '+a', 'ctrl+ctrl+a', 'hyper+a',
    'ctrl+F13', 'ctrl+Print', 'ctrl+ä', 'ctrl+ab', 'mod4+Return', 'x'.repeat(50), 'ctrl+alt+shift+z+q', 'fn+F1', 42, null, undefined];
  for (const s of bad) assert.ok(parseCombo(s).error, `should refuse ${String(s)}`);
  assert.match(parseCombo('super+l').error, /super/);
  assert.match(parseCombo('ctrl+meta+l').error, /super/);
});

test('KEY_ALLOWLIST: a-z, 0-9, F1-F12, named keys; no modifiers, no super', () => {
  for (const k of 'abcxyz0189') assert.ok(KEY_ALLOWLIST.includes(k));
  for (let i = 1; i <= 12; i++) assert.ok(KEY_ALLOWLIST.includes(`F${i}`));
  for (const k of ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'PageDown', 'Home', 'End', 'Space']) assert.ok(KEY_ALLOWLIST.includes(k));
  for (const k of ['Super', 'Meta', 'Control', 'Shift', 'Alt', 'F13', 'Print', 'CapsLock']) assert.ok(!KEY_ALLOWLIST.includes(k));
  assert.ok(Object.isFrozen(KEY_ALLOWLIST));
});

test('cdpKeyEvents: plain key with text', () => {
  assert.deepEqual(cdpKeyEvents(parseCombo('a')), [
    { type: 'keyDown', modifiers: 0, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, text: 'a', unmodifiedText: 'a' },
    { type: 'keyUp', modifiers: 0, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 },
  ]);
  const enter = cdpKeyEvents(parseCombo('Enter'));
  assert.equal(enter[0].type, 'keyDown');
  assert.equal(enter[0].text, '\r');
  assert.equal(enter[0].key, 'Enter');
  const tab = cdpKeyEvents(parseCombo('Tab'));
  assert.equal(tab[0].type, 'rawKeyDown');
  assert.equal(tab[0].text, undefined);
});

test('cdpKeyEvents: ctrl+shift+z holds the modifiers, bitmask accumulates, no text', () => {
  const ev = cdpKeyEvents(parseCombo('ctrl+shift+z'));
  assert.deepEqual(ev.map((e) => [e.type, e.key, e.modifiers]), [
    ['rawKeyDown', 'Control', MOD_BITS.ctrl],
    ['rawKeyDown', 'Shift', MOD_BITS.ctrl | MOD_BITS.shift],
    ['rawKeyDown', 'Z', 10],
    ['keyUp', 'Z', 10],
    ['keyUp', 'Shift', MOD_BITS.ctrl],
    ['keyUp', 'Control', 0],
  ]);
  assert.ok(ev.every((e) => e.text === undefined));
  assert.equal(ev[2].code, 'KeyZ');
});

test('cdpKeyEvents: shift types the shifted character (US layout); alt bit is 1', () => {
  const s1 = cdpKeyEvents(parseCombo('shift+1'));
  assert.equal(s1[1].text, '!');
  assert.equal(s1[1].key, '!');
  assert.equal(s1[1].code, 'Digit1');
  const st = cdpKeyEvents(parseCombo('shift+Tab'));
  assert.equal(st[1].type, 'rawKeyDown');
  assert.equal(st[1].modifiers, 8);
  const af = cdpKeyEvents(parseCombo('alt+F4'));
  assert.equal(af[1].modifiers, 1);
  assert.equal(af[1].windowsVirtualKeyCode, 115);
  const minus = cdpKeyEvents(parseCombo('ctrl+-'));
  assert.equal(minus[1].code, 'Minus');
  assert.equal(minus[1].text, undefined);
});

test('cdpKeyEvents: refuses unparsed or forged combos', () => {
  assert.throws(() => cdpKeyEvents({ error: 'x' }));
  assert.throws(() => cdpKeyEvents({ mods: ['super'], key: 'a' }));
  assert.throws(() => cdpKeyEvents({ mods: [], key: 'Print' }));
});

test('xkbName and hyprMods', () => {
  assert.equal(xkbName('Enter'), 'Return');
  assert.equal(xkbName('Backspace'), 'BackSpace');
  assert.equal(xkbName('ArrowLeft'), 'Left');
  assert.equal(xkbName('PageUp'), 'Page_Up');
  assert.equal(xkbName('a'), 'a');
  assert.equal(xkbName('7'), '7');
  assert.equal(xkbName('F5'), 'F5');
  assert.equal(xkbName('Space'), 'space');
  assert.equal(xkbName('Minus'), 'minus');
  assert.throws(() => xkbName('Super_L'));
  assert.equal(hyprMods(['shift', 'ctrl']), 'CTRL SHIFT');
  assert.equal(hyprMods([]), '');
  assert.throws(() => hyprMods(['super']));
});
