// Lane B: capture (lib/perceive/capture.mjs) with a fake CDP session and a
// fake execFile. Nothing here talks to Chrome, grim or the compositor.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  captureChrome, captureWindow, toSpace, fromSpace, cropAround, grimArgs, windowRefusal, saveDevShot,
} from '../lib/perceive/capture.mjs';
import { decodePng, encodePng, makeImg, MARK_COLORS } from '../lib/perceive/image.mjs';
import { marksFromDom, marksFromAtspi } from '../lib/perceive/som.mjs';
import { screenshot } from '../lib/cdp/snapshot.mjs';

const ERP = ['https://erp.infinitegrp.com', 'http://127.0.0.1:8765'];
const px = (img, x, y) => Array.from(img.data.subarray((y * img.w + x) * 4, (y * img.w + x) * 4 + 4));

/** A minimal JPEG: SOI, APP0, SOF0 with the size, padding to `bytes`, EOI. */
function fakeJpeg(w, h, bytes = 2000) {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, bytes - head.length - 2), 0x55), Buffer.from([0xff, 0xd9])]);
}

/** Opaque test pixels: light grey with a dark band, so redact/marks are visible. */
function page(w, h) {
  const img = makeImg(w, h, [230, 230, 230, 255]);
  for (let y = 0; y < Math.min(h, 20); y++) for (let x = 0; x < w; x++) img.data.set([20, 40, 80, 255], (y * w + x) * 4);
  return img;
}

function ppm(img) {
  const head = Buffer.from(`P6\n${img.w} ${img.h}\n255\n`);
  const body = Buffer.alloc(img.w * img.h * 3);
  for (let i = 0; i < img.w * img.h; i++) body.set(img.data.subarray(i * 4, i * 4 + 3), i * 3);
  return Buffer.concat([head, body]);
}

/** Fake CDP session at a device pixel ratio; captures are sized like Chrome's. */
function fakeChrome({ dpr = 2, live = 'https://excalidraw.com', jpegBytes = 2000, noisy = false } = {}) {
  const shots = [];
  const session = {
    shots,
    live,
    send: async (method, p = {}) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method === 'Runtime.evaluate') return { result: { value: session.live } };
      if (method === 'Page.captureScreenshot') {
        shots.push(p);
        const w = Math.round(p.clip.width * p.clip.scale * dpr);
        const h = Math.round(p.clip.height * p.clip.scale * dpr);
        if (p.format === 'jpeg') return { data: fakeJpeg(w, h, typeof jpegBytes === 'function' ? jpegBytes(w, h) : jpegBytes).toString('base64') };
        const img = page(w, h);
        if (noisy) {
          let r = 0x2545f491;
          for (let i = 0; i < img.data.length; i++) {
            if ((i & 3) === 3) continue;
            r ^= r << 13; r ^= r >>> 17; r ^= r << 5;
            img.data[i] = r & 0xff;
          }
        }
        return { data: encodePng(img).toString('base64') };
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  return session;
}

// ---------------------------------------------------------------- Chrome

test('captureChrome JPEG path: q70, viewport clip, scale divided by the DPR; coordinates map to CSS', async () => {
  const s = fakeChrome({ dpr: 2 });
  const shot = await captureChrome(s, { origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 540, h: 960, dpr: 2 }, maxEdge: 1280 });
  assert.equal(s.shots.length, 1);
  assert.deepEqual(s.shots[0], { format: 'jpeg', quality: 70, captureBeyondViewport: false, clip: { x: 0, y: 0, width: 540, height: 960, scale: 0.5 } });
  assert.equal(shot.mime, 'image/jpeg');
  assert.deepEqual([shot.w, shot.h, shot.space, shot.sx, shot.sy], [540, 960, 'css', 1, 1]);
  assert.deepEqual(shot.origin, { x: 0, y: 0 });
  assert.equal(shot.bytes, Buffer.from(shot.data, 'base64').length);
  assert.equal(Object.hasOwn(shot, 'img'), false, 'a JPEG shot carries no pixels');
  assert.equal(cropAround(shot, shot.img, { x: 10, y: 10 }), null);

  // a wide desktop viewport is scaled to the long edge
  const s2 = fakeChrome({ dpr: 1 });
  const wide = await captureChrome(s2, { origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 1920, h: 1080, dpr: 1 }, maxEdge: 1280 });
  assert.deepEqual([wide.w, wide.h], [1280, 720]);
  assert.deepEqual(toSpace(wide, { x: 640, y: 360 }), { x: 960, y: 540 });
  assert.deepEqual(fromSpace(wide, { x: 960, y: 540 }), { x: 640, y: 360 });
});

