// Wave 2 lane `policy`: factsFor (design/WAVE2.md §3.2).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { factsFor } from '../lib/policy/facts.mjs';
import { isFactName } from '../lib/policy/rules.mjs';
import { evaluate } from '../lib/policy/evaluate.mjs';

const at = (y, mo, d, h, mi) => ({ now: () => new Date(y, mo - 1, d, h, mi).getTime() }); // local time

test('a CDP click: web app, origin, path without query, label, category and level', () => {
  const f = factsFor({ kind: 'click', i: 7 }, {
    route: 'cdp', snapshot: { url: 'https://www.canva.com/design/DAF1/edit?token=abc#x', elements: [[7, 'button', 'Share']] },
    target: { cls: 'chromium', appId: 'web:https://www.canva.com' },
    assessment: { level: 'confirm', category: 'outboundSend' }, audience: 'public', preset: { id: 'browser', access: 'browser' },
    profile: 'kiosk', tainted: false, clock: at(2026, 12, 19, 18, 5),
  });
  assert.equal(f.app, 'web:https://www.canva.com');
  assert.equal(f.origin, 'https://www.canva.com');
  assert.equal(f.path, '/design/DAF1/edit');
  assert.equal(f.cls, 'chromium');
  assert.equal(f.route, 'cdp');
  assert.equal(f.kind, 'click');
  assert.equal(f.label, 'Share', 'the element name when there is no hit-test read');
  assert.equal(f.category, 'outboundSend');
  assert.equal(f.level, 'confirm');
  assert.equal(f.effect, 'send', 'from the assessed category');
  assert.equal(f.audience, 'public');
  assert.equal(f.preset, 'browser');
  assert.equal(f.accessMode, 'browser');
  assert.equal(f.profile, 'kiosk');
  assert.equal(f.tainted, false);
  assert.equal(f.weekday, 'sat');
  assert.equal(f.time, '18:05');
  assert.equal(f.value, undefined);
  for (const k of Object.keys(f)) assert.ok(isFactName(k), `${k} is a fact name`);
  assert.equal(Object.getPrototypeOf(f), null);
});

test('a desktop step: cls app, hit-test label first, focused field, typed value as a number', () => {
  const ctx = {
    route: 'desktop', target: { cls: 'org.gnome.Calculator', appId: 'cls:org.gnome.Calculator', title: 'Calc' },
    label: { source: 'atspi', text: 'Apply discount' }, element: { name: 'ignored' }, focusedLabel: { text: 'Discount (%)' },
    assessment: { level: 'auto', category: 'standardInput' }, accessMode: 'full_desktop', preset: 'staff_desktop',
    clock: at(2026, 12, 21, 9, 0),
  };
  const f = factsFor({ kind: 'type_text', text: ' 15 ', effect: 'edit' }, ctx);
  assert.equal(f.app, 'cls:org.gnome.Calculator');
  assert.equal(f.origin, undefined);
  assert.equal(f.label, 'Apply discount');
  assert.equal(f.field, 'Discount (%)');
  assert.equal(f.value, 15);
  assert.equal(f.effect, 'edit');
  assert.equal(f.preset, 'staff_desktop');
  assert.equal(f.accessMode, 'full_desktop');
  assert.equal(f.weekday, 'mon');
  assert.equal(f.time, '09:00');
  assert.equal(factsFor({ kind: 'type_text', text: '1,500.50' }, ctx).value, 1500.5);
  assert.equal(factsFor({ kind: 'type_text', text: '-2.5' }, ctx).value, -2.5);
  assert.equal(factsFor({ kind: 'type_text', text: '10%' }, ctx).value, '10%');
  assert.equal(factsFor({ kind: 'type_text', text: '' }, ctx).value, undefined);
  assert.equal(factsFor({ kind: 'press', combo: 'ctrl+v', text: 'x' }, ctx).value, undefined, 'only typing has a value');
  assert.equal(factsFor({ kind: 'click_at', x: 1, y: 2 }, { ...ctx, label: 'Plain string label' }).label, 'Plain string label');
});

test('effect: declared, raised by the assessed category, adapter tool effect', () => {
  const ctx = (category) => ({ route: 'desktop', target: { cls: 'x' }, assessment: { level: 'confirm', category } });
  assert.equal(factsFor({ kind: 'click_at', effect: 'none' }, ctx('outboundSend')).effect, 'send');
  assert.equal(factsFor({ kind: 'click_at', effect: 'edit' }, ctx('permanentDeletion')).effect, 'delete');
  assert.equal(factsFor({ kind: 'click_at', effect: 'publish' }, ctx('outboundSend')).effect, 'publish');
  assert.equal(factsFor({ kind: 'click_at', effect: 'none' }, ctx('standardInput')).effect, 'none');
  assert.equal(factsFor({ kind: 'click_at', effect: 'bogus' }, ctx('standardInput')).effect, undefined);
  assert.equal(factsFor({ kind: 'tool', name: 'excalidraw_add' }, { ...ctx('standardInput'), toolRisk: () => ({ effect: 'edit' }) }).effect, 'edit');
});

