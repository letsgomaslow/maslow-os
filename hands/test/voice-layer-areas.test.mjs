// 2026-12-28: Maslow Voice's orb (patched by voice-patch/orb, level 2) is a full-screen, mostly
// transparent Overlay layer ("maslow-voice"). checkPoint refused every press under it, so Do mode
// could not click any window while the orb was up. The orb now reports the rects it really draws
// and takes input in (OrbPrefs.layerAreas, through the overlay's bridge and a `ui {voice}` notice);
// for that one layer only those rects count, and only while the report is fresh, fits the layer
// (same monitor and size) and the run is a desktop run. Anything else: the whole layer, as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkPoint, coverRects, voiceLayerRects, flattenLayers, VOICE_LAYER_NAMESPACE } from '../lib/access/modes.mjs';
import { validateRequest, MAX_VOICE_RECTS, VOICE_AREAS_MAX_AGE_MS } from '../lib/protocol.mjs';
import { createDesktopOpener } from '../lib/server/desktop-target.mjs';
import { RunManager } from '../lib/server/runs.mjs';

const TARGET = { w: 1, address: '0xd1', pid: 77, cls: 'org.gnome.TextEditor', title: 'Notes', workspace: 4, monitor: 'eDP-1', rect: { x: 100, y: 50, w: 800, h: 600 }, route: 'desktop', appId: 'cls:org.gnome.TextEditor', label: 'org.gnome.TextEditor' };
const CLIENTS = [{ address: '0xd1', pid: 77, class: 'org.gnome.TextEditor', title: 'Notes', workspace: { id: 4, name: '4' }, at: [100, 50], size: [800, 600], mapped: true, hidden: false, floating: false, monitor: 0 }];
const MON = [{ id: 0, name: 'eDP-1', x: 0, y: 0, width: 1440, height: 900, scale: 2, transform: 0, focused: true, activeWorkspace: { id: 4 }, specialWorkspace: { id: 0 } }];
const voiceLayer = (over = {}) => ({ namespace: 'maslow-voice', x: 0, y: 0, w: 1440, h: 900, ...over });
const layersWith = (...ls) => ({ 'eDP-1': { levels: { 3: ls } } });
// The docked orb at the bottom right and its status label above it.
const AREAS = { monitor: 'eDP-1', w: 1440, h: 900, rects: [{ x: 1316, y: 776, w: 124, h: 124 }, { x: 1200, y: 740, w: 220, h: 30 }] };
const chk = (pt, o = {}) => checkPoint(pt, { target: TARGET, clients: CLIENTS, ...o });

test('the namespace is Maslow Voice\'s layer', () => {
  assert.equal(VOICE_LAYER_NAMESPACE, 'maslow-voice');
});

test('without a report the whole Voice layer covers (today\'s behaviour, fail closed)', () => {
  const layers = layersWith(voiceLayer());
  assert.deepEqual(chk({ x: 300, y: 300 }, { layers }), { ok: false, reason: 'layer' });
  assert.deepEqual(chk({ x: 300, y: 300 }, { layers, voiceAreas: null }), { ok: false, reason: 'layer' });
});

test('with a fresh report only the orb\'s own rects cover', () => {
  const layers = layersWith(voiceLayer());
  assert.deepEqual(chk({ x: 300, y: 300 }, { layers, voiceAreas: AREAS }), { ok: true }, 'a point in the window, away from the orb');
  // the orb sits outside the target here; move the target under it
  const t = { ...TARGET, rect: { x: 700, y: 400, w: 740, h: 500 } };
  const cs = [{ ...CLIENTS[0], at: [700, 400], size: [740, 500] }];
  assert.deepEqual(checkPoint({ x: 1350, y: 800 }, { target: t, clients: cs, layers, voiceAreas: AREAS }), { ok: false, reason: 'layer' }, 'on the orb');
  assert.deepEqual(checkPoint({ x: 1250, y: 750 }, { target: t, clients: cs, layers, voiceAreas: AREAS }), { ok: false, reason: 'layer' }, 'on its label');
  assert.deepEqual(checkPoint({ x: 1000, y: 600 }, { target: t, clients: cs, layers, voiceAreas: AREAS }), { ok: true }, 'beside it');
});