test('captureChrome aims again when the DPR guess was wrong, and shrinks to the byte budget', async () => {
  const s = fakeChrome({ dpr: 2 });
  const shot = await captureChrome(s, { origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 1280, h: 800 }, maxEdge: 1280 });
  assert.equal(s.shots.length, 2, 'first capture came back at 2x');
  assert.ok(Math.max(shot.w, shot.h) <= 1280 * 1.02, `${shot.w}x${shot.h}`);
  assert.ok(Math.abs(shot.sx - 1280 / shot.w) < 1e-3);

  const s2 = fakeChrome({ dpr: 1, jpegBytes: (w) => (w > 750 ? 2_000_000 : 50_000) });
  const small = await captureChrome(s2, { origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 1280, h: 800, dpr: 1 } });
  assert.ok(small.w <= 750 && small.bytes === 50_000, `${small.w} ${small.bytes}`);
  assert.deepEqual(s2.shots.map((p) => p.clip.scale), [1, 0.75, 0.5625]);

  const s3 = fakeChrome({ dpr: 1, jpegBytes: 2_000_000 });
  await assert.rejects(captureChrome(s3, { origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 1280, h: 800, dpr: 1 } }),
    (e) => e.code === 'IMAGE_REFUSED' && e.reason === 'too_large');
});

test('captureChrome refuses ERP origins before any CDP call, and a raced navigation', async () => {
  const s = fakeChrome();
  await assert.rejects(captureChrome(s, { origin: 'https://erp.infinitegrp.com', erpOrigins: ERP, viewport: { w: 540, h: 960 } }),
    (e) => e.code === 'IMAGE_REFUSED' && e.reason === 'erp_origin');
  await assert.rejects(captureChrome(s, { origin: 'https://excalidraw.com', viewport: { w: 540, h: 960 } }),
    (e) => e.code === 'IMAGE_REFUSED' && e.reason === 'origin', 'erpOrigins is required');
  await assert.rejects(captureChrome(s, { origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 0, h: 960 } }),
    (e) => e.code === 'IMAGE_REFUSED' && e.reason === 'no_viewport');
  assert.equal(s.shots.length, 0);
  s.live = 'https://erp.infinitegrp.com';
  await assert.rejects(captureChrome(s, { origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 540, h: 960 } }),
    (e) => e.code === 'IMAGE_REFUSED' && e.reason === 'origin');
  assert.equal(s.shots.length, 0);
});

