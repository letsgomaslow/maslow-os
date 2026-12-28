// H13 instant commands: grammar, matcher, and that instant actions take the
// same risk path as model actions and never answer a confirm card. Fakes only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parse, clean, labelPhrase } from '../lib/instant/grammar.mjs';
import { match, findByLabel, TAP_ROLES } from '../lib/instant/match.mjs';
import { assess } from '../lib/risk/policy.mjs';
import { SAY_MAX_WORDS, ACTION_KINDS } from '../lib/protocol.mjs';

const MOCK = 'http://127.0.0.1:8765';

function settings(over = {}) {
  return {
    schemaVersion: 1, enabled: true, mode: 'do',
    allowedSites: [{ origin: MOCK, label: 'mock' }],
    provider: { name: 'gemini', model: 'gemini-flash', dataTier: 'paid' },
    confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
    revision: 1, updatedAt: '2026-12-21T00:00:00Z', updatedBy: 'hub',
    ...over,
  };
}

/** Snapshot from [i, role, name, attrs?, state?] rows. */
function snap(els, { url = `${MOCK}/odoo/sales/46`, breadcrumb = 'Quotations › S00046' } = {}) {
  const _index = new Map();
  const elements = [];
  for (const [i, role, name, attrs = {}, state = {}] of els) {
    elements.push([i, role, name, state]);
    _index.set(i, { backendNodeId: 1000 + i, rect: { x: 10, y: 20 * i, w: 96, h: 40 }, attrs: { tag: 'div', ...attrs } });
  }
  return {
    url, origin: new URL(url).origin, title: 'Mock', breadcrumb,
    viewport: { w: 1280, h: 800, scrollY: 0, moreBelow: true }, canvas: false, login: false,
    elements, _index, frame: { targetId: 't', sessionId: 's', metrics: {} },
  };
}

const PAGE = snap([
  [1, 'link', 'Customers', { tag: 'a', href: '/odoo/customers' }],
  [2, 'button', 'Save', { tag: 'button', type: 'button' }],
  [3, 'button', 'Search', { tag: 'button' }],
  [4, 'searchbox', 'Search', { tag: 'input', type: 'search' }],
  [5, 'textbox', 'Customer', { tag: 'input', type: 'text' }],
  [6, 'textbox', 'Notes', { tag: 'textarea' }],
  [7, 'button', 'Archive', { tag: 'button' }, { disabled: true }],
  [8, 'heading', 'Quotations', { tag: 'h1' }],
  [9, 'button', 'Delete', { tag: 'button', name: 'unlink' }],
  [10, 'button', 'Send by Email', { tag: 'button', name: 'action_quotation_send', type: 'object' }],
  [11, 'tab', 'Order Lines', { tag: 'a' }],
  [12, 'link', 'Orders', { tag: 'a', href: '/odoo/orders' }],
  [13, 'button', 'Orders', { tag: 'button' }],
  [14, 'textbox', 'In', { tag: 'input' }],
]);

// ---------------------------------------------------------------- grammar

test('control words', () => {
  for (const [t, c] of [['stop', 'stop'], ['Stop.', 'stop'], ['cancel', 'stop'], ['never mind', 'stop'],
    ['Nevermind!', 'stop'], ['pause', 'pause'], ['please pause', 'pause'], ['keep going', 'resume'],
    ['Resume please', 'resume'], ['go back', 'back'], ['OK, go back.', 'back']]) {
    assert.deepEqual(parse(t), { type: 'control', control: c }, t);
    if (c === 'back') assert.deepEqual(match(t, PAGE), { kind: 'navigate', link: 'back', say: 'Going back', source: 'instant' }, t);
    else assert.deepEqual(match(t, PAGE), { control: c }, t);
  }
});

test('control words work with no snapshot', () => {
  assert.deepEqual(match('stop', null), { control: 'stop' });
  assert.equal(match('tap Save', null), null);
});

test('no answer words: yes/no/allow/approve/confirm are not instant', () => {
  for (const t of ['yes', 'Yes.', 'no', 'allow', 'Allow it', 'ok', 'okay', 'approve', 'confirm', 'do it',
    'sure', 'go ahead', 'yes allow', 'allow please', 'deny', 'reject']) {
    assert.equal(parse(t), null, t);
    assert.equal(match(t, PAGE), null, t);
  }
});

test('non-commands fall through to the model', () => {
  for (const t of ['', '   ', 'make a quote for Acme', 'stop the quote for Acme', 'scroll sideways',
    'scroll down a bit', 'go back to invoices', 'tap', 'type into Notes', 'type hello', 'x'.repeat(400)]) {
    assert.equal(parse(t), null, JSON.stringify(t).slice(0, 40));
  }
});