test('the rects are placed at the layer\'s own position (layout px)', () => {
  // the Voice layer on a second monitor to the right
  const layers = { 'HDMI-A-1': { levels: { 3: [voiceLayer({ x: 1440, y: 0 })] } } };
  const t = { ...TARGET, rect: { x: 1500, y: 50, w: 1300, h: 800 } };
  const cs = [{ ...CLIENTS[0], at: [1500, 50], size: [1300, 800] }];
  const a = { ...AREAS, monitor: 'HDMI-A-1', rects: [{ x: 100, y: 100, w: 50, h: 50 }] };
  assert.deepEqual(checkPoint({ x: 1560, y: 120 }, { target: t, clients: cs, layers, voiceAreas: a }), { ok: false, reason: 'layer' });
  assert.deepEqual(checkPoint({ x: 2000, y: 400 }, { target: t, clients: cs, layers, voiceAreas: a }), { ok: true });
});

test('a report that does not fit the layer is ignored: the whole layer covers', () => {
  const layers = layersWith(voiceLayer());
  const pt = { x: 300, y: 300 };
  assert.deepEqual(chk(pt, { layers, voiceAreas: { ...AREAS, monitor: 'HDMI-A-1' } }), { ok: false, reason: 'layer' }, 'another monitor');
  assert.deepEqual(chk(pt, { layers, voiceAreas: { ...AREAS, w: 2880, h: 1800 } }), { ok: false, reason: 'layer' }, 'another size (device px)');
  assert.deepEqual(chk(pt, { layers, voiceAreas: { ...AREAS, w: 1441 } }), { ok: true }, 'one px of rounding is fine');
  assert.deepEqual(chk(pt, { layers, voiceAreas: { ...AREAS, rects: 'all' } }), { ok: false, reason: 'layer' }, 'no rect list');
  assert.deepEqual(chk(pt, { layers, voiceAreas: { ...AREAS, rects: [{ x: 'a', y: 0, w: 1, h: 1 }] } }), { ok: false, reason: 'layer' }, 'a malformed rect');
  const many = Array.from({ length: MAX_VOICE_RECTS + 1 }, (_, i) => ({ x: i, y: 0, w: 1, h: 1 }));
  assert.deepEqual(chk(pt, { layers, voiceAreas: { ...AREAS, rects: many } }), { ok: false, reason: 'layer' }, 'too many rects');
  // two Voice layers: which one reported is not known
  const two = { 'eDP-1': { levels: { 3: [voiceLayer()] } }, 'HDMI-A-1': { levels: { 3: [voiceLayer({ x: 1440 })] } } };
  assert.deepEqual(chk(pt, { layers: two, voiceAreas: AREAS }), { ok: false, reason: 'layer' }, 'two Voice layers');
});

test('the report counts for the Voice layer only, never for another layer', () => {
  const notif = { namespace: 'notifications', x: 250, y: 250, w: 100, h: 100 };
  const layers = layersWith(voiceLayer(), notif);
  assert.deepEqual(chk({ x: 300, y: 300 }, { layers, voiceAreas: AREAS }), { ok: false, reason: 'layer' }, 'a notification still covers');
  assert.deepEqual(chk({ x: 500, y: 500 }, { layers, voiceAreas: AREAS }), { ok: true });
  // the Hands overlay keeps its own rule
  const hands = layersWith(voiceLayer(), { namespace: 'maslow-hands', x: 0, y: 0, w: 1440, h: 900 });
  assert.deepEqual(chk({ x: 500, y: 500 }, { layers: hands, voiceAreas: AREAS }), { ok: false, reason: 'layer' }, 'overlay without rects');
  assert.deepEqual(chk({ x: 500, y: 500 }, { layers: hands, voiceAreas: AREAS, overlayRects: [] }), { ok: true });
});

test('an empty report (nothing of the orb is up) leaves the layer covering nothing', () => {
  const layers = layersWith(voiceLayer());
  assert.deepEqual(chk({ x: 300, y: 300 }, { layers, voiceAreas: { ...AREAS, rects: [] } }), { ok: true });
});

