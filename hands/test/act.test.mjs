import { test } from 'node:test';
import assert from 'node:assert/strict';

import { setup, scrollPoint, revealShift, KEY_DEFS, ActError, SCROLL_DELTA } from '../lib/cdp/act.mjs';
import { KEY_NAMES } from '../lib/protocol.mjs';

const MOCK = 'http://127.0.0.1:8765';
const BTN = 501;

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

/** A recording fake session. `hit` is what getNodeForLocation returns; `containsResult` the shadow-safe contains check. */
function fake({ hit = BTN, containsResult = false, editable = true, multiline = true, quads = [[90, 190, 110, 190, 110, 210, 90, 210]], history, frames = [] } = {}) {
  const calls = [];
  const clientCalls = [];
  const cEm = emitter();
  const sEm = emitter();
  const client = {
    send(method, params = {}) {
      clientCalls.push({ method, params });
      return Promise.resolve({});
    },
    on: cEm.on,
  };
  const session = {
    targetId: 'T1',
    client,
    on: sEm.on,
    send(method, params = {}) {
      calls.push({ method, params });
      switch (method) {
        case 'DOM.getContentQuads': return Promise.resolve({ quads });
        case 'DOM.getNodeForLocation': return Promise.resolve({ backendNodeId: hit });
        case 'Page.getFrameTree': return Promise.resolve({ frameTree: { frame: { id: 'F1', loaderId: 'L1' }, childFrames: frames.map((id) => ({ frame: { id, loaderId: `L-${id}` } })) } });
        case 'Page.createIsolatedWorld': return Promise.resolve({ executionContextId: params.frameId === 'F1' ? 77 : 88 });
        case 'DOM.resolveNode': return Promise.resolve({ object: { objectId: `obj-${params.backendNodeId}` } });
        case 'Runtime.callFunctionOn': {
          const fd = params.functionDeclaration;
          return Promise.resolve({ result: { value: fd.includes('hit') ? containsResult : fd.includes('hands:editable') ? editable
            : fd.includes('hands:multiline') ? multiline : true } });
        }
        case 'Page.getNavigationHistory': return Promise.resolve(history ?? { currentIndex: 0, entries: [{ id: 1, url: `${MOCK}/odoo` }] });
        default: return Promise.resolve({});
      }
    },
  };
  return { session, calls, clientCalls, emitClient: cEm.emit, emitSession: sEm.emit };
}

function snap(extra = {}) {
  return {
    url: `${MOCK}/odoo/sales`,
    origin: MOCK,
    viewport: { w: 540, h: 960, scrollY: 0, moreBelow: false },
    elements: [[1, 'button', 'Save', {}], [2, 'link', 'Customers', {}], [3, 'link', 'Elsewhere', {}], [4, 'link', 'New tab', {}], [5, 'textbox', 'Name', {}], [6, 'link', 'JS', {}]],
    _index: new Map([
      [1, { backendNodeId: BTN, rect: { x: 90, y: 190, w: 20, h: 20 }, attrs: { tag: 'button' } }],
      [2, { backendNodeId: 502, rect: { x: 0, y: 0, w: 10, h: 10 }, attrs: { tag: 'a', href: '/odoo/customers' } }],
      [3, { backendNodeId: 503, rect: { x: 0, y: 0, w: 10, h: 10 }, attrs: { tag: 'a', href: 'https://example.com/' } }],
      [4, { backendNodeId: 504, rect: { x: 0, y: 0, w: 10, h: 10 }, attrs: { tag: 'a', href: '/odoo/x', target: '_blank' } }],
      [5, { backendNodeId: BTN, rect: { x: 90, y: 190, w: 20, h: 20 }, attrs: { tag: 'input', type: 'text' } }],
      [6, { backendNodeId: 506, rect: { x: 0, y: 0, w: 10, h: 10 }, attrs: { tag: 'a', href: 'javascript:alert(1)' } }],
    ]),
    frame: { targetId: 'T1', sessionId: 'S1', metrics: {} },
    ...extra,
  };
}

