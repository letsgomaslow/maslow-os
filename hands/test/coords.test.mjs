import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toScreen, rectToScreen, frameOffset } from '../lib/cdp/coords.mjs';

// NYC panel: 540x960 logical, monitor scale 2, DPR 2 at 100 % zoom.
const WIN = { at: [0, 0], size: [540, 960] };
const app = { iw: 540, ih: 960, ow: 540, oh: 960, dpr: 2, vx: 0, vy: 0, vs: 1 };

test('coords: 100 % zoom app window, no title bar: css == logical', () => {
  assert.deepEqual(toScreen({ x: 213, y: 618 }, app, WIN), { x: 213, y: 618 });
  assert.deepEqual(frameOffset(app, WIN), { zoom: 1, offX: 0, offY: 0 });
});

test('coords: browser window with a title bar / tab strip offset', () => {
  const m = { ...app, ih: 880 }; // 80 px of Chrome chrome above the content
  assert.equal(frameOffset(m, WIN).offY, 80);
  assert.deepEqual(toScreen({ x: 10, y: 10 }, m, WIN), { x: 10, y: 90 });
});

test('coords: window position is added', () => {
  assert.deepEqual(toScreen({ x: 5, y: 5 }, app, { at: [100, 200], size: [540, 960] }), { x: 105, y: 205 });
});

test('coords: page zoom 1.25 (dpr 2.5 on scale 2)', () => {
  const m = { iw: 432, ih: 768, ow: 540, oh: 960, dpr: 2.5, vx: 0, vy: 0, vs: 1 };
  const f = frameOffset(m, WIN);
  assert.equal(f.zoom, 1.25);
  assert.equal(f.offY, 0);
  assert.deepEqual(toScreen({ x: 100, y: 100 }, m, WIN), { x: 125, y: 125 });
});

test('coords: visitor pinch at 1.5 with the visual viewport panned', () => {
  const m = { ...app, vs: 1.5, vx: 100, vy: 200 };
  assert.deepEqual(toScreen({ x: 150, y: 300 }, m, WIN), { x: 75, y: 150 });
  assert.deepEqual(rectToScreen({ x: 150, y: 300, w: 40, h: 20 }, m, WIN), { x: 75, y: 150, w: 60, h: 30 });
});

test('coords: unreliable outer size falls back to the Hyprland window size', () => {
  const m = { iw: 540, ih: 900, ow: 0, oh: 0, dpr: 2 };
  assert.equal(frameOffset(m, WIN).offY, 60);
  assert.deepEqual(toScreen({ x: 0, y: 0 }, m, WIN), { x: 0, y: 60 });
});