test('voiceLayerRects: layout rects for the Voice layer, else null', () => {
  const all = flattenLayers(layersWith(voiceLayer({ x: 10, y: 20 })));
  assert.deepEqual(voiceLayerRects(all[0], all, { ...AREAS, rects: [{ x: 1, y: 2, w: 3, h: 4 }] }), [{ x: 11, y: 22, w: 3, h: 4 }]);
  assert.equal(voiceLayerRects(all[0], all, null), null);
  const other = flattenLayers(layersWith({ namespace: 'waybar', x: 0, y: 0, w: 1440, h: 900 }));
  assert.equal(voiceLayerRects(other[0], other, AREAS), null);
  // a Voice layer on the bottom level (below windows) is not the one that reported
  const bottom = flattenLayers({ 'eDP-1': { levels: { 1: [voiceLayer()] } } });
  assert.equal(voiceLayerRects(bottom[0], bottom, AREAS), null);
});

test('coverRects: with a fresh report the fallback screen capture blacks out only the orb', () => {
  const layers = layersWith(voiceLayer());
  assert.deepEqual(coverRects(TARGET, { clients: CLIENTS, monitors: MON, layers }), [{ x: 100, y: 50, w: 800, h: 600 }], 'no report: the whole window');
  const a = { ...AREAS, rects: [{ x: 850, y: 600, w: 100, h: 100 }, { x: 1316, y: 776, w: 124, h: 124 }] };
  assert.deepEqual(coverRects(TARGET, { clients: CLIENTS, monitors: MON, layers, voiceAreas: a }), [{ x: 850, y: 600, w: 50, h: 50 }], 'clipped to the window; off-window rects dropped');
  assert.deepEqual(coverRects(TARGET, { clients: CLIENTS, monitors: MON, layers, voiceAreas: { ...a, monitor: 'X' } }), [{ x: 100, y: 50, w: 800, h: 600 }], 'a report that does not fit');
});

// ---------------------------------------------------------------- protocol

test('protocol: the `ui` notice takes the orb\'s areas, validated', () => {
  const ok = validateRequest({ v: 1, op: 'ui', voice: { monitor: 'eDP-1', w: 1440, h: 900, rects: [{ x: 1316.4, y: 776.6, w: 124, h: 124 }] } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.req.voice, { monitor: 'eDP-1', w: 1440, h: 900, rects: [{ x: 1316, y: 777, w: 124, h: 124 }] });
  assert.equal(ok.req.reserved, undefined, 'reserved left alone');
  const cleared = validateRequest({ v: 1, op: 'ui', voice: null });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.req.voice, null);
  const both = validateRequest({ v: 1, op: 'ui', reserved: [], voice: null });
  assert.deepEqual(both.req, { op: 'ui', reserved: [], voice: null });
  const bad = (voice) => validateRequest({ v: 1, op: 'ui', voice }).ok;
  assert.equal(bad({ w: 1440, h: 900, rects: [] }), false, 'no monitor');
  assert.equal(bad({ monitor: 'eDP 1; rm', w: 1440, h: 900, rects: [] }), false, 'a monitor name that is not one');
  assert.equal(bad({ monitor: 'eDP-1', w: 0, h: 900, rects: [] }), false, 'no size');
  assert.equal(bad({ monitor: 'eDP-1', w: 1440, h: 900 }), false, 'no rects');
  assert.equal(bad({ monitor: 'eDP-1', w: 1440, h: 900, rects: [{ x: 0, y: 0, w: -1, h: 1 }] }), false, 'a negative rect');
  assert.equal(bad({ monitor: 'eDP-1', w: 1440, h: 900, rects: Array.from({ length: MAX_VOICE_RECTS + 1 }, () => ({ x: 0, y: 0, w: 1, h: 1 })) }), false, 'too many');
  assert.equal(bad({ monitor: 'eDP-1', w: 1440, h: 900, rects: Array.from({ length: MAX_VOICE_RECTS }, () => ({ x: 0, y: 0, w: 1, h: 1 })) }), true, 'the most');
  assert.equal(bad('all'), false);
});

// ---------------------------------------------------------------- runs: kept, aged, desktop only