const RULES = {
  ctx: {
    mode: 'do', settings: { allowedSites: [{ origin: MOCK, label: 'mock' }] },
    appRules: { startUrl: `${MOCK}/odoo`, denyPaths: ['/web/session/logout', '/odoo/settings*'] },
    tainted: false, pinnedOrigin: MOCK, erp: true,
  },
};

const inputs = (calls) => calls.filter((c) => c.method.startsWith('Input.'));

test('setup intercepts file choosers, denies downloads, discovers targets', async () => {
  const f = fake();
  await setup(f.session);
  assert.deepEqual(f.calls.find((c) => c.method === 'Page.setInterceptFileChooserDialog').params, { enabled: true });
  assert.deepEqual(f.clientCalls.find((c) => c.method === 'Browser.setDownloadBehavior').params, { behavior: 'deny' });
  assert.ok(f.clientCalls.some((c) => c.method === 'Target.setDiscoverTargets' && c.params.discover === true));
});

test('R2#15: downloads stay denied for the whole Do run; no browser client means no actor', async () => {
  const f = fake();
  const a = await setup(f.session);
  // denied before any input can happen, and nothing turns it back on until close()
  const deny = f.clientCalls.findIndex((c) => c.method === 'Browser.setDownloadBehavior');
  assert.equal(f.clientCalls[deny].params.behavior, 'deny');
  await a.press(1, snap()).catch(() => {});
  assert.equal(f.clientCalls.filter((c) => c.method === 'Browser.setDownloadBehavior').length, 1);
  await a.close();
  assert.equal(f.clientCalls.filter((c) => c.method === 'Browser.setDownloadBehavior').at(-1).params.behavior, 'default');

  const g = fake();
  await assert.rejects(setup({ targetId: 'T1', send: g.session.send, on: g.session.on }), (e) => e.code === 'NOT_ALLOWED');
  assert.equal(g.calls.length, 0, 'nothing is set up on the page without the deny');
});

