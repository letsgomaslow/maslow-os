// WAVE3 §4.3 (lane O1): who may see the full-screen Voice orb.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { orbFullscreenAllowed, orbSettingProblems, ORB_SETTING_DEFAULT } from '../lib/access/orb-policy.mjs';

const on = { orb: { kioskFullscreen: true } };
const off = { orb: { kioskFullscreen: false } };

test('orbFullscreenAllowed: the profile x preset x setting matrix', () => {
  const rows = [
    // profile, presetId, presetBase, settings, expected
    ['desktop', 'desktop', null, null, true],
    ['desktop', 'lockdown', null, off, true],          // a desktop is always allowed
    ['desktop', undefined, null, undefined, true],
    ['kiosk', 'browser', null, null, false],           // default off on kiosks
    ['kiosk', 'browser', null, {}, false],
    ['kiosk', 'browser', null, off, false],
    ['kiosk', 'browser', null, on, true],
    ['kiosk', 'presenter', null, on, true],
    ['kiosk', 'lockdown', null, on, false],            // lockdown: never on a kiosk
    ['kiosk', 'my-show', 'lockdown', on, false],       // nor an owner preset built on it
    ['kiosk', 'my-browse', 'browser', on, true],
    ['kiosk', 'browser', null, { orb: { kioskFullscreen: 'true' } }, false], // only real true
    ['kiosk', 'browser', null, { orb: null }, false],
    ['kiosk', 'browser', null, { orb: [true] }, false],
    [undefined, 'browser', null, on, false],           // unknown profile: no
    ['laptop', 'desktop', null, on, false],
  ];
  for (const [profile, presetId, presetBase, settings, want] of rows) {
    assert.equal(orbFullscreenAllowed({ profile, presetId, presetBase, settings }), want,
      `${profile}/${presetId}/${presetBase}/${JSON.stringify(settings)}`);
  }
  assert.equal(orbFullscreenAllowed(), false, 'no arguments: no');
});

test('orbSettingProblems: shape of settings.orb', () => {
  assert.deepEqual(orbSettingProblems(undefined), []);
  assert.deepEqual(orbSettingProblems({}), []);
  assert.deepEqual(orbSettingProblems({ kioskFullscreen: true }), []);
  assert.deepEqual(orbSettingProblems(null), ['orb: not an object']);
  assert.deepEqual(orbSettingProblems([]), ['orb: not an object']);
  assert.deepEqual(orbSettingProblems({ kioskFullscreen: 1 }), ['orb.kioskFullscreen: not true or false']);
  assert.deepEqual(orbSettingProblems({ scale: 2 }), ['orb.scale: unknown key']);
  assert.equal(ORB_SETTING_DEFAULT.kioskFullscreen, false);
  assert.ok(Object.isFrozen(ORB_SETTING_DEFAULT));
});