const QS = { pid: 4242, exe: '/usr/bin/quickshell' };
function fakeConn(peer) {
  const c = {
    sent: [], closers: [], closed: false,
    send(m) { c.sent.push(m); return true; },
    keep() {},
    onClose(fn) { c.closers.push(fn); },
    close() { c.closed = true; for (const f of c.closers.splice(0)) f(); },
    peer: async () => peer,
  };
  return c;
}

test('runs: the overlay\'s voice report is kept with its time, aged out, and used for desktop runs only', async () => {
  let now = 1_000_000;
  const m = new RunManager({
    loadSettings: () => ({ settings: { enabled: true }, error: null, enabled: true, revision: 1 }),
    peerOf: (conn) => conn.peer(),
    overlayExes: ['/usr/bin/quickshell'],
    status: { update() {}, runActive() {} },
    clock: { now: () => now },
  });
  const c = fakeConn(QS);
  await m.subscribe(c, { run: '*', ui: true });
  assert.equal(m.voiceAreasFor('desktop'), null, 'nothing reported yet');
  assert.throws(() => m.uiNotice(fakeConn(QS), { voice: AREAS }), { code: 'NOT_OVERLAY' });
  assert.deepEqual(m.uiNotice(c, { voice: AREAS }), {});
  assert.deepEqual(m.voiceAreasFor('desktop'), { ...AREAS, at: now });
  assert.equal(m.voiceAreasFor('kiosk'), null, 'a kiosk run keeps the whole layer');
  assert.equal(m.voiceAreasFor(undefined), null);
  now += VOICE_AREAS_MAX_AGE_MS;
  assert.ok(m.voiceAreasFor('desktop'), 'still fresh at the limit');
  now += 1;
  assert.equal(m.voiceAreasFor('desktop'), null, 'stale');
  m.uiNotice(c, { voice: AREAS });
  assert.ok(m.voiceAreasFor('desktop'));
  m.uiNotice(c, { reserved: [] });
  assert.ok(m.voiceAreasFor('desktop'), 'a reserved notice leaves it');
  m.uiNotice(c, { voice: null });
  assert.equal(m.voiceAreasFor('desktop'), null, 'withdrawn');
  m.uiNotice(c, { voice: AREAS });
  now -= 10_000;
  assert.equal(m.voiceAreasFor('desktop'), null, 'a clock that went back counts as stale');
  now += 10_000;
  c.close();
  assert.equal(m.voiceAreasFor('desktop'), null, 'gone with the overlay');
});

// ---------------------------------------------------------------- desktop target: the press check

test('desktop target: every press check gets the voice areas of that moment', async () => {
  const layers = layersWith(voiceLayer());
  let checkPt = null;
  let areas = null;
  const open = createDesktopOpener({
    loadSettings: () => ({ settings: { schemaVersion: 1, enabled: true, mode: 'do', profile: 'desktop', access: { maxMode: 'full_desktop' }, allowedSites: [], provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' }, confirmByVoice: [], killSwitch: { engaged: false }, revision: 1, updatedAt: '', updatedBy: 't' } }),
    deps: {
      hypr: async (cmd) => ({ clients: CLIENTS, monitors: MON, workspaces: [{ id: 4, name: '4', monitor: 'eDP-1' }], layers, cursorpos: { x: 5, y: 5 } })[cmd],
      createInput: async (o) => { checkPt = o.checkPoint; return { backend: 'fake', injecting: () => false, lastInjectAt: () => 0, expectedCursor: () => null, close: async () => {} }; },
      atspi: () => null,
      sleep: async () => {},
      timers: { setInterval: () => null, clearInterval() {} },
    },
  });
  const d = await open({ run: 'r-00000001', mode: 'do', target: TARGET, access: { mode: 'full_desktop', profile: 'desktop' }, onEnd() {}, overlayRects: () => [], voiceAreas: () => areas });
  assert.equal(typeof checkPt, 'function');
  assert.deepEqual(await checkPt({ x: 300, y: 300 }), { ok: false, reason: 'layer' }, 'no report');
  areas = AREAS;
  assert.deepEqual(await checkPt({ x: 300, y: 300 }), { ok: true }, 'the report of that moment');
  areas = null;
  assert.deepEqual(await checkPt({ x: 300, y: 300 }), { ok: false, reason: 'layer' }, 'gone stale again');
  await d.close?.({});
});
