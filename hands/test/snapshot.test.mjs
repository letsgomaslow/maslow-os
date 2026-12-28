import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildSnapshot, snapshot, render, estimateTokens, screenshot, fallbackWalk, REDACTED, layoutScale } from '../lib/cdp/snapshot.mjs';

// ---------------------------------------------------------------- fixture builder
//
// Describe a page as a tree; get back a DOMSnapshot.captureSnapshot result and
// an Accessibility.getFullAXTree result, shaped like Chrome's.
// Node: {tag, attrs?, rect?:[x,y,w,h] (document coords), text?, ax?:{role, name, value?, props?, ignored?}, kids?}

function build(tree, { url = 'https://erp.example.com/odoo/sales/42', title = 'S00042 - ERP', scrollY = 0, contentHeight = 960, secretInputValues = true } = {}) {
  const strings = [];
  const sid = (s) => {
    const k = strings.indexOf(s);
    if (k !== -1) return k;
    strings.push(s);
    return strings.length - 1;
  };
  const nodes = { parentIndex: [], nodeType: [], nodeName: [], nodeValue: [], backendNodeId: [], attributes: [], inputValue: { index: [], value: [] } };
  const layout = { nodeIndex: [], bounds: [] };
  const axNodes = [];
  let backend = 100;
  let axId = 1;
  const axRoot = { nodeId: String(axId++), ignored: false, role: { type: 'role', value: 'RootWebArea' }, name: { value: title }, childIds: [] };
  axNodes.push(axRoot);

  const add = (n, parent, axParent) => {
    const i = nodes.parentIndex.length;
    const id = backend++;
    nodes.parentIndex.push(parent);
    nodes.nodeType.push(n.textNode !== undefined ? 3 : 1);
    nodes.nodeName.push(sid(n.textNode !== undefined ? '#text' : n.tag.toUpperCase()));
    nodes.nodeValue.push(n.textNode !== undefined ? sid(n.textNode) : -1);
    nodes.backendNodeId.push(id);
    const a = [];
    for (const [k, v] of Object.entries(n.attrs ?? {})) a.push(sid(k), sid(v));
    nodes.attributes.push(a);
    // Chrome sends raw input values; the reader must never use them.
    if (secretInputValues && n.tag === 'input' && n.raw) {
      nodes.inputValue.index.push(i);
      nodes.inputValue.value.push(sid(n.raw));
    }
    if (n.rect) {
      layout.nodeIndex.push(i);
      layout.bounds.push(n.rect);
    }
    let myAx = axParent;
    if (n.ax) {
      const ax = {
        nodeId: String(axId++),
        ignored: !!n.ax.ignored,
        role: { type: 'role', value: n.ax.role },
        name: { type: 'computedString', value: n.ax.name ?? '' },
        properties: Object.entries(n.ax.props ?? {}).map(([name, value]) => ({ name, value: { type: 'booleanOrUndefined', value } })),
        childIds: [],
        backendDOMNodeId: id,
        parentId: axParent.nodeId,
      };
      if (n.ax.value !== undefined) ax.value = { type: 'string', value: n.ax.value };
      axParent.childIds.push(ax.nodeId);
      axNodes.push(ax);
      myAx = ax;
    }
    if (n.text !== undefined) add({ textNode: n.text }, i, myAx);
    for (const k of n.kids ?? []) add(k, i, myAx);
    return i;
  };
  add({ tag: 'html', rect: [0, 0, 540, contentHeight], kids: [tree] }, -1, axRoot);
  return {
    dom: {
      documents: [{ documentURL: sid(url), title: sid(title), nodes, layout, scrollOffsetX: 0, scrollOffsetY: scrollY, contentWidth: 540, contentHeight }],
      strings,
    },
    ax: { nodes: axNodes },
  };
}

const METRICS = { iw: 540, ih: 960, ow: 540, oh: 960, dpr: 2, vx: 0, vy: 0, vs: 1 };
const snap = (tree, opts = {}, bopts = {}) => {
  const { dom, ax } = build(tree, bopts);
  return buildSnapshot({ ax, dom, metrics: METRICS, session: { id: 'S1', targetId: 'T1' } }, opts);
};
const byName = (s, name) => s.elements.find((e) => e[2] === name);
const input = (attrs, ax, raw, rect = [10, 10, 200, 30]) => ({ tag: 'input', attrs, rect, raw, ax: { role: 'textbox', ...ax } });

// ---------------------------------------------------------------- redaction table (§8.6)

const SENSITIVE = ['amount_total', 'ssn', 'wage'];

const REDACTION_ROWS = [
  ['input[type=password]', input({ type: 'password', id: 'pw' }, { name: 'Password', value: '••••••' }, 'hunter2')],
  ['autocomplete=one-time-code', input({ type: 'text', autocomplete: 'one-time-code' }, { name: 'Code', value: '123456' }, '123456')],
  ['autocomplete=current-password', input({ type: 'text', autocomplete: 'username current-password' }, { name: 'Pass', value: 'pw1' }, 'pw1')],
  ['autocomplete=new-password', input({ type: 'text', autocomplete: 'new-password' }, { name: 'New', value: 'pw2' }, 'pw2')],
  ['autocomplete=cc-number', input({ type: 'text', autocomplete: 'cc-number' }, { name: 'Card', value: '4111111111111111' }, '4111111111111111')],
  ['autocomplete=cc-csc', input({ type: 'text', autocomplete: 'billing cc-csc' }, { name: 'CVC', value: '123' }, '123')],
  ['#totp_token', input({ type: 'text', id: 'totp_token', readonly: '' }, { name: 'Authentication Code', value: '654321' }, '654321')],
  ['#password', input({ type: 'text', id: 'password' }, { name: 'Pwd', value: 'plain' }, 'plain')],
  ['o_field_widget[name=amount_total] input', {
    tag: 'div', attrs: { class: 'o_field_widget o_field_monetary', name: 'amount_total' }, rect: [0, 100, 540, 40],
    kids: [input({ class: 'o_input' }, { name: 'Total', value: '$1,234.00' }, '1234')],
  }],
];

for (const [label, tree] of REDACTION_ROWS) {
  test(`snapshot: redacts ${label}`, () => {
    const s = snap({ tag: 'body', rect: [0, 0, 540, 960], kids: [tree] }, { sensitive: SENSITIVE });
    assert.equal(s.elements.length, 1, 'element is kept');
    const [, role, name, st] = s.elements[0];
    assert.equal(role, 'textbox');
    assert.notEqual(name, REDACTED, 'the label stays so the model knows the field');
    assert.equal(st.value, REDACTED);
    const text = render(s) + JSON.stringify(s.elements) + JSON.stringify([...s._index.values()]);
    for (const secret of ['hunter2', '123456', 'pw1', 'pw2', '4111111111111111', '654321', 'plain', '1,234.00', '1234', '••••••']) {
      assert.ok(!text.includes(secret), `${secret} leaked`);
    }
  });
}

