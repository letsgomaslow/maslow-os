// Wave 2 lane multimon (design/WAVE2.md §6): the Drop and the press marks on every monitor.
//
// The engine turns a layout point into monitor-local logical px (lib/desktop/input.mjs
// toMonitorLocal over monitorRects of `hyprctl monitors -j`); the overlay's Protocol.js then
// picks the one screen that draws it (screensFrom / screenFor / pointerGoalOn). These tests run
// both halves over a scaled (2x), a rotated (transform 1 and 3), a negative-origin and a stacked
// layout, and check that a point on a seam goes to exactly one screen. They also pin the
// engine-side change: the pointer layers (namespace maslow-hands-pointer, empty input mask) are
// never treated as covering a press, and never blacked out of a screenshot.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

import { monitorRects, monitorAt, toMonitorLocal } from '../lib/desktop/input.mjs';
import { checkPoint, coverRects, MASKED_LAYER_NAMESPACES, INPUTLESS_LAYER_NAMESPACES } from '../lib/access/modes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PLUGIN = process.env.HANDS_OVERLAY_DIR || join(here, '..', 'ui');

function loadProtocol() {
  const src = readFileSync(join(PLUGIN, 'Protocol.js'), 'utf8');
  const ctx = vm.createContext({});
  vm.runInContext(src.replace(/^\.pragma library/, ''), ctx, { filename: 'Protocol.js' });
  return ctx;
}
const P = loadProtocol();
const plain = (x) => JSON.parse(JSON.stringify(x));

// `hyprctl monitors -j` shapes: width/height are the mode's pixels, before transform and scale.
const mon = (name, width, height, x, y, scale = 1, transform = 0) => ({ name, width, height, x, y, scale, transform, disabled: false });

const LAYOUTS = {
  // a HiDPI laptop panel at 2x, an external 1080p to its right
  scaled: [mon('eDP-1', 2880, 1800, 0, 0, 2), mon('HDMI-A-1', 1920, 1080, 1440, 0)],
  // the NYC panel (1920x1080 mode turned 90 degrees, 2x = 540x960) and a portrait monitor turned 270
  rotated: [mon('DSI-1', 1920, 1080, 0, 0, 2, 1), mon('DP-1', 1920, 1080, 540, 0, 1, 3)],
  // an external monitor left of the laptop, so layout x is negative
  negative: [mon('DP-2', 1920, 1080, -1920, 0), mon('eDP-1', 1920, 1200, 0, 0, 1.25)],
  // an external monitor above the laptop
  stacked: [mon('DP-3', 2560, 1440, 0, -1440), mon('eDP-1', 1920, 1080, 320, 0)],
};

const EXPECTED_RECTS = {
  scaled: [['eDP-1', 0, 0, 1440, 900], ['HDMI-A-1', 1440, 0, 1920, 1080]],
  rotated: [['DSI-1', 0, 0, 540, 960], ['DP-1', 540, 0, 1080, 1920]],
  negative: [['DP-2', -1920, 0, 1920, 1080], ['eDP-1', 0, 0, 1536, 960]],
  stacked: [['DP-3', 0, -1440, 2560, 1440], ['eDP-1', 320, 0, 1920, 1080]],
};

/** Quickshell.screens as the overlay sees them: name and logical size. */
const screensOf = (rects) => rects.map((r) => ({ name: r.name, width: r.w, height: r.h }));
const uiAt = (local) => P.normalizeUi({ v: 1, type: 'ui', seq: 1, run: 'r-0f1e2d3c', mode: 'do', phase: 'working', cursor: { x: local.x, y: local.y, visible: true, monitor: local.monitor } });

/** The screens that would draw a layout point (each screen's PointerLayer asks pointerGoalOn). */
function drawnOn(pt, rects, mainName) {
  const local = toMonitorLocal(pt, rects);
  if (!local) return { local: null, on: [] };
  const screens = P.screensFrom(screensOf(rects), mainName);
  const ui = uiAt(local);
  const on = [];
  for (let i = 0; i < screens.length; i++) {
    const g = P.pointerGoalOn(ui, screens[i]);
    if (g) on.push({ name: screens[i].name, goal: plain(g) });
  }
  return { local, on };
}