test('click: scroll into view, quad centre, hit check, then mouse move/press/release', async () => {
  const f = fake();
  const a = await setup(f.session);
  const p = await a.click(1, snap());
  assert.deepEqual(p, { x: 100, y: 200 });
  const seq = f.calls.map((c) => c.method).filter((m) => m.startsWith('DOM.') || m.startsWith('Input.'));
  assert.deepEqual(seq, ['DOM.scrollIntoViewIfNeeded', 'DOM.getContentQuads', 'DOM.getNodeForLocation',
    'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']);
  assert.deepEqual(inputs(f.calls).map((c) => c.params.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.equal(inputs(f.calls)[1].params.button, 'left');
});

test('click on a covered element fails COVERED and sends no input', async () => {
  const f = fake({ hit: 999, containsResult: false });
  const a = await setup(f.session);
  await assert.rejects(a.click(1, snap()), (e) => e instanceof ActError && e.code === 'COVERED');
  assert.equal(inputs(f.calls).length, 0);
});

test('a hit on a descendant counts as the target', async () => {
  const f = fake({ hit: 999, containsResult: true });
  const a = await setup(f.session);
  await a.click(1, snap());
  assert.equal(inputs(f.calls).length, 3);
  // contains runs in Hands' isolated world, not the page's
  assert.ok(f.calls.some((c) => c.method === 'DOM.resolveNode' && c.params.executionContextId === 77));
});

test('element off screen or unknown fails NO_TARGET', async () => {
  const a = await setup(fake({ quads: [[900, 2000, 910, 2000, 910, 2010, 900, 2010]] }).session);
  await assert.rejects(a.click(1, snap()), { code: 'NO_TARGET' });
  await assert.rejects(a.click(42, snap()), { code: 'NO_TARGET' });
});

test('tap uses touch events', async () => {
  const f = fake();
  const a = await setup(f.session, { pointer: 'touch' });
  await a.press(1, snap());
  assert.deepEqual(inputs(f.calls).map((c) => [c.method, c.params.type]), [
    ['Input.dispatchTouchEvent', 'touchStart'], ['Input.dispatchTouchEvent', 'touchEnd']]);
});

test('key: only KEY_NAMES; Enter carries \\r', async () => {
  assert.deepEqual(Object.keys(KEY_DEFS).sort(), [...KEY_NAMES].sort());
  const f = fake();
  const a = await setup(f.session);
  await a.key('Enter');
  const [down, up] = inputs(f.calls);
  assert.equal(down.params.type, 'keyDown');
  assert.equal(down.params.text, '\r');
  assert.equal(down.params.windowsVirtualKeyCode, 13);
  assert.equal(up.params.type, 'keyUp');
  for (const bad of ['Delete', 'F5', 'a', 'constructor', '__proto__', undefined]) {
    await assert.rejects(a.key(bad), { code: 'INVALID_REQUEST' });
  }
  assert.equal(inputs(f.calls).length, 2);
});

test('type: focus, select existing text, one insertText', async () => {
  const f = fake();
  const a = await setup(f.session);
  await a.type(5, 'Acme', snap());
  const ins = f.calls.filter((c) => c.method === 'Input.insertText');
  assert.deepEqual(ins.map((c) => c.params.text), ['Acme']);
  const sel = f.calls.findIndex((c) => c.method === 'Runtime.callFunctionOn' && c.params.functionDeclaration.includes('select'));
  assert.ok(sel !== -1 && sel < f.calls.findIndex((c) => c.method === 'Input.insertText'));
  await assert.rejects(a.type(5, 'x'.repeat(5000), snap()), { code: 'INVALID_REQUEST' });
  // focused with DOM.focus, never a pointer press (a press on a non-field would click it)
  assert.equal(inputs(f.calls).filter((c) => c.method !== 'Input.insertText').length, 0);
  assert.ok(f.calls.some((c) => c.method === 'DOM.focus'));
});

test('type into something that is not a text field fails NOT_ALLOWED and sends no input', async () => {
  const f = fake({ editable: false });
  const a = await setup(f.session);
  await assert.rejects(a.type(1, 'x', snap()), { code: 'NOT_ALLOWED' });
  assert.equal(inputs(f.calls).length, 0);
  assert.ok(!f.calls.some((c) => c.method === 'DOM.focus'));
});

test('the hit test matches a real click: pointer-events:none is not ignored', async () => {
  const f = fake();
  const a = await setup(f.session);
  await a.click(1, snap());
  assert.equal(f.calls.find((c) => c.method === 'DOM.getNodeForLocation').params.ignorePointerEventsNone, false);
});

test('a pointerdown reported while the input command is still in flight is own input', async () => {
  let t = 1000;
  const f = fake();
  const a = await setup(f.session, { clock: { now: () => t } });
  let during = null;
  const send = f.session.send;
  f.session.send = (method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
      t += 5000; // far past any slack: only an open window covers it
      during = a.isOwnInput(t, 0);
    }
    return send(method, params);
  };
  await a.click(1, snap());
  assert.equal(during, true);
  t += 5000;
  assert.equal(a.isOwnInput(t, 250), false, 'closed after dispatch');
});

test('scroll: one wheel step at a point clear of avoid rects', async () => {
  const f = fake();
  const a = await setup(f.session);
  await a.scroll('down', { snapshot: snap(), avoid: [{ x: 0, y: 400, w: 540, h: 560 }] });
  const [w] = inputs(f.calls);
  assert.equal(w.params.type, 'mouseWheel');
  assert.equal(w.params.deltaY, SCROLL_DELTA);
  assert.ok(w.params.y < 400);
  await a.scroll('up', { snapshot: snap() });
  assert.equal(inputs(f.calls)[1].params.deltaY, -SCROLL_DELTA);
  await assert.rejects(a.scroll('left'), { code: 'INVALID_REQUEST' });
  assert.equal(scrollPoint({ w: 100, h: 100 }, [{ x: 0, y: 0, w: 100, h: 100 }]), null);
});

test('follow: on-list link navigates to its resolved href', async () => {
  const f = fake();
  const a = await setup(f.session);
  await a.follow(2, snap(), RULES);
  const nav = f.calls.filter((c) => c.method === 'Page.navigate');
  assert.deepEqual(nav.map((c) => c.params.url), [`${MOCK}/odoo/customers`]);
  await a.follow('start', snap(), RULES);
  assert.equal(f.calls.filter((c) => c.method === 'Page.navigate')[1].params.url, `${MOCK}/odoo`);
});

test('follow refuses off-list, new-tab, javascript: and missing rules, with no Page.navigate', async () => {
  const f = fake();
  const a = await setup(f.session);
  for (const i of [3, 4, 6]) await assert.rejects(a.follow(i, snap(), RULES), { code: 'NOT_ALLOWED' });
  await assert.rejects(a.follow(2, snap()), { code: 'NOT_ALLOWED' });
  await assert.rejects(a.follow(1, snap(), RULES), { code: 'NOT_ALLOWED' }); // a button, not a link
  const denied = snap();
  denied._index.get(2).attrs.href = '/web/session/logout';
  await assert.rejects(a.follow(2, denied, RULES), { code: 'NOT_ALLOWED' });
  assert.equal(f.calls.filter((c) => c.method === 'Page.navigate').length, 0);
});

test('back: previous entry, checked like a link', async () => {
  const f = fake({ history: { currentIndex: 1, entries: [{ id: 7, url: `${MOCK}/odoo` }, { id: 8, url: `${MOCK}/odoo/sales` }] } });
  const a = await setup(f.session);
  await a.follow('back', snap(), RULES);
  assert.deepEqual(f.calls.find((c) => c.method === 'Page.navigateToHistoryEntry').params, { entryId: 7 });

  const g = fake({ history: { currentIndex: 1, entries: [{ id: 7, url: 'https://example.com/' }, { id: 8, url: `${MOCK}/odoo` }] } });
  const b = await setup(g.session);
  await assert.rejects(b.back(RULES), { code: 'NOT_ALLOWED' });
  assert.equal(g.calls.filter((c) => c.method === 'Page.navigateToHistoryEntry').length, 0);
  await assert.rejects((await setup(fake().session)).back(RULES), { code: 'NO_TARGET' });
});

test('file chooser ends the run; dialogs are dismissed, never accepted', async () => {
  const f = fake();
  const ends = [];
  const dialogs = [];
  await setup(f.session, { onEnd: (c) => ends.push(c), onDialog: (d) => dialogs.push(d) });
  f.emitSession('Page.fileChooserOpened', { mode: 'selectSingle' });
  f.emitSession('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete?' });
  assert.deepEqual(ends, ['BLOCKED_FILE_CHOOSER']);
  assert.deepEqual(dialogs, [{ type: 'confirm' }]);
  assert.deepEqual(f.calls.find((c) => c.method === 'Page.handleJavaScriptDialog').params, { accept: false });
});