test('scroll', () => {
  assert.deepEqual(parse('Scroll down.'), { type: 'scroll', dir: 'down' });
  const a = match('scroll up', PAGE);
  assert.deepEqual(a, { kind: 'scroll', dir: 'up', say: 'Scrolling up', source: 'instant' });
});

test('clean and labelPhrase', () => {
  assert.equal(clean('  hey maslow, tap   Save please. '), 'tap Save');
  assert.deepEqual(labelPhrase('the Save button'), { label: 'Save', roles: ['button'] });
  assert.deepEqual(labelPhrase('"Order Lines" tab'), { label: 'Order Lines', roles: ['tab'] });
  assert.deepEqual(labelPhrase('button'), { label: 'button', roles: null });
  assert.deepEqual(parse('tap on the Customers link'), { type: 'tap', verb: 'tap', label: 'Customers', roles: ['link'] });
});

// ---------------------------------------------------------------- matcher: tap

test('tap/press/open an unambiguous label', () => {
  assert.deepEqual(match('tap Customers', PAGE), { kind: 'click', i: 1, say: 'Tapping Customers', source: 'instant' });
  assert.deepEqual(match('press save', PAGE), { kind: 'click', i: 2, say: 'Pressing Save', source: 'instant' });
  assert.deepEqual(match('open the order lines tab', PAGE), { kind: 'click', i: 11, say: 'Opening Order Lines', source: 'instant' });
});

test('tap prefers a button over a same-named field', () => {
  assert.equal(match('tap Search', PAGE).i, 3);
  assert.equal(match('tap the search box', PAGE).i, 4);
});

test('ambiguous, missing, disabled or non-target labels → null (model decides)', () => {
  assert.equal(match('tap Orders', PAGE), null, 'link and button both named Orders');
  assert.equal(match('tap Invoices', PAGE), null, 'missing');
  assert.equal(match('tap Archive', PAGE), null, 'disabled');
  assert.equal(match('tap Quotations', PAGE), null, 'heading is not a tap target');
  assert.equal(match('tap Cust', PAGE), null, 'no partial matches');
  assert.equal(match('tap Orders link', PAGE).i, 12, 'role word disambiguates');
});

test('while a modal is open only its elements count', () => {
  const s = snap([
    [1, 'button', 'Save', { tag: 'button' }],
    [2, 'button', 'Discard', { tag: 'button', inModal: true }],
    [3, 'button', 'Close', { tag: 'button' }],
  ]);
  assert.equal(match('tap Save', s), null);
  assert.equal(match('tap Discard', s).i, 2);
});

test('Guide mode turns tap and type into a highlight', () => {
  assert.deepEqual(match('tap Customers', PAGE, { mode: 'guide' }),
    { kind: 'highlight', i: 1, say: 'Tap Customers here', source: 'instant' });
  const h = match('type Acme into Customer', PAGE, { mode: 'guide' });
  assert.equal(h.kind, 'highlight');
  assert.equal(h.i, 5);
  assert.equal(h.text, undefined);
});

// ---------------------------------------------------------------- matcher: type

test('type <text> into <label>', () => {
  assert.deepEqual(match('type Acme Newark into Customer', PAGE),
    { kind: 'type', i: 5, text: 'Acme Newark', say: 'Typing in Customer', source: 'instant' });
  assert.equal(match('type hello in the Notes field', PAGE).i, 6);
  assert.equal(match('type "Hi There" into notes.', PAGE).text, 'Hi There', 'case kept, quotes and final dot dropped');
});

test('type picks the split whose field resolves', () => {
  const a = match('type call in the morning into Notes', PAGE);
  assert.equal(a.i, 6);
  assert.equal(a.text, 'call in the morning');
  const b = match('type check in into In', PAGE);
  assert.equal(b.i, 14);
  assert.equal(b.text, 'check in');
});

test('type into a button or unknown field → null', () => {
  assert.equal(match('type x into Save', PAGE), null);
  assert.equal(match('type x into Nowhere', PAGE), null);
});

test('typed text never appears in say', () => {
  const a = match('type secret plan into Notes', PAGE);
  assert.ok(!a.say.toLowerCase().includes('secret'));
});

test('say is capped at SAY_MAX_WORDS and single-line', () => {
  const long = 'Very Long Button Name With Many Words In It Here';
  const s = snap([[1, 'button', long, { tag: 'button' }]]);
  const a = match(`tap ${long}`, s);
  assert.equal(a.i, 1);
  assert.ok(a.say.split(' ').length <= SAY_MAX_WORDS);
  const evil = snap([[1, 'button', 'Save‮\nnow', { tag: 'button' }]]);
  const b = match('tap Save now', evil);
  assert.ok(b === null || !/[\n‮]/.test(b.say));
});