test('monitorRects: logical rects for scaled, rotated, negative-origin and stacked layouts', () => {
  for (const [name, layout] of Object.entries(LAYOUTS)) {
    const got = monitorRects(layout).map((r) => [r.name, r.x, r.y, r.w, r.h]);
    assert.deepEqual(got, EXPECTED_RECTS[name], name);
  }
});

test('every point inside a monitor is drawn on exactly that screen, in its own px', () => {
  for (const [name, layout] of Object.entries(LAYOUTS)) {
    const rects = monitorRects(layout);
    for (const r of rects) {
      const probes = [
        { x: r.x, y: r.y }, { x: r.x + r.w / 2, y: r.y + r.h / 2 }, { x: r.x + r.w - 0.5, y: r.y + r.h - 0.5 },
        { x: r.x + 10, y: r.y + r.h - 1 }, { x: r.x + r.w - 1, y: r.y + 3 },
      ];
      for (const pt of probes) {
        for (const main of [rects[0].name, rects[1].name, '']) {
          const { local, on } = drawnOn(pt, rects, main);
          const at = `${name} ${r.name} (${pt.x},${pt.y}) main=${main}`;
          assert.equal(local.monitor, r.name, at);
          assert.ok(local.x >= 0 && local.x < r.w && local.y >= 0 && local.y < r.h, `${at}: local ${JSON.stringify(local)}`);
          assert.equal(on.length, 1, `${at}: one screen`);
          assert.equal(on[0].name, r.name, at);
          assert.equal(on[0].goal.x, pt.x - r.x, at);
          assert.equal(on[0].goal.y, pt.y - r.y, at);
          assert.equal(on[0].goal.mirrored, P.mirrored(pt.x - r.x, r.w), `${at}: mirrored against its own width`);
        }
      }
    }
  }
});

test('a point on a seam goes to exactly one screen (right and bottom edges exclusive)', () => {
  const cases = [
    // [layout, point, monitor, local]
    ['scaled', { x: 1440, y: 300 }, 'HDMI-A-1', { x: 0, y: 300 }],
    ['scaled', { x: 1439.5, y: 300 }, 'eDP-1', { x: 1439.5, y: 300 }],
    ['rotated', { x: 540, y: 959 }, 'DP-1', { x: 0, y: 959 }],
    ['rotated', { x: 539, y: 959 }, 'DSI-1', { x: 539, y: 959 }],
    ['negative', { x: 0, y: 500 }, 'eDP-1', { x: 0, y: 500 }],
    ['negative', { x: -0.5, y: 500 }, 'DP-2', { x: 1919.5, y: 500 }],
    ['negative', { x: -1920, y: 0 }, 'DP-2', { x: 0, y: 0 }],
    ['stacked', { x: 400, y: 0 }, 'eDP-1', { x: 80, y: 0 }],
    ['stacked', { x: 400, y: -0.5 }, 'DP-3', { x: 400, y: 1439.5 }],
    ['stacked', { x: 320, y: -1 }, 'DP-3', { x: 320, y: 1439 }],
  ];
  for (const [name, pt, monitor, local] of cases) {
    const rects = monitorRects(LAYOUTS[name]);
    const hits = rects.filter((r) => pt.x >= r.x && pt.y >= r.y && pt.x < r.x + r.w && pt.y < r.y + r.h);
    assert.equal(hits.length, 1, `${name} (${pt.x},${pt.y}) is inside one rect`);
    const d = drawnOn(pt, rects, rects[0].name);
    assert.deepEqual({ x: d.local.x, y: d.local.y }, local, `${name} (${pt.x},${pt.y})`);
    assert.equal(d.local.monitor, monitor);
    assert.deepEqual(d.on.map((s) => s.name), [monitor], `${name} (${pt.x},${pt.y}) drawn once`);
  }
});

test('points off every monitor are drawn nowhere', () => {
  const rects = monitorRects(LAYOUTS.stacked);
  // the gaps beside the laptop under the wide monitor, and past the far edges
  for (const pt of [{ x: 100, y: 10 }, { x: 2300, y: 10 }, { x: -1, y: -10 }, { x: 2560, y: -10 }, { x: 400, y: 1080 }]) {
    assert.equal(monitorAt(rects, pt), null, JSON.stringify(pt));
    assert.equal(toMonitorLocal(pt, rects), null, JSON.stringify(pt));
  }
  // a monitor the overlay has no screen for (just plugged in): no screen draws it
  const screens = P.screensFrom(screensOf(rects), 'eDP-1');
  const ui = uiAt({ x: 10, y: 10, monitor: 'HDMI-A-9' });
  assert.equal(P.pointerScreen(ui, screens), '');
  for (let i = 0; i < screens.length; i++) assert.equal(P.pointerGoalOn(ui, screens[i]), null);
});