test('MCP: from mcpTool or toolRisk; server, tool, args one level deep, capped', () => {
  const args = { title: 'Q4', n: 3, ok: true, nested: { a: 'x', b: { deep: 1 }, list: ['p', 'q', { o: 1 }] }, 'bad key!': 'y', obj: null };
  const f = factsFor({ kind: 'tool', name: 'canva__create', args }, { toolRisk: () => ({ mcp: true, server: 'canva', tool: 'generate-design', cls: 'edit', category: 'recordWrite', level: 'confirm' }) });
  assert.equal(f.app, 'mcp:canva');
  assert.equal(f.server, 'canva');
  assert.equal(f.tool, 'generate-design');
  assert.equal(f.effect, 'edit');
  assert.equal(f.origin, undefined);
  assert.equal(f['args.title'], 'Q4');
  assert.equal(f['args.n'], 3);
  assert.equal(f['args.ok'], true);
  assert.equal(f['args.nested.a'], 'x');
  assert.deepEqual(f['args.nested.list'], ['p', 'q']);
  assert.equal(f['args.nested.b'], undefined, 'no deeper than one level');
  assert.ok(!Object.keys(f).some((k) => k.includes('bad key')));
  const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i]));
  const g = factsFor({ kind: 'tool', args: many }, { mcpTool: { server: 's', tool: 't', cls: 'read' } });
  assert.equal(Object.keys(g).filter((k) => k.startsWith('args.')).length, 64);
  // args are only read for tools
  assert.equal(factsFor({ kind: 'click', args: { a: 1 } }, {})['args.a'], undefined);
  // the wave-1 toolRisk without server/cls still gives an effect from the category
  const w1 = factsFor({ kind: 'tool', name: 'x' }, { toolRisk: () => ({ mcp: true, category: 'outboundSend', level: 'confirm', label: 'X', tool: 'send' }) });
  assert.equal(w1.effect, 'send');
  assert.equal(w1.tool, 'send');
  assert.equal(w1.app, undefined);
});

test('ERP model from the page, or given', () => {
  const f = factsFor({ kind: 'click', i: 1 }, { route: 'cdp', erp: true, snapshot: { url: 'https://erp.example/odoo/sale.order/42' } });
  assert.equal(f.erpModel, 'sale.order');
  assert.equal(factsFor({ kind: 'click' }, { erpModel: 'res.partner' }).erpModel, 'res.partner');
  assert.equal(factsFor({ kind: 'click' }, { erp: false, snapshot: { url: 'https://erp.example/odoo/sale.order/42' } }).erpModel, undefined);
});

test('odd input: no action, no ctx, bad URLs, a bad clock', () => {
  const f = factsFor(null, null);
  assert.equal(f.kind, undefined);
  assert.ok(typeof f.time === 'string' && typeof f.weekday === 'string');
  assert.equal(factsFor({ kind: 'click' }, { snapshot: { url: 'javascript:alert(1)' } }).origin, undefined);
  assert.equal(factsFor({ kind: 'click' }, { snapshot: { url: 'not a url' } }).app, undefined);
  const bad = factsFor({ kind: 'click' }, { clock: { now: () => NaN } });
  assert.equal(bad.time, undefined);
  assert.equal(factsFor({ kind: 'click' }, { audience: 'everyone' }).audience, undefined);
});

test('review wave 2 #7: a DOM type {i} names element i as the field, not whatever had focus', () => {
  const snapshot = { url: 'https://erp.example/odoo/sales/7', elements: [[3, 'textbox', 'Customer'], [9, 'spinbutton', 'Discount (%)']] };
  const ctx = { route: 'cdp', snapshot, focusedLabel: 'Customer', assessment: { level: 'auto', category: 'standardInput' } };
  const f = factsFor({ kind: 'type', i: 9, text: '25' }, ctx);
  assert.equal(f.field, 'Discount (%)');
  assert.equal(f.value, 25);
  assert.equal(factsFor({ kind: 'type', i: 9, text: '25' }, { ...ctx, focusedLabel: null }).field, 'Discount (%)', 'nothing focused');
  assert.equal(factsFor({ kind: 'type', i: 9, text: '25' }, { ...ctx, element: { name: 'Discount %' } }).field, 'Discount %', 'the resolved element first');
  assert.equal(factsFor({ kind: 'type', i: 42, text: '25' }, ctx).field, undefined, 'an unknown element is no field, never the focused one');
  assert.equal(factsFor({ kind: 'type_text', text: '25' }, ctx).field, 'Customer', 'blind typing goes to the focused field');
  // the shipped "Discounts over 10% need a manager" rule now fires on the CDP route
  const set = { broken: [], rules: [{ id: 'discount-over-10', title: 'Discounts', path: '/p/d.md', then: 'confirm', when: { field: { contains: 'discount' }, value: { gt: 10 } } }] };
  assert.equal(evaluate(f, set).level, 'confirm');
  assert.equal(evaluate(f, set).rule.id, 'discount-over-10');
  assert.equal(evaluate(factsFor({ kind: 'type', i: 9, text: '5' }, ctx), set).level, null, '5% is fine');
});
