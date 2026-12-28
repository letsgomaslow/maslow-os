// Lane B: route choice, image policy and the click check
// (lib/perceive/{routes,policy,crop-check}.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createRouteRegistry, PIXEL_COVERAGE_EXPR, actionableCount, atspiBoxCount } from '../lib/perceive/routes.mjs';
import {
  imagesAllowed, estimateImageTokens, clampMaxEdge, devShotDir, MAX_EDGE_DEFAULT, MAX_IMAGE_BYTES,
} from '../lib/perceive/policy.mjs';
import { cropCheck, cropLabel, CROP_PROMPT } from '../lib/perceive/crop-check.mjs';

// ---------------------------------------------------------------- coverage expression

function runCoverage(els, { W = 1000, H = 800 } = {}) {
  const ctx = {
    innerWidth: W,
    innerHeight: H,
    document: { querySelectorAll: () => els },
    getComputedStyle: (el) => ({ visibility: el.hidden ? 'hidden' : 'visible', display: 'block', opacity: el.opacity ?? '1' }),
  };
  return vm.runInNewContext(PIXEL_COVERAGE_EXPR, ctx);
}
const el = (tagName, left, top, width, height, extra = {}) => ({
  tagName, ...extra, getBoundingClientRect: () => ({ left, top, width, height, right: left + width, bottom: top + height }),
});

test('PIXEL_COVERAGE_EXPR: union share of canvas/svg/iframe, icons and hidden layers ignored', () => {
  assert.equal(runCoverage([]), 0);
  assert.equal(runCoverage([el('CANVAS', 0, 0, 1000, 800)]), 1);
  assert.equal(runCoverage([el('CANVAS', 0, 0, 500, 800)]), 0.5);
  // two stacked canvases over the same half count once
  assert.equal(runCoverage([el('CANVAS', 0, 0, 500, 800), el('CANVAS', 0, 0, 500, 800)]), 0.5);
  // icons (< 48 px) and nested svg are skipped, hidden ones too
  assert.equal(runCoverage([el('svg', 0, 0, 24, 24), el('svg', 0, 0, 1000, 800, { ownerSVGElement: {} }), el('IFRAME', 0, 0, 1000, 800, { hidden: true })]), 0);
  // a layer partly off screen is clipped
  assert.equal(runCoverage([el('IFRAME', -500, 0, 1000, 800)]), 0.5);
  assert.equal(runCoverage([], { W: 0, H: 0 }), 0);
});

// ---------------------------------------------------------------- routes

const many = (n, role = 'button') => ({ elements: Array.from({ length: n }, (_, i) => [i + 1, role, `b${i}`, {}]) });

test('choose(): Chrome stays text only on an ordinary page', () => {
  const r = createRouteRegistry();
  const c = r.choose({ route: 'cdp', appId: 'web:https://example.com' }, { snapshot: many(12), coverage: 0.1, imagesOk: true });
  assert.deepEqual(c, { route: 'dom', withImage: false, blind: false, why: ['text only'] });
});

test('choose(): canvas coverage, few elements and look each add an image', () => {
  const r = createRouteRegistry();
  const t = { route: 'cdp', appId: 'web:https://tldraw.com' };
  assert.deepEqual(r.choose(t, { snapshot: many(12), coverage: 0.3, imagesOk: true }).why, ['canvas 30%']);
  assert.equal(r.choose(t, { snapshot: many(12), coverage: 0.29, imagesOk: true }).withImage, false);
  assert.deepEqual(r.choose(t, { snapshot: many(4), coverage: 0, imagesOk: true }).why, ['few elements (4)']);
  // headings and rows are not actionable
  assert.equal(r.choose(t, { snapshot: many(9, 'heading'), coverage: 0, imagesOk: true }).withImage, true);
  assert.deepEqual(r.choose(t, { snapshot: many(12), coverage: 0, lookRequested: true, imagesOk: { ok: true } }).why, ['look']);
  // no coverage figure: the snapshot's canvas flag stands in
  assert.equal(r.choose(t, { snapshot: { ...many(12), canvas: true }, imagesOk: true }).withImage, true);
});

test('choose(): never an image when images are not allowed, and says why', () => {
  const r = createRouteRegistry();
  const c = r.choose({ route: 'cdp' }, { snapshot: many(2), coverage: 0.9, imagesOk: { ok: false, reason: 'erp_target' } });
  assert.equal(c.withImage, false);
  assert.equal(c.blind, false, 'DOM structure is still there');
  assert.equal(c.why.at(-1), 'no image: erp_target');
});