test('captureChrome PNG path: marks drawn for the final geometry, password rects blacked out, pixels kept unmarked', async () => {
  const s = fakeChrome({ dpr: 2 });
  const snap = {
    viewport: { w: 540, h: 960 },
    elements: [[1, 'button', 'Share', {}], [2, 'textbox', 'Password', { value: '[redacted]' }], [3, 'heading', 'Title', {}]],
    _index: new Map([
      [1, { rect: { x: 100, y: 100, w: 80, h: 30 }, attrs: { tag: 'button' } }],
      [2, { rect: { x: 100, y: 300, w: 200, h: 40 }, attrs: { tag: 'input', type: 'password' } }],
      [3, { rect: { x: 0, y: 0, w: 540, h: 20 }, attrs: { tag: 'h1' } }],
    ]),
  };
  const geoms = [];
  const shot = await captureChrome(s, {
    origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 540, h: 960, dpr: 2 }, maxEdge: 768,
    marks: (g) => {
      geoms.push(g);
      return marksFromDom(snap, g);
    },
    redact: [snap._index.get(2).rect],
  });
  assert.equal(s.shots[0].format, 'png');
  assert.equal(s.shots[0].quality, undefined);
  assert.equal(s.shots[0].clip.scale, 0.4); // 768/960 = 0.8 image px per CSS px, over DPR 2
  assert.equal(shot.mime, 'image/png');
  assert.deepEqual([shot.w, shot.h], [432, 768]);
  assert.deepEqual(geoms, [{ clip: { x: 0, y: 0, w: 540, h: 960 }, scale: 0.8, w: 432, h: 768 }]);
  assert.deepEqual(shot.marks.map((m) => m.n), [1, 2], 'headings are not marked');
  assert.deepEqual(shot.marks[0], { n: 1, x: 80, y: 80, w: 64, h: 24, role: 'button', name: 'Share' });
  const img = decodePng(Buffer.from(shot.data, 'base64'));
  assert.deepEqual(px(img, 80, 90), [...MARK_COLORS[1], 255], 'outline of mark 1');
  assert.deepEqual(px(img, 100, 92), [230, 230, 230, 255], 'inside mark 1 untouched');
  assert.deepEqual(px(img, 160, 256), [0, 0, 0, 255], 'password box is black');
  assert.deepEqual(px(shot.img, 80, 90), [230, 230, 230, 255], 'kept pixels have no marks');
  assert.deepEqual(px(shot.img, 160, 256), [0, 0, 0, 255], 'kept pixels are redacted too');
  assert.equal(JSON.stringify(shot).includes('"img"'), false, 'pixels never serialise');
  assert.deepEqual(toSpace(shot, { x: 112, y: 92 }), { x: 140, y: 115 });

  // an empty mark list draws the plain grid
  const g = await captureChrome(fakeChrome({ dpr: 1 }), { origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 300, h: 250, dpr: 1 }, marks: [] });
  const gi = decodePng(Buffer.from(g.data, 'base64'));
  assert.deepEqual(px(gi, 100, 249), [40, 40, 40, 255], 'edge tick');
  assert.deepEqual(g.marks, []);
});

test('captureChrome PNG byte budget: shrinks by 0.75 and redraws marks each time', async () => {
  const s = fakeChrome({ dpr: 1, noisy: true });
  const geoms = [];
  const shot = await captureChrome(s, {
    origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 1000, h: 600, dpr: 1 }, maxEdge: 1000,
    marks: (g) => (geoms.push(g.w), [{ n: 1, x: 10, y: 10, w: 20, h: 20 }]), maxBytes: 600_000,
  });
  assert.ok(geoms.length >= 2, `retries ${geoms}`);
  assert.equal(geoms[1], 750);
  assert.ok(shot.bytes <= 600_000);
  assert.equal(shot.w, geoms.at(-1));
  assert.ok(Math.abs(shot.sx - 1000 / shot.w) < 1e-3);
});

test('captureChrome through the real screenshot(): signature compatible, old defaults unchanged', async () => {
  const s = fakeChrome({ dpr: 1 });
  assert.equal(typeof await screenshot(s, { origin: 'https://excalidraw.com', erpOrigins: ERP, viewport: { w: 540, h: 960 } }), 'string');
  assert.deepEqual(s.shots[0], { format: 'jpeg', quality: 60, captureBeyondViewport: false, clip: { x: 0, y: 0, width: 540, height: 960, scale: 0.5 } });
  await screenshot(s, { origin: 'https://excalidraw.com', erpOrigins: ERP, format: 'png', scale: 1, clip: { x: 10, y: 20, w: 192, h: 96 } });
  assert.deepEqual(s.shots[1], { format: 'png', captureBeyondViewport: false, clip: { x: 10, y: 20, width: 192, height: 96, scale: 1 } });
  await assert.rejects(screenshot(s, { origin: 'https://excalidraw.com', erpOrigins: ERP, format: 'webp' }));
});

// ---------------------------------------------------------------- desktop

function fakeGrim({ fail = false, log = [] } = {}) {
  const calls = [];
  const execFile = async (file, args, opts) => {
    calls.push({ file, args, opts });
    log.push('grim');
    if (fail) throw new Error('grim failed');
    const g = args[args.indexOf('-g') + 1].match(/^(-?\d+),(-?\d+) (\d+)x(\d+)$/);
    const s = Number(args[args.indexOf('-s') + 1]);
    const w = Math.round(Number(g[3]) * s);
    const h = Math.round(Number(g[4]) * s);
    const t = args[args.indexOf('-t') + 1];
    return { stdout: t === 'ppm' ? ppm(page(w, h)) : fakeJpeg(w, h) };
  };
  return { execFile, calls };
}