test('no monitor (Chrome route) is the main screen; wave 1 pointerGoal per screen still agrees', () => {
  const rects = monitorRects(LAYOUTS.scaled);
  for (const main of ['eDP-1', 'HDMI-A-1']) {
    const screens = P.screensFrom(screensOf(rects), main);
    const ui = P.normalizeUi({ v: 1, type: 'ui', seq: 1, run: 'r-0f1e2d3c', mode: 'do', phase: 'working', cursor: { x: 200, y: 300, visible: true } });
    const on = [];
    for (let i = 0; i < screens.length; i++) if (P.pointerGoalOn(ui, screens[i])) on.push(screens[i].name);
    assert.deepEqual(on, [main]);
    assert.equal(P.screenFor('', screens), main);
  }
  // pointerGoal(ui, w, h, screen) per screen matches pointerGoalOn for points with a monitor
  const screens = P.screensFrom(screensOf(rects), 'eDP-1');
  const ui = uiAt({ x: 1900, y: 40, monitor: 'HDMI-A-1' });
  for (let i = 0; i < screens.length; i++) {
    const s = screens[i];
    assert.deepEqual(plain(P.pointerGoalOn(ui, s)), plain(P.pointerGoal(ui, s.width, s.height, s.name)), s.name);
  }
  assert.equal(P.pointerGoalOn(ui, screens[1]).mirrored, true, 'near HDMI-A-1\'s right edge');
});

test('the rounded point the engine sends stays on the monitor it was assigned to', () => {
  // desktop-target screenPoint rounds toMonitorLocal's result; the monitor is picked before rounding
  const rects = monitorRects(LAYOUTS.negative);
  const pt = { x: -0.4, y: 1079.6 };
  const local = toMonitorLocal(pt, rects);
  assert.equal(local.monitor, 'DP-2');
  const sent = { x: Math.round(local.x), y: Math.round(local.y), monitor: local.monitor };
  const screens = P.screensFrom(screensOf(rects), 'eDP-1');
  const on = [];
  for (let i = 0; i < screens.length; i++) if (P.pointerGoalOn(uiAt(sent), screens[i])) on.push(screens[i].name);
  assert.deepEqual(on, ['DP-2']);
});

// ------------------------------------------------------------ engine side: lib/access/modes.mjs