test('snapshot: sensitive Odoo list cell loses its name (the AX name is the value)', () => {
  const tree = {
    tag: 'body', rect: [0, 0, 540, 960], kids: [{
      tag: 'table', rect: [0, 0, 540, 200], kids: [{
        tag: 'tr', rect: [0, 40, 540, 40], kids: [
          { tag: 'td', attrs: { class: 'o_data_cell', name: 'partner_id' }, rect: [0, 40, 200, 40], text: 'Acme', ax: { role: 'cell', name: 'Acme' } },
          { tag: 'td', attrs: { class: 'o_data_cell o_list_number', name: 'amount_total' }, rect: [200, 40, 200, 40], text: '$9,999.00', ax: { role: 'cell', name: '$9,999.00' } },
          { tag: 'td', attrs: { class: 'o_data_cell', name: 'wage' }, rect: [400, 40, 140, 40], text: '88000', ax: { role: 'cell', name: '88000' } },
        ],
      }],
    }],
  };
  const s = snap(tree, { sensitive: SENSITIVE });
  assert.deepEqual(s.elements.map((e) => e[2]), ['Acme', REDACTED, REDACTED]);
  const all = render(s) + JSON.stringify([...s._index.values()]);
  assert.ok(!all.includes('9,999') && !all.includes('88000'));
  // non-sensitive cells keep their text for the risk card
  assert.equal(s._index.get(1).attrs.text, 'Acme');
  assert.equal(s._index.get(2).attrs.text, undefined);
});

test('snapshot: sensitive can be a predicate; non-sensitive fields keep values', () => {
  const tree = {
    tag: 'body', rect: [0, 0, 540, 960], kids: [
      { tag: 'div', attrs: { class: 'o_field_widget', name: 'partner_id' }, rect: [0, 0, 540, 40], kids: [input({}, { name: 'Customer', value: 'Azure Interior' })] },
      { tag: 'div', attrs: { class: 'o_field_widget', name: 'x_secret' }, rect: [0, 50, 540, 40], kids: [input({}, { name: 'Secret', value: 'shh' }, 'shh', [0, 50, 540, 40])] },
    ],
  };
  const s = snap(tree, { sensitive: (f) => f.startsWith('x_') });
  assert.equal(byName(s, 'Customer')[3].value, 'Azure Interior');
  assert.equal(byName(s, 'Secret')[3].value, REDACTED);
});

test('snapshot: a field name only matters on o_field_widget div / o_data_cell td', () => {
  const tree = {
    tag: 'body', rect: [0, 0, 540, 960], kids: [
      { tag: 'span', attrs: { class: 'o_field_widget', name: 'amount_total' }, rect: [0, 0, 540, 40], kids: [input({}, { name: 'A', value: '5' })] },
    ],
  };
  assert.equal(snap(tree, { sensitive: SENSITIVE }).elements[0][3].value, '5');
});

// ---------------------------------------------------------------- shape

const PAGE = {
  tag: 'body', attrs: { class: 'o_web_client' }, rect: [0, 0, 540, 2000], kids: [
    { tag: 'div', attrs: { class: 'o_control_panel' }, rect: [0, 0, 540, 60], kids: [
      { tag: 'div', attrs: { class: 'o_breadcrumb' }, rect: [0, 0, 400, 40], kids: [
        { tag: 'ol', attrs: { class: 'breadcrumb' }, rect: [0, 0, 300, 40], kids: [
          { tag: 'li', attrs: { class: 'breadcrumb-item' }, rect: [0, 0, 100, 40], kids: [{ tag: 'a', attrs: { href: '/odoo/sales' }, rect: [0, 0, 100, 40], text: 'Quotations', ax: { role: 'link', name: 'Quotations' } }] },
        ] },
        { tag: 'div', attrs: { class: 'o_last_breadcrumb_item' }, rect: [100, 0, 200, 40], text: 'S00042' },
      ] },
    ] },
    { tag: 'button', attrs: { class: 'btn', 'aria-label': 'Main menu' }, rect: [480, 0, 60, 60], ax: { role: 'button', name: 'Main menu' } },
    { tag: 'form', attrs: { method: 'POST', action: '/web/submit' }, rect: [0, 100, 540, 300], kids: [
      input({ name: 'partner' }, { name: 'Customer', value: 'Azure Interior', props: { required: true } }, null, [0, 100, 540, 40]),
      { tag: 'select', attrs: {}, rect: [0, 150, 540, 40], ax: { role: 'combobox', name: 'Pricelist', value: 'Public (USD)', props: { expanded: false } } },
      { tag: 'input', attrs: { type: 'checkbox' }, rect: [0, 200, 20, 20], ax: { role: 'checkbox', name: 'Signed', props: { checked: 'mixed' } } },
      { tag: 'button', attrs: { type: 'submit', name: 'action_confirm' }, rect: [0, 250, 100, 40], text: 'Confirm', ax: { role: 'button', name: 'Confirm' } },
      { tag: 'button', attrs: { disabled: '' }, rect: [110, 250, 100, 40], text: 'Off', ax: { role: 'button', name: 'Off', props: { disabled: true } } },
    ] },
    { tag: 'div', attrs: { class: 'modal' }, rect: [0, 500, 540, 200], kids: [
      { tag: 'button', attrs: { name: 'action_quotation_send' }, rect: [0, 520, 200, 40], text: 'Send by Email', ax: { role: 'button', name: 'Send by Email' } },
    ] },
    { tag: 'a', attrs: { href: 'https://evil.example/x', target: '_blank' }, rect: [0, 720, 200, 30], text: 'Elsewhere', ax: { role: 'link', name: 'Elsewhere' } },
    { tag: 'div', rect: [0, 800, 540, 40], ax: { role: 'generic', name: 'plain div' } },
    { tag: 'div', rect: [0, 840, 540, 40], ax: { role: 'heading', name: '' } },
    { tag: 'button', rect: [0, 850, 100, 40], ax: { role: 'button', name: 'Ignored', ignored: true } },
    { tag: 'button', rect: [0, 1500, 100, 40], text: 'Below', ax: { role: 'button', name: 'Below' } },
    { tag: 'button', rect: [0, 900, 0, 0], ax: { role: 'button', name: 'Zero size' } },
  ],
};