test('choose(): desktop uses AT-SPI when rich, pixels when missing or poor', () => {
  const r = createRouteRegistry();
  const t = { route: 'desktop', appId: 'cls:org.gnome.TextEditor' };
  const rich = { ok: true, nodes: Array.from({ length: 6 }, (_, i) => ({ n: i, rect: { x: 0, y: 0, w: 5, h: 5 } })) };
  assert.deepEqual(r.choose(t, { atspi: rich, imagesOk: true }), { route: 'atspi', withImage: false, blind: false, why: ['text only'] });
  const poor = { ok: true, nodes: [{ n: 1, rect: { x: 0, y: 0, w: 5, h: 5 } }, { n: 2, rect: { x: 0, y: 0, w: 0, h: 5 } }] };
  assert.deepEqual(r.choose(t, { atspi: poor, imagesOk: true }), { route: 'atspi', withImage: true, blind: false, why: ['few atspi nodes (1)'] });
  assert.deepEqual(r.choose(t, { atspi: null, imagesOk: true }), { route: 'pixels', withImage: true, blind: false, why: ['no atspi'] });
  const blind = r.choose(t, { atspi: { ok: false }, imagesOk: false });
  assert.equal(blind.route, 'pixels');
  assert.equal(blind.blind, true);
  assert.equal(atspiBoxCount(poor), 1);
  assert.equal(actionableCount(many(3)), 3);
});

test('registry: adapters by matches(), appIds or an appId map; a throwing matcher is ignored', () => {
  const excalidraw = { id: 'excalidraw', matches: (t) => t.appId === 'web:https://excalidraw.com' };
  const canva = { id: 'canva', appIds: ['web:https://www.canva.com'] };
  const broken = { id: 'broken', matches: () => { throw new Error('boom'); } };
  const r = createRouteRegistry({ adapters: [broken, excalidraw, canva] });
  assert.equal(r.adapterFor({ appId: 'web:https://excalidraw.com' }), excalidraw);
  assert.equal(r.adapterFor({ appId: 'web:https://www.canva.com' }), canva);
  assert.equal(r.adapterFor({ appId: 'web:https://tldraw.com' }), null);
  assert.equal(r.adapterFor(null), null);
  const c = r.choose({ route: 'cdp', appId: 'web:https://excalidraw.com' }, { snapshot: many(3), coverage: 0.9, imagesOk: true });
  assert.equal(c.adapter, excalidraw);
  assert.deepEqual(c.why, ['adapter excalidraw', 'canvas 90%', 'few elements (3)']);
  const byMap = createRouteRegistry({ adapters: { 'cls:org.inkscape.Inkscape': { id: 'inkscape' } } });
  assert.equal(byMap.adapterFor({ appId: 'cls:org.inkscape.Inkscape' }).id, 'inkscape');
});

// ---------------------------------------------------------------- image policy

test('imagesAllowed: floor tiers per brain', () => {
  const ok = { ok: true };
  const row = (name, dataTier) => ({ name, model: 'm', dataTier });
  // Claude API: paid tier, images always supported
  assert.deepEqual(imagesAllowed({ brainRow: row('claude-api', 'paid'), audience: 'public' }), ok);
  assert.deepEqual(imagesAllowed({ brainRow: row('claude-api', 'unknown'), audience: 'public' }), { ok: false, reason: 'tier' });
  assert.deepEqual(imagesAllowed({ brainRow: row('claude-api', 'free'), audience: 'staff', tainted: true }), { ok: false, reason: 'tainted_tier' });
  // OpenRouter / OpenAI: only with a vision model (check() caches caps)
  assert.deepEqual(imagesAllowed({ brainRow: row('openrouter', 'paid'), audience: 'public' }), { ok: false, reason: 'no_vision' });
  assert.deepEqual(imagesAllowed({ brainRow: row('openrouter', 'paid'), providerCaps: { images: true }, audience: 'public' }), ok);
  assert.deepEqual(imagesAllowed({ brainRow: row('openai-api', 'paid'), providerCaps: { images: false } }), { ok: false, reason: 'no_vision' });
  assert.deepEqual(imagesAllowed({ brainRow: row('openai-api', 'free'), providerCaps: { images: true } }), { ok: false, reason: 'tier' });
  // Gemini never
  assert.deepEqual(imagesAllowed({ brainRow: row('gemini', 'paid'), providerCaps: { images: true }, audience: 'staff' }), { ok: false, reason: 'free_tier' });
  // Subscriptions: staff only, and only once the CLI is shown to pass MCP images
  assert.deepEqual(imagesAllowed({ brainRow: row('claude-code'), providerCaps: { images: true }, audience: 'public' }), { ok: false, reason: 'not_staff' });
  assert.deepEqual(imagesAllowed({ brainRow: row('codex'), audience: 'staff' }), { ok: false, reason: 'no_vision' });
  assert.deepEqual(imagesAllowed({ brainRow: row('claude-code'), providerCaps: { images: true }, audience: 'staff', tainted: true }), ok);
  // owner 2026-12-26: a desktop's own person, same as staff
  assert.deepEqual(imagesAllowed({ brainRow: row('claude-code'), providerCaps: { images: true }, audience: 'owner' }), ok);
  assert.deepEqual(imagesAllowed({ brainRow: row('codex'), audience: 'owner' }), { ok: false, reason: 'no_vision' });
  assert.deepEqual(imagesAllowed({ brainRow: row('claude-code'), providerCaps: { images: true }, audience: 'owner', erpTarget: true }), { ok: false, reason: 'erp_target' });
  // ERP never leaves the machine, whatever the brain
  assert.deepEqual(imagesAllowed({ brainRow: row('claude-api', 'paid'), erpTarget: true }), { ok: false, reason: 'erp_target' });
  assert.deepEqual(imagesAllowed({ brainRow: null }), { ok: false, reason: 'no_brain' });
  assert.deepEqual(imagesAllowed({ brainRow: row('nope', 'paid') }), { ok: false, reason: 'no_brain' });
  assert.deepEqual(imagesAllowed(), { ok: false, reason: 'no_brain' });
  // the scripted test brain replays locally
  assert.deepEqual(imagesAllowed({ brainRow: row('scripted') }), ok);
});