const TARGET = { cls: 'org.gnome.TextEditor', title: 'notes.txt', rect: { x: 100, y: 50, w: 800, h: 600 } };
const REFUSE = { erpTitles: ['Odoo', 'Infinite ERP', 'erp.infinitegrp.com'], denyTitles: ['secret'], denyClasses: ['kitty', 'pinentry*', 'org.keepassxc.KeePassXC'] };

test('captureWindow: exact grim argv (no shell, stdout), PPM decoded, layout coordinates', async () => {
  const log = [];
  const g = fakeGrim({ log });
  const shot = await captureWindow(TARGET, {
    maxEdge: 1280, refuse: REFUSE, execFile: g.execFile,
    hideOverlay: async () => {
      log.push('hide');
      return async () => log.push('show');
    },
  });
  assert.equal(g.calls.length, 1);
  assert.equal(g.calls[0].file, 'grim');
  assert.deepEqual(g.calls[0].args, ['-g', '100,50 800x600', '-s', '1.6', '-t', 'ppm', '-']);
  assert.equal(g.calls[0].opts.encoding, 'buffer');
  assert.equal(g.calls[0].opts.shell, undefined);
  assert.deepEqual(log, ['hide', 'grim', 'show']);
  assert.deepEqual([shot.mime, shot.w, shot.h, shot.space], ['image/png', 1280, 960, 'layout']);
  assert.deepEqual(shot.origin, { x: 100, y: 50 });
  assert.equal(shot.sx, 0.625);
  assert.deepEqual(toSpace(shot, { x: 640, y: 480 }), { x: 500, y: 350 });
  assert.ok(shot.img, 'pixels kept for the click check');
  const crop = cropAround(shot, shot.img, { x: 640, y: 480 });
  assert.deepEqual([crop.mime, crop.w, crop.h], ['image/png', 192, 96]);

  // JPEG when no pixels are needed
  const j = fakeGrim();
  const js = await captureWindow({ ...TARGET, rect: { x: -1920, y: -200, w: 1920.4, h: 1080 } }, { refuse: REFUSE, execFile: j.execFile, keepPixels: false, maxEdge: 1280 });
  assert.deepEqual(j.calls[0].args, ['-g', '-1920,-200 1920x1080', '-s', '0.6667', '-t', 'jpeg', '-q', '70', '-']);
  assert.equal(js.mime, 'image/jpeg');
  assert.deepEqual(toSpace(js, { x: 0, y: 0 }), { x: -1920, y: -200 });
  assert.deepEqual(grimArgs({ x: 0, y: 0, w: 10, h: 10 }, 2, 'ppm'), ['-g', '0,0 10x10', '-s', '2', '-t', 'ppm', '-']);
});

test('captureWindow: small windows are captured at most at scale 2', async () => {
  const g = fakeGrim();
  const shot = await captureWindow({ ...TARGET, rect: { x: 0, y: 0, w: 300, h: 200 } }, { execFile: g.execFile });
  assert.equal(g.calls[0].args[3], '2');
  assert.deepEqual([shot.w, shot.h, shot.sx], [600, 400, 0.5]);
});

test('captureWindow refusals: deny class (glob), ERP and deny titles, password with text; grim never runs', async () => {
  const g = fakeGrim();
  const cases = [
    [{ ...TARGET, cls: 'kitty' }, {}, 'deny_class'],
    [{ ...TARGET, cls: 'pinentry-qt' }, {}, 'deny_class'],
    [{ ...TARGET, cls: 'ORG.KEEPASSXC.KEEPASSXC' }, {}, 'deny_class'],
    [{ ...TARGET, cls: 'chromium', title: 'Quotations - Odoo - Chromium' }, {}, 'erp_title'],
    [{ ...TARGET, title: 'https://erp.infinitegrp.com/odoo' }, {}, 'erp_title'],
    [{ ...TARGET, title: 'My SECRET plans' }, {}, 'deny_title'],
    [TARGET, { password: true }, 'password'],
    [{ ...TARGET, rect: { x: 0, y: 0, w: 0, h: 10 } }, {}, 'no_rect'],
    [null, {}, 'no_target'],
  ];
  for (const [t, extra, reason] of cases) {
    await assert.rejects(captureWindow(t, { refuse: { ...REFUSE, ...extra }, execFile: g.execFile }),
      (e) => e.code === 'IMAGE_REFUSED' && e.reason === reason, reason);
  }
  assert.equal(g.calls.length, 0);
  assert.equal(windowRefusal(TARGET, REFUSE), null);
  assert.equal(windowRefusal({ ...TARGET, cls: 'kitty-ish' }, REFUSE), null, 'exact class match without a glob');
});