test('snapshot: elements, state, viewport filter and index', () => {
  const s = snap(PAGE, {}, { contentHeight: 960 });
  assert.equal(s.url, 'https://erp.example.com/odoo/sales/42');
  assert.equal(s.origin, 'https://erp.example.com');
  assert.equal(s.title, 'S00042 - ERP');
  assert.deepEqual(s.elements.map((e) => e[2]), ['Quotations', 'Main menu', 'Customer', 'Pricelist', 'Signed', 'Confirm', 'Off', 'Send by Email', 'Elsewhere']);
  assert.deepEqual(byName(s, 'Customer')[3], { value: 'Azure Interior', required: true });
  assert.deepEqual(byName(s, 'Pricelist')[3], { value: 'Public (USD)', expanded: false });
  assert.deepEqual(byName(s, 'Signed')[3], { checked: 'mixed' });
  assert.deepEqual(byName(s, 'Off')[3], { disabled: true });
  assert.equal(s.viewport.moreBelow, true, 'an element below the fold sets moreBelow');
  assert.deepEqual(s.viewport, { w: 540, h: 960, scrollY: 0, moreBelow: true });
  assert.equal(s.login, false);
  assert.equal(s.canvas, false);
  assert.equal(s.breadcrumb, 'Quotations › S00042');
  assert.deepEqual(s.frame, { targetId: 'T1', sessionId: 'S1', metrics: METRICS });

  const confirm = s._index.get(byName(s, 'Confirm')[0]);
  assert.equal(typeof confirm.backendNodeId, 'number');
  assert.deepEqual(confirm.rect, { x: 0, y: 250, w: 100, h: 40 });
  assert.deepEqual(confirm.attrs, { tag: 'button', type: 'submit', name: 'action_confirm', formMethod: 'post', formAction: 'https://erp.example.com/web/submit', text: 'Confirm' });
  assert.equal(s._index.get(byName(s, 'Send by Email')[0]).attrs.inModal, true);
  const link = s._index.get(byName(s, 'Elsewhere')[0]).attrs;
  assert.equal(link.href, 'https://evil.example/x');
  assert.equal(link.target, '_blank');
  assert.equal(s._index.get(byName(s, 'Quotations')[0]).attrs.href, 'https://erp.example.com/odoo/sales');
});

test('snapshot: viewportOnly:false keeps elements below the fold', () => {
  const s = snap(PAGE, { viewportOnly: false });
  assert.ok(byName(s, 'Below'));
});

test('snapshot: rects are viewport-relative after a document scroll', () => {
  const s = snap(PAGE, {}, { scrollY: 600, contentHeight: 2000 });
  assert.deepEqual(byName(s, 'Below') && s._index.get(byName(s, 'Below')[0]).rect, { x: 0, y: 900, w: 100, h: 40 });
  assert.ok(!byName(s, 'Main menu'), 'scrolled out of view');
  assert.equal(s.viewport.scrollY, 600);
});

test('snapshot: login page and canvas page flags', () => {
  const login = snap({ tag: 'body', attrs: { class: 'o_web_login' }, rect: [0, 0, 540, 960], kids: [input({ name: 'login' }, { name: 'Email', value: '' })] });
  assert.equal(login.login, true);
  const canvas = snap({ tag: 'body', rect: [0, 0, 540, 960], kids: [{ tag: 'canvas', rect: [0, 0, 540, 900] }] });
  assert.equal(canvas.canvas, true);
  const small = snap({ tag: 'body', rect: [0, 0, 540, 960], kids: [{ tag: 'canvas', rect: [0, 0, 100, 100] }] });
  assert.equal(small.canvas, false);
});

test('snapshot: names are made safe (controls, URLs to hosts, length cap)', () => {
  const s = snap({ tag: 'body', rect: [0, 0, 540, 960], kids: [
    { tag: 'button', rect: [0, 0, 10, 10], ax: { role: 'button', name: 'Go‮ to https://x.example/a?b=c ' + 'z'.repeat(200) } },
  ] });
  const name = s.elements[0][2];
  assert.ok(!name.includes('‮') && !name.includes('?b=c'));
  assert.ok(name.includes('x.example'));
  assert.ok(Array.from(name).length <= 80);
});

test('snapshot: element cap sets moreBelow', () => {
  const kids = Array.from({ length: 30 }, (_, k) => ({ tag: 'button', rect: [0, k * 20, 50, 18], ax: { role: 'button', name: `b${k}` } }));
  const s = snap({ tag: 'body', rect: [0, 0, 540, 960], kids }, { maxElements: 10 }, { contentHeight: 960 });
  assert.equal(s.elements.length, 10);
  assert.equal(s.viewport.moreBelow, true);
});

test('snapshot: render is compact and has no index data', () => {
  const s = snap(PAGE);
  const text = render(s);
  assert.match(text, /^page: "S00042 - ERP" https:\/\/erp\.example\.com\/odoo\/sales\/42/);
  assert.match(text, /\[3\] textbox "Customer" value="Azure Interior" required/);
  assert.match(text, /\[5\] checkbox "Signed" mixed/);
  assert.match(text, /breadcrumb: Quotations › S00042/);
  assert.ok(!text.includes('backendNodeId') && !text.includes('action_confirm'));
  assert.ok(estimateTokens(text) > 20 && estimateTokens(text) < 400);
});

// ---------------------------------------------------------------- CDP-facing functions

/** Fake session answering the calls snapshot() makes, recording every method. */
function fakeSession(handlers) {
  const calls = [];
  return {
    id: 'S9',
    targetId: 'T9',
    calls,
    send: async (method, params = {}) => {
      calls.push(method);
      const h = handlers[method];
      if (!h) throw new Error(`unexpected ${method}`);
      return typeof h === 'function' ? h(params) : h;
    },
  };
}

const COMMON = {
  'Page.getFrameTree': { frameTree: { frame: { id: 'F1' } } },
  'Page.createIsolatedWorld': { executionContextId: 7 },
};

test('snapshot(): uses AX + DOMSnapshot + isolated metrics, nothing that acts', async () => {
  const { dom, ax } = build(PAGE);
  const session = fakeSession({
    ...COMMON,
    'Accessibility.enable': {},
    'Accessibility.getFullAXTree': ax,
    'DOMSnapshot.captureSnapshot': (p) => {
      assert.deepEqual(p.computedStyles, ['border-left-width', 'border-top-width', 'padding-left', 'padding-top'], 'only the frame box styles');
      return dom;
    },
    'Runtime.evaluate': (p) => {
      assert.equal(p.contextId, 7, 'metrics are read in the isolated world');
      return { result: { value: METRICS } };
    },
  });
  const s = await snapshot(session);
  assert.equal(s.elements.length, 9);
  assert.equal(s.frame.sessionId, 'S9');
  await snapshot(session);
  assert.equal(session.calls.filter((c) => c === 'Accessibility.enable').length, 1);
  assert.ok(session.calls.every((c) => !/^(Input|DOM\.scroll|Page\.navigate)/.test(c)));
});

test('screenshot(): refused on an ERP origin or unknown origin, allowed elsewhere', async () => {
  let live = 'https://excalidraw.com';
  const session = fakeSession({ ...COMMON, 'Runtime.evaluate': () => ({ result: { value: live } }),
    'Page.captureScreenshot': (p) => {
      assert.equal(p.format, 'jpeg');
      assert.equal(p.clip.scale, 0.5);
      return { data: 'BASE64' };
    } });
  const erpOrigins = ['https://erp.infinitegrp.com', 'http://127.0.0.1:8765'];
  await assert.rejects(screenshot(session, { origin: 'https://erp.infinitegrp.com', erpOrigins }), (e) => e.code === 'NOT_ALLOWED');
  await assert.rejects(screenshot(session, { origin: 'http://127.0.0.1:8765', erpOrigins }), (e) => e.code === 'NOT_ALLOWED');
  await assert.rejects(screenshot(session, { origin: 'null', erpOrigins }), (e) => e.code === 'NOT_ALLOWED');
  await assert.rejects(screenshot(session, {}), (e) => e.code === 'NOT_ALLOWED');
  assert.equal(session.calls.length, 0);
  await assert.rejects(screenshot(session, { origin: 'https://excalidraw.com' }), (e) => e.code === 'NOT_ALLOWED', 'erpOrigins is required');
  assert.equal(session.calls.length, 0);
  assert.equal(await screenshot(session, { origin: 'https://excalidraw.com', erpOrigins, viewport: { w: 540, h: 960 } }), 'BASE64');
  live = 'https://erp.infinitegrp.com';
  await assert.rejects(screenshot(session, { origin: 'https://excalidraw.com', erpOrigins, viewport: { w: 540, h: 960 } }),
    (e) => e.code === 'NOT_ALLOWED', 'a navigation that raced the caller is caught');
  assert.equal(session.calls.filter((c) => c === 'Page.captureScreenshot').length, 1);
});