test('estimateImageTokens, clampMaxEdge and constants', () => {
  assert.equal(estimateImageTokens(1280, 720), 1229);
  assert.equal(estimateImageTokens(0, 10), 0);
  assert.equal(MAX_EDGE_DEFAULT, 1280);
  assert.equal(MAX_IMAGE_BYTES, 1_500_000);
  assert.equal(clampMaxEdge(undefined), 1280);
  assert.equal(clampMaxEdge(100), 768);
  assert.equal(clampMaxEdge(4000), 1568);
  assert.equal(clampMaxEdge('1000'), 1000);
});

test('devShotDir: dev engines only, absolute, never under ~/.config or a repo', () => {
  const home = '/home/u';
  const env = (d) => ({ HOME: home, HANDS_DEV_SHOTS: d });
  assert.equal(devShotDir({ env: env('/home/u/shots'), dev: true }), '/home/u/shots');
  assert.equal(devShotDir({ env: env('/home/u/shots'), dev: false }), null);
  assert.equal(devShotDir({ env: env('shots'), dev: true }), null);
  assert.equal(devShotDir({ env: env('/home/u/.config/kiosk/x'), dev: true }), null);
  assert.equal(devShotDir({ env: env('/home/u/.config'), dev: true }), null);
  assert.equal(devShotDir({ env: env('/home/u/.configs'), dev: true }), '/home/u/.configs');
  assert.equal(devShotDir({ env: env('/srv/repo/tmp'), dev: true, repoRoots: ['/srv/repo'] }), null);
  assert.equal(devShotDir({ env: env('/home/u/a/../.config/x'), dev: true }), null);
  assert.equal(devShotDir({ env: {}, dev: true }), null);
});

// ---------------------------------------------------------------- crop check

const CROP = { mime: 'image/png', data: 'iVBORw0KGgo=', w: 192, h: 96 };

test('cropCheck: fixed prompt, image only, label classified', async () => {
  const seen = [];
  const ask = async (item, prompt) => {
    seen.push([item, prompt]);
    return '"Publish"\n';
  };
  assert.deepEqual(await cropCheck({ crop: CROP, ask }), { label: 'Publish', category: 'outboundSend' });
  assert.deepEqual(seen, [[CROP, CROP_PROMPT]]);
  assert.deepEqual(await cropCheck({ crop: CROP, ask: async () => 'NONE' }), { label: null, category: null });
  assert.deepEqual(await cropCheck({ crop: CROP, ask: async () => 'Rectangle' }), { label: 'Rectangle', category: null });
  assert.deepEqual(await cropCheck({ crop: CROP, ask: async () => 'Delete page' }), { label: 'Delete page', category: 'permanentDeletion' });
});

test('cropCheck: unverified when it cannot run, fails or times out', async () => {
  const none = { label: null, category: null, unverified: true };
  assert.deepEqual(await cropCheck({ crop: null, ask: async () => 'x' }), none);
  assert.deepEqual(await cropCheck({ crop: CROP }), none);
  assert.deepEqual(await cropCheck({ crop: CROP, ask: async () => { throw new Error('429'); } }), none);
  let aborted = false;
  const slow = (item, p, { signal }) => new Promise((res) => {
    signal.addEventListener('abort', () => (aborted = true));
    setTimeout(() => res('Pay now'), 200).unref();
  });
  assert.deepEqual(await cropCheck({ crop: CROP, ask: slow, timeoutMs: 20 }), none);
  assert.equal(aborted, true);
});

test('cropLabel cleans replies', () => {
  assert.equal(cropLabel('  \n"Send"  \nmore'), 'Send');
  assert.equal(cropLabel('none'), null);
  assert.equal(cropLabel('None.'), null);
  assert.equal(cropLabel(''), null);
  assert.equal(cropLabel(42), null);
  assert.equal(cropLabel('x'.repeat(200)).length, 60);
});