test('a target opened by the pinned one during an act window is closed: NEW_TARGET', async () => {
  const f = fake();
  const ends = [];
  const a = await setup(f.session, { onEnd: (c) => ends.push(c) });
  f.emitClient('Target.targetCreated', { targetInfo: { targetId: 'T9', openerId: 'T1', type: 'page' } });
  assert.deepEqual(ends, [], 'outside an act window the visitor may open tabs');
  await a.click(1, snap());
  f.emitClient('Target.targetCreated', { targetInfo: { targetId: 'T8', openerId: 'OTHER', type: 'page' } });
  f.emitClient('Target.targetCreated', { targetInfo: { targetId: 'T9', openerId: 'T1', type: 'page' } });
  assert.deepEqual(ends, ['NEW_TARGET']);
  assert.deepEqual(f.clientCalls.filter((c) => c.method === 'Target.closeTarget').map((c) => c.params.targetId), ['T9']);
  a.endAct();
  f.emitClient('Target.targetCreated', { targetInfo: { targetId: 'T10', openerId: 'T1', type: 'page' } });
  assert.equal(ends.length, 1);
  // a noopener popup has no openerId: during a window it is closed too
  await a.click(1, snap());
  const b = a; // the window stays open until endAct
  f.emitClient('Target.targetCreated', { targetInfo: { targetId: 'T11', type: 'page' } });
  f.emitClient('Target.targetCreated', { targetInfo: { targetId: 'W1', type: 'service_worker' } });
  assert.deepEqual(ends, ['NEW_TARGET', 'NEW_TARGET']);
  assert.ok(f.clientCalls.some((c) => c.method === 'Target.closeTarget' && c.params.targetId === 'T11'));
  b.endAct();
});