test('fallbackWalk(): redacts again in Node and maps backendNodeIds', async () => {
  const items = [
    { role: 'button', name: 'Go', st: {}, kind: null, rect: { x: 1, y: 2, w: 3, h: 4 }, a: { tag: 'button', text: 'Go', formMethod: 'POST' } },
    // a walker that misbehaved and returned a value: Node redacts it anyway
    { role: 'textbox', name: 'Password', st: { value: 'leak' }, kind: 'secret', rect: { x: 0, y: 0, w: 1, h: 1 }, a: { tag: 'input', type: 'password' } },
    { role: 'cell', name: '$5', st: {}, kind: 'field', rect: { x: 0, y: 0, w: 1, h: 1 }, a: { tag: 'td' } },
  ];
  const evals = [];
  const session = fakeSession({
    ...COMMON,
    'Runtime.evaluate': (p) => {
      evals.push(p);
      if (p.expression.startsWith('(({sensitive, max})')) {
        assert.match(p.expression, /"sensitive":\["amount_total"\]/);
        return { result: { value: { items, url: 'https://excalidraw.com/', title: 'X', iw: 540, ih: 960, sy: 0, moreBelow: false, login: false } } };
      }
      if (p.expression === 'globalThis.__handsWalk') return { result: { objectId: 'ARR' } };
      if (p.expression.startsWith('({iw')) return { result: { value: METRICS } };
      return { result: {} };
    },
    'Runtime.getProperties': { result: [{ name: '0', value: { objectId: 'o0' } }, { name: '1', value: { objectId: 'o1' } }, { name: '2', value: { objectId: 'o2' } }, { name: 'length', value: {} }] },
    'DOM.describeNode': (p) => ({ node: { backendNodeId: { o0: 11, o1: 12, o2: 13 }[p.objectId] } }),
    'Runtime.releaseObjectGroup': {},
  });
  const s = await fallbackWalk(session, { sensitive: ['amount_total'] });
  assert.deepEqual(s.elements, [[1, 'button', 'Go', {}], [2, 'textbox', 'Password', { value: REDACTED }], [3, 'cell', REDACTED, {}]]);
  assert.equal(s._index.get(1).backendNodeId, 11);
  assert.equal(s._index.get(1).attrs.formMethod, 'post');
  assert.equal(s.origin, 'https://excalidraw.com');
  assert.ok(evals.every((p) => p.contextId === 7), 'all in one isolated world');
  assert.ok(evals.some((p) => p.expression === 'delete globalThis.__handsWalk'));
  assert.ok(session.calls.includes('Runtime.releaseObjectGroup'));
});

test('fallbackWalk(): the walker checks secrecy before reading .value', async () => {
  let src = '';
  const session = fakeSession({
    ...COMMON,
    'Runtime.evaluate': (p) => {
      if (p.expression.startsWith('(({sensitive')) src = p.expression;
      return { result: { value: { items: [] } } };
    },
    'Runtime.releaseObjectGroup': {},
  });
  await fallbackWalk(session);
  assert.doesNotThrow(() => new Function(`return ${src}`), 'walker source parses');
  const secretAt = src.indexOf('const kind = secretKind(el)');
  const valueAt = src.indexOf('el.value');
  assert.ok(secretAt > 0 && valueAt > secretAt);
  assert.match(src, /if \(kind && control\) st\.value = '\[redacted\]';\s*else if/);
});

// ---------------------------------------------------------------- wave A review fixes

test('snapshot: a row or heading never carries a sensitive cell in its name (name from content)', () => {
  const tree = {
    tag: 'body', rect: [0, 0, 540, 960], kids: [
      { tag: 'h1', rect: [0, 0, 540, 40], ax: { role: 'heading', name: 'S00041 $ 1,234.00' }, kids: [
        { tag: 'span', text: 'S00041' },
        { tag: 'div', attrs: { class: 'o_field_widget', name: 'amount_total' }, text: '$ 1,234.00' },
      ] },
      { tag: 'table', rect: [0, 40, 540, 200], kids: [{
        tag: 'tr', rect: [0, 40, 540, 40], ax: { role: 'row', name: 'S00041 $ 1,234.00 88000' }, kids: [
          { tag: 'td', attrs: { class: 'o_data_cell', name: 'name' }, rect: [0, 40, 200, 40], text: 'S00041', ax: { role: 'cell', name: 'S00041' } },
          { tag: 'td', attrs: { class: 'o_data_cell', name: 'amount_total' }, rect: [200, 40, 200, 40], text: '$ 1,234.00', ax: { role: 'cell', name: '$ 1,234.00' } },
          { tag: 'td', attrs: { class: 'o_data_cell', name: 'wage' }, rect: [400, 40, 140, 40], text: '88000', ax: { role: 'cell', name: '88000' } },
        ],
      }] },
      // a dialog named by its title: kept, since it holds no sensitive text
      { tag: 'div', attrs: { role: 'dialog' }, rect: [0, 300, 540, 200], ax: { role: 'dialog', name: 'Order details' }, kids: [
        { tag: 'div', attrs: { class: 'o_field_widget', name: 'wage' }, text: '77000' },
      ] },
    ],
  };
  const s = snap(tree, { sensitive: SENSITIVE });
  const all = render(s) + JSON.stringify(s.elements) + JSON.stringify([...s._index.values()]);
  for (const secret of ['1,234', '1234', '88000', '77000']) assert.ok(!all.includes(secret), `${secret} leaked`);
  assert.equal(byName(s, `S00041 ${REDACTED}`)?.[1], 'heading');
  assert.ok(s.elements.some((e) => e[1] === 'row' && e[2] === `S00041 ${REDACTED}`));
  assert.ok(byName(s, 'Order details'), 'unrelated container names stay');
});

test('snapshot: a secret element that is not a form control loses its name', () => {
  const tree = { tag: 'body', rect: [0, 0, 540, 960], kids: [
    { tag: 'td', attrs: { id: 'password' }, rect: [0, 0, 200, 40], text: 'hunter2', ax: { role: 'cell', name: 'hunter2' } },
    { tag: 'div', attrs: { role: 'cell', autocomplete: 'cc-number' }, rect: [0, 40, 200, 40], text: '4111', ax: { role: 'cell', name: '4111' } },
  ] };
  const s = snap(tree);
  assert.deepEqual(s.elements.map((e) => e[2]), [REDACTED, REDACTED]);
});

