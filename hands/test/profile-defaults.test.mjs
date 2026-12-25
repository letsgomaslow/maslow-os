// Lane R2 (WAVE3.md §2.3): desktop-grade defaults, kiosk unchanged.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  idleStopMs, confirmByVoiceDefault, runsPerHour, audienceLine, KIOSK_RUNS_PER_HOUR, DESKTOP_RUNS_PER_HOUR,
} from '../lib/access/profile-defaults.mjs';
import { VISITOR_IDLE_S, MAX_RUNS_PER_HOUR } from '../lib/protocol.mjs';
import { VOICE_MAX, TOUCH_ONLY } from '../lib/risk/floor.mjs';

const UNKNOWN = [undefined, null, '', 'Desktop', 'laptop', 'kiosk ', 42];

test('idle stop: 90 s on kiosks, none on desktops; unknown profiles are kiosks', () => {
  assert.equal(idleStopMs({ profile: 'kiosk' }), VISITOR_IDLE_S * 1000);
  assert.equal(idleStopMs({ profile: 'kiosk' }), 90_000);
  assert.equal(idleStopMs({ profile: 'desktop' }), null);
  for (const p of UNKNOWN) assert.equal(idleStopMs({ profile: p }), 90_000, String(p));
  assert.equal(idleStopMs(), 90_000);
});

test('voice approval defaults: saves and edits on desktops, nothing on kiosks, inside the floor', () => {
  assert.deepEqual(confirmByVoiceDefault('desktop'), ['recordWrite']);
  assert.deepEqual(confirmByVoiceDefault('kiosk'), []);
  for (const p of UNKNOWN) assert.deepEqual(confirmByVoiceDefault(p), [], String(p));
  // never wider than the floor allows; sends stay touch only
  for (const c of confirmByVoiceDefault('desktop')) {
    assert.ok(VOICE_MAX.includes(c), c);
    assert.ok(!TOUCH_ONLY.includes(c), c);
  }
  // a fresh array each time: a caller's change cannot leak into the next run
  const a = confirmByVoiceDefault('desktop');
  a.push('outboundSend');
  assert.deepEqual(confirmByVoiceDefault('desktop'), ['recordWrite']);
});

test('run rate: 30 an hour on kiosks, 120 on desktops', () => {
  assert.equal(runsPerHour('kiosk'), 30);
  assert.equal(runsPerHour('desktop'), 120);
  assert.equal(KIOSK_RUNS_PER_HOUR, MAX_RUNS_PER_HOUR);
  assert.equal(DESKTOP_RUNS_PER_HOUR, 120);
  for (const p of UNKNOWN) assert.equal(runsPerHour(p), 30, String(p));
});

test('prompt audience: kiosk keeps today\'s wording; desktop says the person\'s own computer', () => {
  assert.equal(audienceLine('kiosk', 'dom'), 'You are Maslow Hands. You operate one web page on a public kiosk screen for a visitor who asked by voice.');
  assert.equal(audienceLine('desktop', 'dom'), "You are Maslow Hands. You operate one web page on the person's own computer; they asked by voice or typing.");
  assert.match(audienceLine('desktop', 'desktop'), /one app window on the person's own computer; they asked by voice or typing/);
  assert.match(audienceLine('kiosk', 'desktop'), /one app window on a public kiosk screen/);
  assert.match(audienceLine(undefined), /public kiosk screen/);
  assert.match(audienceLine('desktop'), /one web page/);
});