test('every input call records its dispatch window', async () => {
  let t = 1000;
  const f = fake();
  const a = await setup(f.session, { clock: { now: () => (t += 10) } });
  await a.click(1, snap());
  await a.key('Tab');
  const w = a.dispatchWindows();
  assert.equal(w.length, 2);
  assert.ok(w[0][0] < w[0][1] && w[0][1] <= w[1][0]);
  assert.equal(a.isOwnInput(w[1][0] + 1, 0), true);
  assert.equal(a.isOwnInput(w[1][1] + 1000, 250), false);
});

test('close restores downloads and stops listening', async () => {
  const f = fake();
  const ends = [];
  const a = await setup(f.session, { onEnd: (c) => ends.push(c) });
  await a.close();
  assert.ok(f.clientCalls.some((c) => c.method === 'Browser.setDownloadBehavior' && c.params.behavior === 'default'));
  f.emitSession('Page.fileChooserOpened', {});
  assert.deepEqual(ends, []);
});

// ux.md §3: Do scrolls a target clear of the overlay's reserved rects (bar/card, orb).
const BAR = { x: 16, y: 408, w: 508, h: 264 };
const ORB = { x: 412, y: 309, w: 120, h: 120 };

test('revealShift: nothing to do when the centre is clear', () => {
  assert.equal(revealShift({ x: 10, y: 100, w: 96, h: 40 }, [BAR, ORB]), null);
  assert.equal(revealShift(null, [BAR]), null);
});

test('revealShift: a target under the bar moves to the nearest free y in the band', () => {
  const r = { x: 200, y: 600, w: 96, h: 40 }; // centre y 620
  const plan = revealShift(r, [BAR, ORB], [260, 560]);
  assert.ok(plan);
  assert.ok(plan.y >= 260 && plan.y < 408, `centre lands above the card, got ${plan.y}`);
  assert.equal(plan.dy, 620 - plan.y);
  // under the orb: x matters, it moves out of the orb rect
  const o = revealShift({ x: 440, y: 340, w: 40, h: 40 }, [BAR, ORB], [260, 560]);
  assert.ok(o && (o.y < 309 || o.y >= 429) && o.y < 408);
  // nowhere free in the band: stays put
  assert.equal(revealShift(r, [{ x: 0, y: 0, w: 540, h: 960 }], [260, 560]), null);
});

test('reveal: scrolls the nearest scroller by the CSS distance, sends no input', async () => {
  // the element sits at CSS y 600-640; after the scroll the fake reports it at 340-380
  let scrolled = false;
  const f = fake({ quads: [[200, 600, 296, 600, 296, 640, 200, 640]] });
  const send = f.session.send;
  f.session.send = (method, params = {}) => {
    if (method === 'DOM.getContentQuads' && scrolled) {
      f.calls.push({ method, params });
      return Promise.resolve({ quads: [[200, 340, 296, 340, 296, 380, 200, 380]] });
    }
    if (method === 'Runtime.callFunctionOn' && params.functionDeclaration.includes('hands:reveal')) scrolled = true;
    return send(method, params);
  };
  const actor = await setup(f.session, {});
  const toScreen = (r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }); // 1 CSS px = 1 panel px
  const r = await actor.reveal(1, snap(), { toScreen, avoid: [BAR, ORB], band: [260, 560] });
  const call = f.calls.find((c) => c.method === 'Runtime.callFunctionOn' && c.params.functionDeclaration.includes('hands:reveal'));
  assert.ok(call, 'scrolled through the page');
  const dy = call.params.arguments[0].value;
  assert.ok(dy > 0 && dy <= 620 - 260, `scrolled content up by ${dy}`);
  assert.deepEqual(r, { x: 200, y: 340, w: 96, h: 40 }, 'the fresh rect after scrolling');
  assert.ok(!f.calls.some((c) => c.method.startsWith('Input.')), 'no input');
});

