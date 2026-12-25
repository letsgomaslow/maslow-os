// cdp/act.mjs pixel-route methods (WAVE1 §3.2) against a fake CDP session.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { setup, ActError, MAX_INSERT_CHARS, DRAG_STEP_PX } from '../lib/cdp/act.mjs';

const MOCK = 'http://127.0.0.1:8765';

function emitter() {
  const listeners = new Map();
  return {
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev).delete(fn);
    },
    emit(ev, p) {
      for (const fn of listeners.get(ev) ?? []) fn(p);
    },
  };
}

/**
 * A recording fake session. `hit` is what getNodeForLocation returns,
 * `info` what the hit-info function returns, `focus` the focused-field kind.
 */
function fake({ hit = 700, info = { role: 'canvas', name: '', href: null, target: null, fileInput: false, tag: 'canvas' }, focus = 'editable', clock } = {}) {
  const calls = [];
  const cEm = emitter();
  const sEm = emitter();
  const client = { send: () => Promise.resolve({}), on: cEm.on };
  const session = {
    targetId: 'T1',
    client,
    on: sEm.on,
    send(method, params = {}) {
      calls.push({ method, params, t: clock?.now() });
      switch (method) {
        case 'DOM.getNodeForLocation': return hit === null ? Promise.reject(new Error('No node found at given location')) : Promise.resolve({ backendNodeId: hit });
        case 'Page.getFrameTree': return Promise.resolve({ frameTree: { frame: { id: 'F1', loaderId: 'L1' } } });
        case 'Page.createIsolatedWorld': return Promise.resolve({ executionContextId: 77 });
        case 'DOM.resolveNode': return Promise.resolve({ object: { objectId: `obj-${params.backendNodeId}` } });
        case 'Runtime.callFunctionOn':
          return Promise.resolve({ result: { value: params.functionDeclaration.includes('hands:hit') ? info : true } });
        case 'Runtime.evaluate':
          return Promise.resolve({ result: { value: params.expression.includes('hands:focus') ? focus : null } });
        default: return Promise.resolve({});
      }
    },
  };
  return { session, calls };
}

const RULES = {
  ctx: {
    mode: 'do', settings: { allowedSites: [{ origin: MOCK, label: 'mock' }] },
    appRules: { startUrl: `${MOCK}/odoo`, denyPaths: ['/odoo/settings*'] },
    tainted: false, pinnedOrigin: MOCK, erp: false,
  },
};

const mouse = (calls) => calls.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params);
const inputs = (calls) => calls.filter((c) => c.method.startsWith('Input.'));
const noSleep = async () => {};

test('hitTest: node, role, name, link and file input facts; nothing there is null', async () => {
  const f = fake({ info: { role: 'button', name: 'Share', href: null, target: null, fileInput: false, tag: 'button' } });
  const a = await setup(f.session);
  assert.deepEqual(await a.hitTest(10.4, 20.6), { backendNodeId: 700, role: 'button', name: 'Share', href: null, target: null, fileInput: false, tag: 'button' });
  const loc = f.calls.find((c) => c.method === 'DOM.getNodeForLocation').params;
  assert.deepEqual(loc, { x: 10, y: 21, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false });
  assert.ok(f.calls.some((c) => c.method === 'Runtime.releaseObjectGroup'));
  assert.equal(inputs(f.calls).length, 0, 'hitTest sends no input');
  const g = fake({ hit: null });
  const b = await setup(g.session);
  assert.equal(await b.hitTest(1, 1), null);
  await assert.rejects(b.hitTest(NaN, 1), (e) => e instanceof ActError && e.code === 'INVALID_REQUEST');
});

test('clickAt: mouseMoved then press/release with button and clickCount, inside a dispatch window', async () => {
  let t = 1000;
  const clock = { now: () => t++ };
  const f = fake({ clock });
  const a = await setup(f.session, { clock });
  const r = await a.clickAt(120.2, 340.7, { viewport: { w: 540, h: 960 } });
  assert.deepEqual({ x: r.x, y: r.y }, { x: 120, y: 341 });
  assert.equal(r.hit.role, 'canvas');
  assert.deepEqual(mouse(f.calls), [
    { type: 'mouseMoved', x: 120, y: 341, button: 'none', buttons: 0 },
    { type: 'mousePressed', x: 120, y: 341, button: 'left', buttons: 1, clickCount: 1 },
    { type: 'mouseReleased', x: 120, y: 341, button: 'left', buttons: 0, clickCount: 1 },
  ]);
  const [w] = a.dispatchWindows();
  for (const c of inputs(f.calls)) assert.ok(c.t >= w[0] && c.t <= w[1], 'every input inside the window');
  const hitAt = f.calls.findIndex((c) => c.method === 'DOM.getNodeForLocation');
  assert.ok(hitAt < f.calls.findIndex((c) => c.method === 'Input.dispatchMouseEvent'), 'hit test before any press');
  assert.ok(a.isOwnInput(w[0]));
});

