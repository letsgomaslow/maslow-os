// Wave 2 lane `modes`: presetRaise only ever raises (design/WAVE2.md §1.1, §1.3).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { presetRaise, presetsFor, presetById, APPROVALS } from '../lib/access/presets.mjs';
import { CATEGORIES, RISK_LEVELS } from '../lib/protocol.mjs';
import { LEVEL_RANK } from '../lib/risk/categories.mjs';

const assessment = (level, category) => ({
  level, category, reason: 'r', card: level === 'confirm' ? { title: 'Save?' } : null,
  confirmBy: 'touch_only', permit: level === 'block' ? null : { methods: [] },
});

test('staff_desktop: a confirm without a staff session is blocked (preset_staff)', () => {
  const p = presetById('staff_desktop', 'kiosk');
  const a = assessment('confirm', 'recordWrite');
  const out = presetRaise(a, p, { staff: false });
  assert.equal(out.level, 'block');
  assert.equal(out.reason, 'preset_staff');
  assert.equal(out.category, 'recordWrite');
  assert.equal(out.card, null);
  assert.equal(out.permit, null);
  assert.deepEqual(presetRaise(a, p, { staff: true }), a, 'a staff session may approve');
  assert.deepEqual(presetRaise(assessment('auto', 'dataRead'), p, { staff: false }), assessment('auto', 'dataRead'));
  assert.equal(a.level, 'confirm', 'the input is not mutated');
});

test('approvals none blocks every confirm; anyone leaves it', () => {
  assert.equal(presetRaise(assessment('confirm', 'recordWrite'), presetById('lockdown', 'kiosk')).reason, 'preset_approvals');
  assert.equal(presetRaise(assessment('confirm', 'outboundSend'), presetById('browser', 'kiosk')).level, 'confirm');
  assert.equal(presetRaise(assessment('confirm', 'appAccess'), presetById('desktop', 'desktop')).level, 'confirm');
});

test('fails closed on a missing preset or a bad assessment', () => {
  assert.equal(presetRaise(assessment('auto', 'dataRead'), null).level, 'block');
  assert.equal(presetRaise(assessment('auto', 'dataRead'), null).reason, 'preset_unknown');
  assert.equal(presetRaise(assessment('auto', 'dataRead'), { approvals: 'maybe' }).level, 'block');
  assert.equal(presetRaise({ level: 'allow', category: 'dataRead' }, presetById('browser', 'kiosk')).level, 'block');
  assert.equal(presetRaise(null, presetById('browser', 'kiosk')).level, 'block');
  const b = assessment('block', 'financialTransaction');
  assert.deepEqual(presetRaise(b, null), b, 'a block stays the same block');
});

test('property: presetRaise never lowers, over every category, level, preset and staff flag', () => {
  const presets = [
    ...presetsFor('kiosk'), ...presetsFor('desktop'),
    ...APPROVALS.map((approvals) => ({ ...presetById('browser', 'kiosk'), approvals })),
    null, { approvals: 'x' },
  ];
  let n = 0;
  for (const category of CATEGORIES) {
    for (const level of RISK_LEVELS) {
      for (const p of presets) {
        for (const staff of [false, true]) {
          const a = assessment(level, category);
          const out = presetRaise(a, p, { staff });
          assert.ok(RISK_LEVELS.includes(out.level));
          assert.ok(LEVEL_RANK[out.level] >= LEVEL_RANK[level], `${category} ${level} ${p?.id} ${staff}`);
          assert.equal(out.category, category);
          if (out.level === level) assert.deepEqual(out, a, 'unchanged when not raised');
          else assert.equal(out.level, 'block');
          n++;
        }
      }
    }
  }
  assert.ok(n > 500);
});