test('captureWindow: overlay restored when grim fails; redact and AT-SPI marks in layout px', async () => {
  const log = [];
  const bad = fakeGrim({ fail: true, log });
  await assert.rejects(captureWindow(TARGET, { execFile: bad.execFile, hideOverlay: () => (log.push('hide'), () => log.push('show')) }), /grim failed/);
  assert.deepEqual(log, ['hide', 'grim', 'show']);

  const g = fakeGrim();
  const nodes = [
    { n: 1, role: 'push button', name: 'Save', states: ['showing', 'visible'], rect: { x: 200, y: 150, w: 100, h: 40 } },
    { n: 2, role: 'password text', name: 'hunter2?', states: ['showing', 'visible'], rect: { x: 500, y: 400, w: 200, h: 30 } },
    { n: 3, role: 'push button', name: 'Hidden', states: ['visible'], rect: { x: 300, y: 300, w: 50, h: 50 } },
    { n: 4, role: 'panel', name: '', states: ['showing', 'visible'], rect: { x: 100, y: 50, w: 800, h: 600 } },
  ];
  const shot = await captureWindow(TARGET, {
    execFile: g.execFile, maxEdge: 800, marks: (geom) => marksFromAtspi(nodes, geom), redact: [nodes[1].rect],
  });
  assert.deepEqual([shot.w, shot.h], [800, 600]);
  assert.deepEqual(shot.marks.map((m) => [m.n, m.x, m.y, m.w, m.h, m.name]), [[1, 100, 100, 100, 40, 'Save'], [2, 400, 350, 200, 30, '']]);
  const img = decodePng(Buffer.from(shot.data, 'base64'));
  assert.deepEqual(px(shot.img, 500, 365), [0, 0, 0, 255]);
  assert.deepEqual(px(img, 100, 120), [...MARK_COLORS[1], 255]);
});

/** grim -T <id>: the window's own buffer at `bufScale` px per layout px, nothing composited over it. */
function fakeToplevelGrim({ rect, bufScale = 2, fail = false, size = null } = {}) {
  const calls = [];
  const execFile = async (file, args, opts) => {
    calls.push({ file, args, opts });
    if (args[0] === '-T') {
      if (fail) throw new Error('cannot find toplevel');
      const [w, h] = size ?? [rect.w * bufScale, rect.h * bufScale];
      return { stdout: ppm(page(w, h)) };
    }
    const g = args[args.indexOf('-g') + 1].match(/^(-?\d+),(-?\d+) (\d+)x(\d+)$/);
    const s = Number(args[args.indexOf('-s') + 1]);
    const t = args[args.indexOf('-t') + 1];
    const w = Math.round(Number(g[3]) * s);
    const h = Math.round(Number(g[4]) * s);
    return { stdout: t === 'ppm' ? ppm(page(w, h)) : fakeJpeg(w, h) };
  };
  return { execFile, calls };
}