test('clickAt: double right click; bad args and off-page points refused with no input', async () => {
  const f = fake();
  const a = await setup(f.session);
  await a.clickAt(5, 5, { button: 'right', count: 2 });
  assert.deepEqual(mouse(f.calls).slice(1).map((m) => [m.type, m.button, m.buttons, m.clickCount]), [
    ['mousePressed', 'right', 2, 1], ['mouseReleased', 'right', 0, 1],
    ['mousePressed', 'right', 2, 2], ['mouseReleased', 'right', 0, 2],
  ]);
  const g = fake();
  const b = await setup(g.session);
  await assert.rejects(b.clickAt(5, 5, { button: 'back' }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(b.clickAt(5, 5, { count: 3 }), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(b.clickAt(Infinity, 5), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(b.clickAt(-1, 5), (e) => e.code === 'NO_TARGET');
  await assert.rejects(b.clickAt(540, 5, { viewport: { w: 540, h: 960 } }), (e) => e.code === 'NO_TARGET');
  assert.equal(inputs(g.calls).length, 0);
  assert.equal(b.dispatchWindows().length, 0);
});

test('clickAt: a file input (or its label) is refused before any input', async () => {
  const f = fake({ info: { role: 'button', name: 'Upload', href: null, target: null, fileInput: true, tag: 'label' } });
  const a = await setup(f.session);
  await assert.rejects(a.clickAt(10, 10), (e) => e.code === 'NOT_ALLOWED' && /file input/.test(e.message));
  await assert.rejects(a.dragPath([[10, 10], [50, 50]], { }), (e) => e.code === 'NOT_ALLOWED');
  assert.equal(inputs(f.calls).length, 0);
});

test('clickAt: links follow the link rules; without rules every link is refused', async () => {
  const link = (href, target = null) => ({ role: 'link', name: 'x', href, target, fileInput: false, tag: 'a' });
  // an allowed same-site link
  const ok = fake({ info: link('/odoo/customers') });
  const a = await setup(ok.session);
  await a.clickAt(10, 10, { rules: RULES, url: `${MOCK}/odoo/sales` });
  assert.equal(mouse(ok.calls).length, 3);
  // off the allowlist, a denied path, a new tab, no rules
  for (const [href, target, rules] of [['https://evil.example/', null, RULES], ['/odoo/settings/users', null, RULES], ['/odoo/x', '_blank', RULES], ['/odoo/customers', null, undefined]]) {
    const f = fake({ info: link(href, target) });
    const b = await setup(f.session);
    await assert.rejects(b.clickAt(10, 10, { rules, url: `${MOCK}/odoo/sales` }), (e) => e.code === 'NOT_ALLOWED', href);
    assert.equal(inputs(f.calls).length, 0, href);
  }
  // inert hrefs (#, javascript:void(0)) are buttons in disguise: allowed without rules
  const inert = fake({ info: link('#') });
  const c = await setup(inert.session);
  await c.clickAt(10, 10);
  assert.equal(mouse(inert.calls).length, 3);
});

test('dragPath: press, interpolated moves with buttons:1 at 8 ms steps, release at the end', async () => {
  const sleeps = [];
  const f = fake();
  const a = await setup(f.session, { sleep: async (ms) => { sleeps.push(ms); } });
  const end = await a.dragPath([[10, 10], { x: 70, y: 10 }, [70, 34]]);
  assert.deepEqual({ x: end.x, y: end.y }, { x: 70, y: 34 });
  const m = mouse(f.calls);
  assert.deepEqual(m[0], { type: 'mouseMoved', x: 10, y: 10, button: 'none', buttons: 0 });
  assert.deepEqual(m[1], { type: 'mousePressed', x: 10, y: 10, button: 'left', buttons: 1, clickCount: 1 });
  const moves = m.slice(2, -1);
  assert.equal(moves.length, Math.ceil(60 / DRAG_STEP_PX) + Math.ceil(24 / DRAG_STEP_PX));
  assert.ok(moves.every((x) => x.type === 'mouseMoved' && x.buttons === 1 && x.button === 'left'));
  assert.deepEqual(moves.at(-1), { type: 'mouseMoved', x: 70, y: 34, button: 'left', buttons: 1 });
  assert.deepEqual(m.at(-1), { type: 'mouseReleased', x: 70, y: 34, button: 'left', buttons: 0, clickCount: 1 });
  assert.deepEqual([...new Set(sleeps)], [8]);
  assert.equal(a.dispatchWindows().length, 1, 'one dispatch window for the whole drag');
});

test('dragPath: the button is released even when a move fails; limits', async () => {
  const f = fake();
  let n = 0;
  const orig = f.session.send;
  f.session.send = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1 && ++n === 2) return Promise.reject(new Error('target closed'));
    return orig(method, params);
  };
  const a = await setup(f.session, { sleep: noSleep });
  await assert.rejects(a.dragPath([[0, 0], [100, 0]]), /target closed/);
  assert.equal(mouse(f.calls).at(-1).type, 'mouseReleased');
  await assert.rejects(a.dragPath([[0, 0]]), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(a.dragPath(Array.from({ length: 51 }, (_, i) => [i, i])), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(a.dragPath([[0, 0], [0, 99999]], { viewport: { w: 540, h: 960 } }), (e) => e.code === 'NO_TARGET');
  await assert.rejects(a.dragPath([[0, 0], [9000, 0], [0, 0]]), (e) => e.code === 'INVALID_REQUEST' && /too long/.test(e.message));
});

test('keyCombo: modifiers held around the key, super refused', async () => {
  const f = fake();
  const a = await setup(f.session);
  const r = await a.keyCombo('ctrl+shift+z');
  assert.equal(r.combo, 'ctrl+shift+z');
  const keys = f.calls.filter((c) => c.method === 'Input.dispatchKeyEvent').map((c) => [c.params.type, c.params.key, c.params.modifiers]);
  assert.deepEqual(keys, [['rawKeyDown', 'Control', 2], ['rawKeyDown', 'Shift', 10], ['rawKeyDown', 'Z', 10], ['keyUp', 'Z', 10], ['keyUp', 'Shift', 2], ['keyUp', 'Control', 0]]);
  await assert.rejects(a.keyCombo('super+l'), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(a.keyCombo('ctrl+Print'), (e) => e.code === 'INVALID_REQUEST');
  assert.equal(a.dispatchWindows().length, 1);
});

test('insertText: only into a focused text field; password and foreign frames refused', async () => {
  const f = fake({ focus: 'editable' });
  const a = await setup(f.session);
  assert.deepEqual(await a.insertText('Quote to invoice'), { chars: 16 });
  const ev = f.calls.find((c) => c.method === 'Runtime.evaluate').params;
  assert.equal(ev.contextId, 77, 'checked in Hands’ isolated world');
  assert.deepEqual(f.calls.find((c) => c.method === 'Input.insertText').params, { text: 'Quote to invoice' });
  for (const [focus, re] of [['password', /password/], ['opaque', /frame/], ['none', /no text field/]]) {
    const g = fake({ focus });
    const b = await setup(g.session);
    await assert.rejects(b.insertText('x'), (e) => e.code === 'NOT_ALLOWED' && re.test(e.message), focus);
    assert.equal(inputs(g.calls).length, 0);
  }
  for (const bad of ['', 'two\nlines', 'x'.repeat(MAX_INSERT_CHARS + 1), 'rtl' + String.fromCharCode(0x202e), 5]) {
    await assert.rejects(a.insertText(bad), (e) => e.code === 'INVALID_REQUEST');
  }
});

test('scrollAt: a wheel at the point, deltas clamped; zero refused', async () => {
  const f = fake();
  const a = await setup(f.session);
  await a.scrollAt(100, 200, 0, 300);
  await a.scrollAt(100, 200, -50000, 0);
  assert.deepEqual(mouse(f.calls), [
    { type: 'mouseWheel', x: 100, y: 200, deltaX: 0, deltaY: 300 },
    { type: 'mouseWheel', x: 100, y: 200, deltaX: -3000, deltaY: 0 },
  ]);
  await assert.rejects(a.scrollAt(1, 1, 0, 0), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(a.scrollAt(1, 1, NaN, 1), (e) => e.code === 'INVALID_REQUEST');
  await assert.rejects(a.scrollAt(1, 2000, 0, 1, { viewport: { w: 540, h: 960 } }), (e) => e.code === 'NO_TARGET');
  assert.equal(a.dispatchWindows().length, 2);
});