test('snapshot(): one isolated world per document, reused; new loaderId or a dead world gets a new one', async () => {
  const { dom, ax } = build(PAGE);
  let loader = 'L1';
  let ctx = 7;
  let failNext = false;
  const session = fakeSession({
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'F1', loaderId: loader } } }),
    'Page.createIsolatedWorld': () => ({ executionContextId: ++ctx }),
    'Accessibility.enable': {},
    'Accessibility.disable': {},
    'Accessibility.getFullAXTree': ax,
    'DOMSnapshot.captureSnapshot': (p) => {
      assert.equal(p.includeDOMRects, undefined, 'DOM rects are not asked for');
      return dom;
    },
    'Runtime.evaluate': () => {
      if (failNext) {
        failNext = false;
        throw new Error('Cannot find context with specified id');
      }
      return { result: { value: METRICS } };
    },
  });
  const worlds = () => session.calls.filter((c) => c === 'Page.createIsolatedWorld').length;
  await snapshot(session);
  await snapshot(session);
  await snapshot(session);
  assert.equal(worlds(), 1);
  loader = 'L2';
  await snapshot(session);
  assert.equal(worlds(), 2);
  failNext = true;
  await snapshot(session);
  assert.equal(worlds(), 3);
  const { releaseSession } = await import('../lib/cdp/snapshot.mjs');
  await releaseSession(session);
  assert.equal(session.calls.filter((c) => c === 'Accessibility.disable').length, 1);
});

test('fallbackWalk(): accepts the predicate form of `sensitive`', async () => {
  let walkerArgs = null;
  const session = fakeSession({
    ...COMMON,
    'Runtime.evaluate': (p) => {
      if (p.expression.startsWith('[...new Set(')) return { result: { value: ['amount_total', 'name', 'wage'] } };
      if (p.expression.startsWith('(({sensitive')) {
        walkerArgs = JSON.parse(p.expression.slice(p.expression.lastIndexOf('})(') + 3, -1));
        return { result: { value: { items: [] } } };
      }
      if (p.expression.startsWith('({iw')) return { result: { value: METRICS } };
      return { result: {} };
    },
    'Runtime.releaseObjectGroup': {},
  });
  await fallbackWalk(session, { sensitive: (n) => n !== 'name' });
  assert.deepEqual(walkerArgs.sensitive, ['amount_total', 'wage']);
});

/** A tiny DOM, enough to run the walker for real. */
class FakeEl {
  constructor(tag, { attrs = {}, text = '', rect = [0, 0, 100, 20], kids = [] } = {}) {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.attrs = attrs;
    this.ownText = text;
    this.r = rect;
    this.children = [];
    this.parentElement = null;
    for (const k of kids) this.append(k);
    this.classList = { contains: (c) => (this.attrs.class ?? '').split(/\s+/).includes(c) };
  }
  append(k) { k.parentElement = this; this.children.push(k); }
  getAttribute(n) { return this.attrs[n] ?? null; }
  get id() { return this.attrs.id ?? ''; }
  get type() { return this.attrs.type; }
  get textContent() { return [this.ownText, ...this.children.map((c) => c.textContent)].join(' '); }
  get innerText() { return this.textContent.replace(/\s+/g, ' ').trim(); }
  getBoundingClientRect() { const [x, y, w, h] = this.r; return { x, y, width: w, height: h, left: x, top: y, right: x + w, bottom: y + h }; }
  *all() { for (const c of this.children) { yield c; yield* c.all(); } }
  matches(sel) {
    return sel.split(',').some((one) => {
      const m = /^(\w+)?((?:\.[\w-]+)*)((?:\[[^\]]+\])*)$/.exec(one.trim());
      if (!m) return false;
      if (m[1] && m[1].toUpperCase() !== this.tagName) return false;
      for (const c of (m[2] || '').split('.').filter(Boolean)) if (!this.classList.contains(c)) return false;
      for (const [, a, v] of (m[3] || '').matchAll(/\[([\w-]+)(?:=([^\]]*))?\]/g)) {
        if (this.attrs[a] === undefined) return false;
        if (v !== undefined && this.attrs[a] !== v.replace(/"/g, '')) return false;
      }
      return true;
    });
  }
  querySelectorAll(sel) { return [...this.all()].filter((e) => e.matches(sel)); }
  closest(sel) { for (let p = this; p; p = p.parentElement) if (p.matches(sel)) return p; return null; }
  cloneNode() {
    const c = new FakeEl(this.tagName, { attrs: { ...this.attrs }, text: this.ownText, rect: this.r });
    for (const k of this.children) c.append(k.cloneNode(true));
    return c;
  }
  remove() { const p = this.parentElement; if (p) p.children = p.children.filter((k) => k !== this); }
}

test('fallbackWalk(): the walker keeps sensitive cells out of a row name and text (run in a fake DOM)', async () => {
  const row = new FakeEl('tr', { attrs: { role: 'row' }, rect: [0, 40, 540, 40], kids: [
    new FakeEl('td', { attrs: { class: 'o_data_cell', name: 'name' }, text: 'S00041' }),
    new FakeEl('td', { attrs: { class: 'o_data_cell', name: 'amount_total' }, text: '$ 1,234.00' }),
  ] });
  const body = new FakeEl('body', { kids: [row] });
  let src = '';
  const session = fakeSession({
    ...COMMON,
    'Runtime.evaluate': (p) => {
      if (p.expression.startsWith('(({sensitive')) src = p.expression;
      return { result: { value: { items: [] } } };
    },
    'Runtime.releaseObjectGroup': {},
  });
  await fallbackWalk(session, { sensitive: ['amount_total'] });
  const document = { querySelectorAll: (sel) => [...body.all()].filter((e) => e.matches(sel)), getElementById: () => null,
    body: { classList: { contains: () => false } }, documentElement: { scrollHeight: 960 } };
  const g = { innerWidth: 540, innerHeight: 960, scrollY: 0, document, location: { href: 'https://x.test/' } };
  const run = new Function('globalThis', 'innerWidth', 'innerHeight', 'scrollY', 'document', 'location', `return ${src}`);
  const out = run(g, 540, 960, 0, document, g.location);
  const rowItem = out.items.find((it) => it.role === 'row');
  assert.ok(rowItem, 'row walked');
  const all = JSON.stringify(out.items);
  assert.ok(!all.includes('1,234'), 'sensitive cell leaked through the walker');
  assert.match(rowItem.name, /S00041/);
});

// H21 live finding: DOMSnapshot bounds, scroll offsets and content size are in
// device px (2x on the DPR-2 panel); the ring landed at twice the target's x.
test('snapshot: layoutScale reads device px over CSS px from Page.getLayoutMetrics', () => {
  assert.equal(layoutScale({ layoutViewport: { clientWidth: 1080 }, cssLayoutViewport: { clientWidth: 540 } }), 2);
  assert.equal(layoutScale({ layoutViewport: { clientWidth: 540 }, cssLayoutViewport: { clientWidth: 540 } }), 1);
  assert.equal(layoutScale(null), 1);
  assert.equal(layoutScale({ layoutViewport: { clientWidth: 0 }, cssLayoutViewport: { clientWidth: 540 } }), 1);
  assert.equal(layoutScale({ layoutViewport: { clientWidth: 99999 }, cssLayoutViewport: { clientWidth: 1 } }), 1);
});