test('captureWindow by toplevel: grim -T, no overlay hide, covers not applied, redact applied, layout coordinates', async () => {
  const log = [];
  const g = fakeToplevelGrim({ rect: TARGET.rect });
  const cover = { x: 100, y: 50, w: 800, h: 600 }; // a full-screen shell layer over the whole window
  const pw = { x: 500, y: 400, w: 200, h: 30 };
  const shot = await captureWindow({ ...TARGET, toplevel: '180004de' }, {
    maxEdge: 1280, refuse: REFUSE, execFile: g.execFile, covers: [cover], redact: [pw], keepPixels: false,
    hideOverlay: async () => (log.push('hide'), async () => log.push('show')),
  });
  assert.equal(g.calls.length, 1);
  assert.deepEqual(g.calls[0].args, ['-T', '180004de', '-t', 'ppm', '-']);
  assert.deepEqual(log, [], 'the overlay is not over a toplevel capture');
  assert.deepEqual([shot.mime, shot.w, shot.h, shot.space], ['image/png', 1280, 960, 'layout']);
  assert.deepEqual(toSpace(shot, { x: 640, y: 480 }), { x: 500, y: 350 });
  assert.deepEqual(px(shot.img, 100, 300), [230, 230, 230, 255], 'the cover is not blacked out');
  assert.deepEqual(px(shot.img, 700, 580), [0, 0, 0, 255], 'the password box is');
});

test('captureWindow by toplevel falls back to the screen capture, with covers, when grim -T fails or the size is not the window', async () => {
  const cover = { x: 100, y: 50, w: 400, h: 600 };
  for (const g of [fakeToplevelGrim({ rect: TARGET.rect, fail: true }), fakeToplevelGrim({ rect: TARGET.rect, size: [900, 300] })]) {
    const shot = await captureWindow({ ...TARGET, toplevel: 'abc' }, { maxEdge: 1280, execFile: g.execFile, covers: [cover] });
    assert.equal(g.calls.length, 2);
    assert.deepEqual(g.calls[1].args, ['-g', '100,50 800x600', '-s', '1.6', '-t', 'ppm', '-']);
    assert.deepEqual(px(shot.img, 100, 300), [0, 0, 0, 255], 'covers blacked out on the screen capture');
    assert.deepEqual(px(shot.img, 1000, 300), [230, 230, 230, 255]);
  }
  // no handle, or one that is not hex: never -T
  for (const toplevel of [undefined, '', '-o eDP-1', 'x'.repeat(40)]) {
    const g = fakeToplevelGrim({ rect: TARGET.rect });
    await captureWindow({ ...TARGET, toplevel }, { execFile: g.execFile });
    assert.equal(g.calls.length, 1);
    assert.equal(g.calls[0].args[0], '-g');
  }
});

// ---------------------------------------------------------------- crops and dev shots

test('cropAround: centred, clamped at the edges, mapped when pixels differ in size, null off-image', () => {
  const img = makeImg(400, 300, [255, 255, 255, 255]);
  img.data.set([1, 2, 3, 255], (5 * 400 + 5) * 4);
  const shot = { w: 400, h: 300, origin: { x: 0, y: 0 }, sx: 1, sy: 1 };
  const c = cropAround(shot, img, { x: 2, y: 2 });
  const ci = decodePng(Buffer.from(c.data, 'base64'));
  assert.deepEqual([ci.w, ci.h], [192, 96]);
  assert.deepEqual(px(ci, 5, 5), [1, 2, 3, 255], 'clamped to the top-left corner');
  assert.equal(cropAround(shot, img, { x: 400, y: 10 }), null);
  assert.equal(cropAround(shot, null, { x: 10, y: 10 }), null);
  const tiny = cropAround({ ...shot, w: 50, h: 40 }, makeImg(50, 40), { x: 25, y: 20 });
  assert.deepEqual([tiny.w, tiny.h], [50, 40]);
  // a Shot reported at half the pixel size maps its points onto the pixels
  const half = cropAround({ ...shot, w: 200, h: 150 }, img, { x: 3, y: 3 });
  assert.deepEqual(px(decodePng(Buffer.from(half.data, 'base64')), 5, 5), [1, 2, 3, 255]);
});

test('saveDevShot writes only with a dir, 0600, never the pixels field', async () => {
  const writes = [];
  const writeFile = async (f, buf, o) => writes.push([f, buf.length, o.mode]);
  const shot = { mime: 'image/png', data: Buffer.from('abc').toString('base64') };
  assert.equal(await saveDevShot(shot, null, { writeFile }), null);
  const f = await saveDevShot(shot, '/tmp/x', { writeFile, now: () => 42, tag: 'run/1' });
  assert.equal(f, '/tmp/x/42-run1.png');
  assert.deepEqual(writes, [['/tmp/x/42-run1.png', 3, 0o600]]);
});