test('reveal: a clear target is left where it is', async () => {
  const f = fake();
  const actor = await setup(f.session, {});
  const r = await actor.reveal(1, snap(), { toScreen: (x) => x, avoid: [BAR, ORB] });
  assert.deepEqual(r, { x: 90, y: 190, w: 20, h: 20 });
  assert.ok(!f.calls.some((c) => c.method === 'Runtime.callFunctionOn'), 'no scroll');
});

// ---------------------------------------------------------------- wave 3 (WAVE3 §1.2–§1.4)

test('type: multi-line text goes in as insertText per line with Shift+Enter between, never a bare Enter', async () => {
  const f = fake();
  const a = await setup(f.session);
  await a.type(5, 'Hi Sam,\r\n\nThanks for the call.\nBest', snap());
  const seq = inputs(f.calls).map((c) => (c.method === 'Input.insertText' ? `text:${c.params.text}`
    : `${c.params.type}:${c.params.key}:${c.params.modifiers}`));
  assert.deepEqual(seq, [
    'text:Hi Sam,',
    'keyDown:Enter:8', 'keyUp:Enter:8',
    'keyDown:Enter:8', 'keyUp:Enter:8',
    'text:Thanks for the call.',
    'keyDown:Enter:8', 'keyUp:Enter:8',
    'text:Best',
  ]);
  assert.ok(inputs(f.calls).filter((c) => c.method === 'Input.dispatchKeyEvent').every((c) => c.params.modifiers === 8), 'Shift is held for every Enter');
  await a.type(5, 'x'.repeat(3000) + '\ny', snap());
  await assert.rejects(a.type(5, 'x'.repeat(4000) + '\ny', snap()), { code: 'INVALID_REQUEST' });
  await assert.rejects(a.type(5, 'x'.repeat(2001), snap()), { code: 'INVALID_REQUEST' }, 'one line keeps its old cap');
});

test('type: line breaks into a one-line field are refused before any input', async () => {
  const f = fake({ multiline: false });
  const a = await setup(f.session);
  await assert.rejects(a.type(5, 'a\nb', snap()), (e) => e.code === 'NOT_ALLOWED' && /one line/.test(e.message));
  assert.equal(inputs(f.calls).length, 0);
  assert.ok(!f.calls.some((c) => c.method === 'DOM.focus'));
  const before = f.calls.length;
  await a.type(5, 'one line', snap());
  assert.ok(!f.calls.slice(before).some((c) => c.method === 'Runtime.callFunctionOn' && c.params.functionDeclaration.includes('hands:multiline')),
    'a single line never asks');
});

test('frame elements are resolved in an isolated world of their own frame', async () => {
  const f = fake({ frames: ['FR1'] });
  const a = await setup(f.session);
  const s = snap();
  s._index.set(7, { backendNodeId: 707, rect: { x: 90, y: 190, w: 20, h: 20 }, attrs: { tag: 'textarea' }, frameId: 'FR1' });
  f.session.send = ((orig) => (m, p) => (m === 'DOM.getNodeForLocation' ? Promise.resolve({ backendNodeId: 707 }) : orig(m, p)))(f.session.send);
  await a.type(7, 'in the frame', s);
  const worlds = f.calls.filter((c) => c.method === 'Page.createIsolatedWorld').map((c) => c.params.frameId);
  assert.deepEqual(worlds, ['FR1']);
  assert.ok(f.calls.filter((c) => c.method === 'DOM.resolveNode').every((c) => c.params.executionContextId === 88));
  // a frame that is gone: NO_TARGET, no input
  const g = fake();
  const b = await setup(g.session);
  await assert.rejects(b.type(7, 'x', s), { code: 'NO_TARGET' });
  assert.equal(inputs(g.calls).length, 0);
});