test('snapshot: device-px DOMSnapshot rects come back as viewport CSS px', () => {
  const tree = {
    tag: 'body', rect: [0, 0, 1080, 3840], kids: [
      { tag: 'a', attrs: { href: '/odoo/customers' }, rect: [268, 1220, 164, 44], text: 'Customers', ax: { role: 'link', name: 'Customers' } },
      { tag: 'a', attrs: { href: '/odoo/far' }, rect: [0, 3000, 100, 40], text: 'Far', ax: { role: 'link', name: 'Far' } },
    ],
  };
  const { dom, ax } = build(tree, { scrollY: 1000, contentHeight: 3840 });
  const s = buildSnapshot({ ax, dom, metrics: { ...METRICS, layoutScale: 2 }, session: { id: 'S1', targetId: 'T1' } });
  const c = byName(s, 'Customers');
  assert.ok(c, 'on screen once scaled');
  assert.deepEqual(s._index.get(c[0]).rect, { x: 134, y: 110, w: 82, h: 22 });
  assert.equal(byName(s, 'Far'), undefined, 'y 1500 CSS is below the 960 viewport');
  assert.equal(s.viewport.scrollY, 500);
  assert.equal(s.viewport.moreBelow, true);
});

test('snapshot: snapshot() asks Page.getLayoutMetrics and scales by it', async () => {
  const tree = { tag: 'body', rect: [0, 0, 1080, 1920], kids: [
    { tag: 'a', attrs: { href: '/x' }, rect: [200, 400, 100, 40], text: 'X', ax: { role: 'link', name: 'X' } },
  ] };
  const { dom, ax } = build(tree, { contentHeight: 1920 });
  const sent = [];
  const session = {
    id: 'S1', targetId: 'T1',
    async send(method) {
      sent.push(method);
      if (method === 'Accessibility.getFullAXTree') return ax;
      if (method === 'DOMSnapshot.captureSnapshot') return dom;
      if (method === 'Page.getLayoutMetrics') return { layoutViewport: { clientWidth: 1080 }, cssLayoutViewport: { clientWidth: 540 } };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } };
      if (method === 'Runtime.evaluate' || method === 'Page.createIsolatedWorld') {
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
        return { result: { value: { iw: 540, ih: 960, ow: 540, oh: 960, dpr: 2, vx: 0, vy: 0, vs: 1 } } };
      }
      return {};
    },
  };
  const s = await snapshot(session);
  assert.ok(sent.includes('Page.getLayoutMetrics'));
  const x = byName(s, 'X');
  assert.deepEqual(s._index.get(x[0]).rect, { x: 100, y: 200, w: 50, h: 20 });
  assert.equal(s.frame.metrics.layoutScale, 2);
});

// ---------------------------------------------------------------- wave 3: page text and same-site frames (WAVE3 §1.1, §1.2)

const st = (text, rect) => ({ textNode: text, rect, ax: { role: 'StaticText', name: text } });

test('snapshot: page text is read within the budget, after the elements; login pages get none', () => {
  const tree = { tag: 'body', rect: [0, 0, 540, 2000], kids: [
    { tag: 'p', rect: [0, 10, 540, 20], ax: { role: 'paragraph' }, kids: [st('Your order ships Tuesday.', [0, 10, 300, 20])] },
    { tag: 'button', rect: [0, 40, 100, 30], ax: { role: 'button', name: 'Track' }, kids: [st('Track', [0, 40, 50, 20])] },
    { tag: 'p', rect: [0, 1500, 540, 20], ax: { role: 'paragraph' }, kids: [st('Returns within 30 days.', [0, 1500, 300, 20])] },
  ] };
  const s = snap(tree, { pageTextTokens: 1500 }, { contentHeight: 2000 });
  assert.equal(s.text, 'Your order ships Tuesday.\nReturns within 30 days.', 'the button label is not repeated');
  assert.equal(s.textMore, 0);
  const out = render(s);
  assert.ok(out.endsWith('<page_text>\nYour order ships Tuesday.\nReturns within 30 days.\n</page_text>'));
  assert.ok(out.indexOf('[1] button "Track"') < out.indexOf('<page_text>'));
  assert.equal(snap(tree, { pageTextTokens: 0 }).text, '');
  const login = { ...tree, attrs: { class: 'o_web_login' } };
  const ls = snap(login, { pageTextTokens: 1500 });
  assert.equal(ls.login, true);
  assert.equal(ls.text, '');
  assert.ok(!render(ls).includes('page_text'));
});

test('snapshot: page text never carries a sensitive field or a typed value', () => {
  const tree = { tag: 'body', rect: [0, 0, 540, 960], kids: [
    { tag: 'div', attrs: { class: 'o_field_widget', name: 'wage' }, rect: [0, 0, 540, 40], kids: [
      { tag: 'span', rect: [0, 0, 100, 20], ax: { role: 'paragraph' }, kids: [st('88000', [0, 0, 50, 20])] },
    ] },
    { tag: 'textarea', rect: [0, 100, 540, 80], ax: { role: 'textbox', name: 'Note' }, kids: [st('draft I am typing', [0, 100, 200, 20])] },
    { tag: 'p', rect: [0, 200, 540, 20], ax: { role: 'paragraph' }, kids: [st('Public words', [0, 200, 100, 20])] },
  ] };
  const s = snap(tree, { sensitive: ['wage'], pageTextTokens: 1500 });
  assert.equal(s.text, 'Public words');
  assert.ok(!render(s).includes('88000'));
  assert.ok(!render(s).includes('draft I am typing'));
});

/** Put `frame` (a build() result) into `page` as documents[1], owned by page node `owner`. */
function withFrame(page, frame, { owner, frameId = 'FR1', styles = ['2px', '2px', '0px', '0px'] }) {
  const strings = page.dom.strings;
  const sid = (v) => {
    const k = strings.indexOf(v);
    if (k !== -1) return k;
    strings.push(v);
    return strings.length - 1;
  };
  const map = (i) => (Number.isInteger(i) && i >= 0 ? sid(frame.dom.strings[i]) : i);
  const fd = structuredClone(frame.dom.documents[0]);
  fd.documentURL = map(fd.documentURL);
  fd.title = map(fd.title);
  fd.frameId = sid(frameId);
  fd.nodes.nodeName = fd.nodes.nodeName.map(map);
  fd.nodes.nodeValue = fd.nodes.nodeValue.map(map);
  fd.nodes.attributes = fd.nodes.attributes.map((a) => a.map(map));
  // Frame backend ids must not collide with the page's.
  fd.nodes.backendNodeId = fd.nodes.backendNodeId.map((id) => id + 10000);
  const fax = structuredClone(frame.ax);
  for (const n of fax.nodes) if (n.backendDOMNodeId !== undefined) n.backendDOMNodeId += 10000;
  const pd = page.dom.documents[0];
  pd.nodes.contentDocumentIndex = { index: [owner], value: [1] };
  pd.layout.styles = pd.layout.nodeIndex.map((ni) => (ni === owner ? styles.map(sid) : []));
  page.dom.documents.push(fd);
  return fax;
}