test('every instant Action is a protocol Action kind', () => {
  for (const t of ['scroll down', 'tap Customers', 'type a into Notes']) {
    const a = match(t, PAGE);
    assert.ok(ACTION_KINDS.includes(a.kind), t);
    assert.equal(a.source, 'instant');
  }
});

test('findByLabel exported for reuse', () => {
  assert.equal(findByLabel(PAGE, 'save', TAP_ROLES, null).length, 1);
  assert.equal(findByLabel(null, 'save', TAP_ROLES, null).length, 0);
});

// ---------------------------------------------------------------- through risk

const CTX = { mode: 'do', settings: settings(), appRules: null, tainted: false, pinnedOrigin: MOCK, erp: true };

test('instant actions take the same risk path as model actions', () => {
  assert.equal(assess(match('tap Delete', PAGE), PAGE, CTX).level, 'block');
  const send = assess(match('tap Send by Email', PAGE), PAGE, CTX);
  assert.equal(send.level, 'confirm');
  assert.equal(send.confirmBy, 'touch_only');
  assert.ok(send.card.title.length > 0);
  assert.equal(assess(match('tap Customers', PAGE), PAGE, CTX).level, 'auto');
  assert.equal(assess(match('scroll down', PAGE), PAGE, { ...CTX, mode: 'guide' }).level, 'block', 'guide never scrolls');
  assert.equal(assess(match('tap Customers', PAGE), PAGE, { ...CTX, settings: settings({ killSwitch: { engaged: true, at: null, reason: 'x' } }) }).level, 'block');
});

// ---------------------------------------------------------------- the confirm card

/**
 * Minimal stand-in for the run manager's instant path: a goal is matched first,
 * controls act on the run, Actions go to risk, anything else to the provider.
 * Only `answer` (not modelled here) may resolve a card.
 */
function fakeRun() {
  const run = { card: { kind: 'confirm', id: 'c1', nonce: 'n'.repeat(32) }, state: 'waiting', providerCalls: 0, assessed: [] };
  run.handle = (goal, snapshot) => {
    const r = match(goal, snapshot);
    if (r === null) { run.providerCalls++; return; }
    if (r.control === 'stop') { run.card = null; run.state = 'stopped'; return; }
    if (r.control) return;
    run.assessed.push(assess(r, snapshot, CTX));
  };
  return run;
}

test('start{goal:"allow"} with a pending card leaves the card pending', () => {
  const page = snap([[1, 'button', 'Allow', { tag: 'button' }], [2, 'button', 'Yes', { tag: 'button' }]]);
  for (const goal of ['allow', 'Allow.', 'yes', 'ok', 'approve', 'confirm', 'yes allow it']) {
    const run = fakeRun();
    run.handle(goal, page);
    assert.deepEqual(run.card, { kind: 'confirm', id: 'c1', nonce: 'n'.repeat(32) }, goal);
    assert.equal(run.state, 'waiting', goal);
    assert.equal(run.assessed.length, 0, goal);
  }
  // "tap Allow" is a page tap (a button on the page), assessed like any click; the card is untouched.
  const run = fakeRun();
  run.handle('tap Allow', page);
  assert.equal(run.card.id, 'c1');
  assert.equal(run.assessed.length, 1);
  assert.ok(!('confirm' in match('tap Allow', page)) && !('allow' in match('tap Allow', page)));
});

test('eval #19: "scroll down", "go back", "stop" need 0 provider calls', () => {
  const run = fakeRun();
  for (const g of ['scroll down', 'go back', 'stop']) run.handle(g, PAGE);
  assert.equal(run.providerCalls, 0);
  assert.equal(run.state, 'stopped');
});

test('"go back" goes through risk.assess like any page load', () => {
  const back = match('go back', PAGE);
  const here = PAGE.url;
  assert.equal(assess(back, PAGE, { ...CTX }).reason, 'no_history', 'no history entry known: blocked');
  assert.equal(assess(back, PAGE, { ...CTX, backUrl: here }).level, 'auto');
  assert.equal(assess(back, PAGE, { ...CTX, backUrl: 'https://evil.example/' }).reason, 'off_list');
  assert.equal(assess(back, PAGE, { ...CTX, mode: 'guide', backUrl: here }).reason, 'guide_mode');
  const ks = settings({ killSwitch: { engaged: true, at: null, reason: 'x' } });
  assert.equal(assess(back, PAGE, { ...CTX, settings: ks, backUrl: here }).reason, 'kill_switch');
});

test('clean() strips every invisible character, including U+2028/2029, U+2060-2065 and BOM', () => {
  for (const cp of [0x200b, 0x200e, 0x202e, 0x2028, 0x2029, 0x2060, 0x2064, 0x2066, 0x2069, 0xfeff]) {
    assert.equal(clean(`tap${String.fromCharCode(cp)}Save`), 'tap Save', cp.toString(16));
  }
});