test('openSite: an allowed site is loaded in an act window; off-list, tainted and deny paths are refused', async () => {
  const f = fake();
  const a = await setup(f.session);
  const rules = { ctx: { ...RULES.ctx, settings: { allowedSites: [{ origin: MOCK, label: 'mock' }, { origin: 'https://www.canva.com', label: 'Canva' }] }, tainted: false } };
  const r = await a.openSite('https://www.canva.com/', rules);
  assert.equal(r.url, 'https://www.canva.com/');
  const nav = f.calls.filter((c) => c.method === 'Page.navigate');
  assert.deepEqual(nav.map((c) => c.params.url), ['https://www.canva.com/']);
  assert.equal(a.dispatchWindows().length, 1);
  await assert.rejects(a.openSite('https://evil.example/', rules), { code: 'NOT_ALLOWED' });
  await assert.rejects(a.openSite('https://www.canva.com/', { ctx: { ...rules.ctx, tainted: true } }), { code: 'NOT_ALLOWED' });
  await assert.rejects(a.openSite(`${MOCK}/odoo/settings/x`, rules), { code: 'NOT_ALLOWED' });
  await assert.rejects(a.openSite('https://www.canva.com/', undefined), { code: 'NOT_ALLOWED' });
  assert.equal(f.calls.filter((c) => c.method === 'Page.navigate').length, 1);
});

test('onNewTarget: follow keeps the tab, close closes it and the run goes on, a throw ends with NEW_TARGET', async () => {
  const tick = () => new Promise((r) => setImmediate(r));
  for (const [verdict, closed, ends] of [['follow', [], []], ['close', ['T9'], []], ['throw', ['T9'], ['NEW_TARGET']]]) {
    const f = fake();
    const got = [];
    const end = [];
    const a = await setup(f.session, {
      onEnd: (c) => end.push(c),
      onNewTarget: async (info) => {
        got.push(info.targetId);
        if (verdict === 'throw') throw new Error('rebind failed');
        return verdict;
      },
    });
    await a.click(1, snap());
    f.emitClient('Target.targetCreated', { targetInfo: { targetId: 'T9', openerId: 'T1', type: 'page', url: '' } });
    await tick();
    assert.deepEqual(got, ['T9'], verdict);
    assert.deepEqual(f.clientCalls.filter((c) => c.method === 'Target.closeTarget').map((c) => c.params.targetId), closed, verdict);
    assert.deepEqual(end, ends, verdict);
  }
});

test('onNewTarget: R1-F7 no act runs while the decision is pending; after a follow this actor refuses NO_TARGET', async () => {
  const tick = () => new Promise((r) => setImmediate(r));
  for (const verdict of ['close', 'follow']) {
    const f = fake();
    let decide;
    const a = await setup(f.session, { onNewTarget: () => new Promise((r) => { decide = r; }) });
    await a.click(1, snap());
    const before = inputs(f.calls).length;
    f.emitClient('Target.targetCreated', { targetInfo: { targetId: 'T9', openerId: 'T1', type: 'page', url: '' } });
    await tick();
    let settled = false;
    const next = a.click(1, snap()).then(() => 'clicked', (e) => e.code);
    const waiting = a.followSettled().then((v) => { settled = true; return v; });
    for (let k = 0; k < 5; k++) await tick();
    assert.equal(inputs(f.calls).length, before, `${verdict}: nothing dispatched while pending`);
    assert.equal(settled, false);
    decide(verdict);
    assert.equal(await next, verdict === 'close' ? 'clicked' : 'NO_TARGET', verdict);
    assert.equal(await waiting, verdict === 'follow');
    if (verdict === 'follow') {
      assert.equal(inputs(f.calls).length, before, 'the old tab gets no input after a follow');
      await assert.rejects(a.click(1, snap()), { code: 'NO_TARGET' });
    } else {
      assert.ok(inputs(f.calls).length > before);
    }
  }
});