test('snapshot(): a same-site frame is read, numbered after the page, its rects moved into the page', async () => {
  const page = build({ tag: 'body', rect: [0, 0, 540, 960], kids: [
    { tag: 'button', rect: [10, 10, 100, 30], ax: { role: 'button', name: 'Page button' } },
    { tag: 'iframe', rect: [20, 100, 400, 300] },
  ] }, { url: 'https://app.example.com/doc' });
  const frame = build({ tag: 'body', rect: [0, 0, 400, 300], kids: [
    { tag: 'button', attrs: { class: 'b' }, rect: [30, 40, 80, 20], ax: { role: 'button', name: 'Frame button' } },
    { tag: 'button', rect: [30, 600, 80, 20], ax: { role: 'button', name: 'Clipped by the frame' } },
    { tag: 'p', rect: [0, 100, 300, 20], ax: { role: 'paragraph' }, kids: [st('Words inside the frame.', [0, 100, 200, 20])] },
  ] }, { url: 'https://cdn.app.example.com/editor', contentHeight: 300 });
  const iframeIndex = page.dom.documents[0].nodes.nodeName.findIndex((n) => page.dom.strings[n] === 'IFRAME');
  const fax = withFrame(page, frame, { owner: iframeIndex });
  const asked = [];
  const session = fakeSession({
    ...COMMON,
    'Page.getFrameTree': { frameTree: { frame: { id: 'F1', url: 'https://app.example.com/doc', securityOrigin: 'https://app.example.com' }, childFrames: [
      { frame: { id: 'FR1', url: 'https://cdn.app.example.com/editor', securityOrigin: 'https://cdn.app.example.com' } },
      { frame: { id: 'AD', url: 'https://ads.tracker.net/x', securityOrigin: 'https://ads.tracker.net' } },
    ] } },
    'Accessibility.enable': {},
    'Accessibility.getFullAXTree': (p) => {
      asked.push(p.frameId ?? 'main');
      return p.frameId === 'FR1' ? fax : page.ax;
    },
    'DOMSnapshot.captureSnapshot': page.dom,
    'Runtime.evaluate': { result: { value: METRICS } },
  });
  const s = await snapshot(session, { pageTextTokens: 1500 });
  assert.deepEqual(asked, ['main', 'FR1']);
  assert.deepEqual(s.elements.map((e) => e[2]), ['Page button', 'Frame button']);
  const fb = s._index.get(2);
  assert.equal(fb.frameId, 'FR1');
  assert.deepEqual(fb.rect, { x: 20 + 2 + 30, y: 100 + 2 + 40, w: 80, h: 20 });
  assert.equal(fb.attrs.class, 'b');
  assert.equal(s._index.get(1).frameId, undefined);
  assert.deepEqual(s.frames, [{ frameId: 'FR1', origin: 'https://cdn.app.example.com' }]);
  assert.deepEqual(s.frameNotes, ['[frame from ads.tracker.net, not readable]']);
  assert.equal(s.text, 'Words inside the frame.');
  const out = render(s);
  assert.ok(out.includes('[2] button "Frame button"'));
  assert.ok(out.includes('[frame from ads.tracker.net, not readable]'));

  // frames:false reads the page only, with the old DOMSnapshot request.
  const s2 = await snapshot(session, { frames: false });
  assert.deepEqual(s2.elements.map((e) => e[2]), ['Page button']);
  assert.deepEqual(s2.frames, []);
});

test('snapshot(): a cross-site frame document is never read, even if Chrome returns it', async () => {
  const page = build({ tag: 'body', rect: [0, 0, 540, 960], kids: [{ tag: 'iframe', rect: [0, 0, 400, 300] }] }, { url: 'https://app.example.com/' });
  const frame = build({ tag: 'body', rect: [0, 0, 400, 300], kids: [
    { tag: 'button', rect: [10, 10, 80, 20], ax: { role: 'button', name: 'Ad button' } },
  ] }, { url: 'https://ads.tracker.net/x' });
  const iframeIndex = page.dom.documents[0].nodes.nodeName.findIndex((n) => page.dom.strings[n] === 'IFRAME');
  const fax = withFrame(page, frame, { owner: iframeIndex, frameId: 'AD' });
  const asked = [];
  const session = fakeSession({
    ...COMMON,
    'Accessibility.enable': {},
    'Accessibility.getFullAXTree': (p) => {
      asked.push(p.frameId ?? 'main');
      return p.frameId ? fax : page.ax;
    },
    'DOMSnapshot.captureSnapshot': page.dom,
    'Runtime.evaluate': { result: { value: METRICS } },
  });
  const s = await snapshot(session);
  assert.deepEqual(asked, ['main']);
  assert.equal(s.elements.length, 0);
});

// ---------------------------------------------------------------- R1 review fixes (R1-F1..F4)

/** A session for snapshot() serving `page` with one frame (withFrame) whose AX tree is `fax`. */
function frameSession(page, fax, frameUrl, frameId = 'FR1') {
  const origin = new URL(frameUrl).origin;
  return fakeSession({
    ...COMMON,
    'Page.getFrameTree': { frameTree: { frame: { id: 'F1', url: page.dom.strings[page.dom.documents[0].documentURL] }, childFrames: [
      { frame: { id: frameId, url: frameUrl, securityOrigin: origin } },
    ] } },
    'Accessibility.enable': {},
    'Accessibility.getFullAXTree': (p) => (p.frameId === frameId ? fax : page.ax),
    'DOMSnapshot.captureSnapshot': page.dom,
    'Runtime.evaluate': { result: { value: METRICS } },
  });
}
const iframeOf = (page) => page.dom.documents[0].nodes.nodeName.findIndex((n) => page.dom.strings[n] === 'IFRAME');

test('snapshot(): R1-F1 a full element list still hides a same-site frame\'s sensitive field from page text', async () => {
  const page = build({ tag: 'body', rect: [0, 0, 540, 960], kids: [
    { tag: 'button', rect: [10, 10, 80, 30], ax: { role: 'button', name: 'One' } },
    { tag: 'button', rect: [100, 10, 80, 30], ax: { role: 'button', name: 'Two' } },
    { tag: 'button', rect: [200, 10, 80, 30], ax: { role: 'button', name: 'Three' } },
    { tag: 'iframe', rect: [0, 100, 400, 300] },
  ] }, { url: 'https://erp.example.com/odoo' });
  const frame = build({ tag: 'body', rect: [0, 0, 400, 300], kids: [
    { tag: 'div', attrs: { class: 'o_field_widget', name: 'wage' }, rect: [0, 0, 300, 40], kids: [
      { tag: 'p', rect: [0, 0, 100, 20], ax: { role: 'paragraph' }, kids: [st('88000', [0, 0, 50, 20])] },
    ] },
    { tag: 'p', rect: [0, 60, 300, 20], ax: { role: 'paragraph' }, kids: [st('Frame public words', [0, 60, 200, 20])] },
  ] }, { url: 'https://erp.example.com/frame', contentHeight: 300 });
  const fax = withFrame(page, frame, { owner: iframeOf(page) });
  for (const maxElements of [250, 2]) {
    const s = await snapshot(frameSession(page, fax, 'https://erp.example.com/frame'), { sensitive: ['wage'], maxElements, pageTextTokens: 1500 });
    assert.equal(s.text, 'Frame public words', `maxElements ${maxElements}`);
    assert.ok(!render(s).includes('88000'), `maxElements ${maxElements}`);
  }
});