test('pointer layers never cover a press, on any monitor, with or without the overlay rects', () => {
  assert.ok(MASKED_LAYER_NAMESPACES.includes('maslow-hands-pointer'));
  assert.ok(MASKED_LAYER_NAMESPACES.includes('maslow-hands'));
  assert.deepEqual([...INPUTLESS_LAYER_NAMESPACES], ['maslow-hands-pointer']);

  const target = { address: '0xd', rect: { x: 1920, y: 0, w: 1920, h: 1080 } };
  const clients = [{ address: '0xd', workspace: { id: 2 }, at: [1920, 0], size: [1920, 1080], mapped: true, floating: false }];
  const pointerOnly = {
    'eDP-1': { levels: { 3: [{ namespace: 'maslow-hands-pointer', x: 0, y: 0, w: 1920, h: 1080 }] } },
    'HDMI-A-1': { levels: { 3: [{ namespace: 'maslow-hands-pointer', x: 1920, y: 0, w: 1920, h: 1080 }] } },
  };
  // the main overlay's bar and orb, in its own px: never placed on a pointer layer
  const bar = [{ x: 16, y: 408, w: 508, h: 264 }, { x: 412, y: 309, w: 120, h: 120 }];
  for (const overlayRects of [bar, [], undefined]) {
    for (const pt of [{ x: 1940, y: 500 }, { x: 2000, y: 420 }, { x: 3800, y: 1000 }]) {
      assert.deepEqual(checkPoint(pt, { target, clients, layers: pointerOnly, overlayRects }), { ok: true }, `${JSON.stringify(pt)} rects=${JSON.stringify(overlayRects)}`);
    }
  }

  // with the main overlay on eDP-1 too: its rects still count where it is, and only there
  const withMain = {
    'eDP-1': { levels: { 3: [{ namespace: 'maslow-hands', x: 0, y: 0, w: 1920, h: 1080 }, { namespace: 'maslow-hands-pointer', x: 0, y: 0, w: 1920, h: 1080 }] } },
    'HDMI-A-1': { levels: { 3: [{ namespace: 'maslow-hands-pointer', x: 1920, y: 0, w: 1920, h: 1080 }] } },
  };
  const left = { address: '0xe', rect: { x: 0, y: 0, w: 1920, h: 1080 } };
  const leftClients = [{ address: '0xe', workspace: { id: 1 }, at: [0, 0], size: [1920, 1080], mapped: true, floating: false }];
  assert.deepEqual(checkPoint({ x: 100, y: 500 }, { target: left, clients: leftClients, layers: withMain, overlayRects: bar }), { ok: false, reason: 'layer' }, 'the bar on the main overlay');
  assert.deepEqual(checkPoint({ x: 100, y: 100 }, { target: left, clients: leftClients, layers: withMain, overlayRects: bar }), { ok: true });
  assert.deepEqual(checkPoint({ x: 100, y: 100 }, { target: left, clients: leftClients, layers: withMain }), { ok: false, reason: 'layer' }, 'main overlay without rects still fails closed');
  assert.deepEqual(checkPoint({ x: 2000, y: 500 }, { target, clients, layers: withMain, overlayRects: bar }), { ok: true }, 'the bar is not copied onto the other monitor');

  // other layers on the external monitor still cover
  const notif = { 'HDMI-A-1': { levels: { 3: [{ namespace: 'maslow-hands-pointer', x: 1920, y: 0, w: 1920, h: 1080 }, { namespace: 'notifications', x: 3400, y: 0, w: 400, h: 200 }] } } };
  assert.deepEqual(checkPoint({ x: 3500, y: 100 }, { target, clients, layers: notif, overlayRects: bar }), { ok: false, reason: 'layer' });
});

test('pointer layers are not blacked out of a screenshot (they hide for it)', () => {
  const target = { address: '0xd', rect: { x: 1920, y: 0, w: 1920, h: 1080 } };
  const clients = [{ address: '0xd', workspace: { id: 2 }, at: [1920, 0], size: [1920, 1080], mapped: true, floating: false }];
  const layers = { 'HDMI-A-1': { levels: { 3: [{ namespace: 'maslow-hands-pointer', x: 1920, y: 0, w: 1920, h: 1080 }, { namespace: 'notifications', x: 3400, y: 0, w: 400, h: 200 }] } } };
  assert.deepEqual(coverRects(target, { clients, monitors: [], layers }), [{ x: 3400, y: 0, w: 400, h: 200 }]);
});

// ------------------------------------------------------------ overlay source: the layer window's shape

test('PointerLayer.qml: one Overlay layer per screen, maslow-hands-pointer, no focus, empty mask', () => {
  const src = readFileSync(join(PLUGIN, 'PointerLayer.qml'), 'utf8');
  assert.match(src, /Variants\s*\{[^}]*model:\s*Quickshell\.screens/s);
  assert.match(src, /WlrLayershell\.namespace:\s*"maslow-hands-pointer"/);
  assert.match(src, /WlrLayershell\.layer:\s*WlrLayer\.Overlay/);
  assert.match(src, /WlrLayershell\.keyboardFocus:\s*WlrKeyboardFocus\.None/);
  assert.match(src, /exclusionMode:\s*ExclusionMode\.Ignore/);
  assert.match(src, /mask:\s*Region\s*\{\s*\}/, 'an empty Region: no input at all');
  assert.equal((src.match(/\bRegion\b/g) || []).length, 1, 'no other region anywhere in the layer');
  assert.doesNotMatch(src, /MouseArea|TapHandler|PointHandler|DragHandler|Keys\./, 'nothing that takes input');
  assert.match(src, /visible:\s*!pointerLayer\.ui\.shot/, 'marks hide for the screenshot');

  const svc = readFileSync(join(PLUGIN, 'Service.qml'), 'utf8');
  assert.doesNotMatch(svc, /\bFingertip\s*\{/, 'the main window no longer draws the Drop');
  assert.doesNotMatch(svc, /\bPressMark\b/, 'nor the press marks');
  assert.match(svc, /PointerLayer\s*\{/);
  assert.match(svc, /WlrLayershell\.namespace:\s*"maslow-hands"/, 'the main window keeps its namespace');
});