test('snapshot: R1-F2 a secret element that is not a form control keeps its text out of page text', () => {
  const tree = { tag: 'body', rect: [0, 0, 540, 960], kids: [
    { tag: 'span', attrs: { id: 'totp_token' }, rect: [0, 0, 100, 20], ax: { role: 'generic' }, kids: [st('654321', [0, 0, 60, 20])] },
    { tag: 'a', attrs: { id: 'password', href: '#' }, rect: [0, 40, 100, 20], ax: { role: 'link', name: 'hunter2' }, kids: [st('hunter2', [0, 40, 60, 20])] },
    { tag: 'div', attrs: { autocomplete: 'cc-number' }, rect: [0, 80, 200, 20], ax: { role: 'paragraph' }, kids: [st('4111 1111', [0, 80, 60, 20])] },
    { tag: 'p', rect: [0, 120, 300, 20], ax: { role: 'paragraph' }, kids: [st('Public words', [0, 120, 100, 20])] },
  ] };
  const s = snap(tree, { pageTextTokens: 1500 });
  assert.deepEqual(s.elements.map((e) => e.slice(1, 3)), [['link', REDACTED]]);
  assert.equal(s.text, 'Public words');
  const out = render(s);
  for (const secret of ['654321', 'hunter2', '4111']) assert.ok(!out.includes(secret), `${secret} leaked`);
});

test('snapshot(): R1-F3 text from a frame Hands did not read is never page text, even in the page\'s AX tree', async () => {
  const page = build({ tag: 'body', rect: [0, 0, 540, 960], kids: [
    { tag: 'p', rect: [0, 0, 300, 20], ax: { role: 'paragraph' }, kids: [st('Page words.', [0, 0, 100, 20])] },
    { tag: 'iframe', rect: [0, 100, 400, 300] },
  ] }, { url: 'https://a.example.com/' });
  const frame = build({ tag: 'body', rect: [0, 0, 400, 300], kids: [
    { tag: 'p', rect: [0, 0, 300, 20], ax: { role: 'paragraph' }, kids: [st('Sibling-site frame secret words', [0, 0, 200, 20])] },
  ] }, { url: 'https://b.example.com/x' });
  const fax = withFrame(page, frame, { owner: iframeOf(page), frameId: 'SIB' });
  // Chrome may put an in-process child frame's content into the page's own AX
  // tree: graft the frame's tree under the page's root.
  const root = page.ax.nodes[0];
  const fnodes = structuredClone(fax.nodes).map((n) => ({ ...n, nodeId: `f${n.nodeId}`, parentId: n.parentId ? `f${n.parentId}` : root.nodeId,
    childIds: (n.childIds ?? []).map((c) => `f${c}`) }));
  fnodes[0].backendDOMNodeId = 55555; // the frame's document node: in no read document
  root.childIds.push(fnodes[0].nodeId);
  page.ax.nodes.push(...fnodes);
  const s = await snapshot(frameSession(page, fax, 'https://b.example.com/x', 'SIB'), { pageTextTokens: 1500 });
  assert.deepEqual(s.frames, [], 'a sibling subdomain is not the same site');
  assert.equal(s.text, 'Page words.');
  // A single StaticText from an unread document is dropped on its own too.
  const lone = build({ tag: 'body', rect: [0, 0, 540, 960], kids: [
    { tag: 'p', rect: [0, 0, 300, 20], ax: { role: 'paragraph' }, kids: [st('Page words.', [0, 0, 100, 20])] },
  ] });
  lone.ax.nodes[0].childIds.push('x1');
  lone.ax.nodes.push({ nodeId: 'x1', parentId: lone.ax.nodes[0].nodeId, ignored: false, role: { value: 'StaticText' },
    name: { value: 'Stray words' }, backendDOMNodeId: 55555, childIds: [] });
  assert.equal(buildSnapshot({ ax: lone.ax, dom: lone.dom, metrics: METRICS }, { pageTextTokens: 1500 }).text, 'Page words.');
});

test('snapshot(): R1-F3 the cross-site frame test, with the frame\'s words also in the page\'s AX tree', async () => {
  const page = build({ tag: 'body', rect: [0, 0, 540, 960], kids: [{ tag: 'iframe', rect: [0, 0, 400, 300] }] }, { url: 'https://app.example.com/' });
  const frame = build({ tag: 'body', rect: [0, 0, 400, 300], kids: [
    { tag: 'p', rect: [10, 10, 80, 20], ax: { role: 'paragraph' }, kids: [st('Ad words', [10, 10, 80, 20])] },
  ] }, { url: 'https://ads.tracker.net/x' });
  const fax = withFrame(page, frame, { owner: iframeOf(page), frameId: 'AD' });
  const root = page.ax.nodes[0];
  for (const n of fax.nodes) {
    const c = { ...n, nodeId: `f${n.nodeId}`, parentId: n.parentId ? `f${n.parentId}` : root.nodeId, childIds: (n.childIds ?? []).map((x) => `f${x}`) };
    if (!n.parentId) root.childIds.push(c.nodeId);
    page.ax.nodes.push(c);
  }
  const s = await snapshot(frameSession(page, fax, 'https://ads.tracker.net/x', 'AD'), { pageTextTokens: 1500 });
  assert.equal(s.elements.length, 0);
  assert.equal(s.text, '');
});

test('snapshot(): R1-F4 a login page inside a same-site frame gets no page text', async () => {
  const page = build({ tag: 'body', rect: [0, 0, 540, 960], kids: [
    { tag: 'p', rect: [0, 0, 300, 20], ax: { role: 'paragraph' }, kids: [st('Page words.', [0, 0, 100, 20])] },
    { tag: 'iframe', rect: [0, 100, 400, 300] },
  ] }, { url: 'https://erp.example.com/' });
  const frame = build({ tag: 'body', attrs: { class: 'o_web_login' }, rect: [0, 0, 400, 300], kids: [
    { tag: 'p', rect: [0, 0, 300, 20], ax: { role: 'paragraph' }, kids: [st('Hint: your pet name', [0, 0, 200, 20])] },
    { tag: 'button', rect: [0, 40, 80, 30], ax: { role: 'button', name: 'Log in' } },
  ] }, { url: 'https://erp.example.com/web/login', contentHeight: 300 });
  const fax = withFrame(page, frame, { owner: iframeOf(page) });
  const s = await snapshot(frameSession(page, fax, 'https://erp.example.com/web/login'), { pageTextTokens: 1500 });
  assert.equal(s.text, 'Page words.');
  assert.deepEqual(s.frames, [{ frameId: 'FR1', origin: 'https://erp.example.com', login: true }]);
  assert.deepEqual(s.elements.map((e) => e[2]), ['Log in'], 'its controls are still listed, as on a login page');
  assert.ok(!render(s).includes('pet name'));
});
