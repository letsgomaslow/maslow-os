// Saved steps (WAVE2 §2.1, §2.2): locators from DOM and AT-SPI snapshots, and their resolution.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { locatorFor, resolveLocator, pathPatternOf, pathMatches, atspiPathOf } from '../lib/memory/locate.mjs';
import { domSnap, FORM, LIST, editorSnap, ERP } from './fixtures/memory-snapshots.mjs';

test('DOM: role, name and stable attributes; never position', () => {
  const snap = domSnap(FORM);
  const loc = locatorFor({ kind: 'click', i: 3 }, { snapshot: snap });
  assert.deepEqual(loc, {
    via: 'dom', role: 'button', name: 'Confirm', attrs: { tag: 'button', type: 'object', name: 'action_confirm' }, ordinal: 0, count: 1,
  });
  assert.equal(JSON.stringify(loc).includes('rect'), false);
  assert.deepEqual(resolveLocator(loc, snap), { i: 3 });
  // The same button elsewhere in a re-rendered page is found by what it is.
  const moved = domSnap([[7, 'button', 'Confirm', { tag: 'button', type: 'object', name: 'action_confirm' }], ...FORM.filter((e) => e[0] !== 3)]);
  assert.deepEqual(resolveLocator(loc, moved), { i: 7 });
});

test('DOM resolution: unique, then attrs, then ordinal only while the count holds; else ambiguous or missing', () => {
  const snap = domSnap(LIST);
  const del = locatorFor({ kind: 'click', i: 5 }, { snapshot: snap });
  assert.equal(del.attrs.ariaLabel, 'Delete all');
  assert.deepEqual(resolveLocator(del, snap), { i: 5 }, 'attrs pick one of two');

  const open2 = locatorFor({ kind: 'click', i: 2 }, { snapshot: snap });
  assert.deepEqual([open2.ordinal, open2.count], [1, 3]);
  assert.deepEqual(resolveLocator(open2, snap), { i: 2 });
  // One row fewer: the second "Open" may be another record now.
  assert.deepEqual(resolveLocator(open2, domSnap(LIST.filter((e) => e[0] !== 1))), { ambiguous: true });
  // Renamed: missing, never a near match.
  assert.deepEqual(resolveLocator(locatorFor({ kind: 'click', i: 3 }, { snapshot: domSnap(FORM) }),
    domSnap(FORM.map((e) => (e[0] === 3 ? [3, 'button', 'Approve', e[3]] : e)))), { missing: true });
  assert.deepEqual(resolveLocator({ via: 'brain' }, snap), { missing: true });
  assert.deepEqual(resolveLocator({ via: 'dom', role: 'button', name: '{s1}' }, snap), { missing: true });
});

test('kinds: nav, tools and brain steps', () => {
  const snap = domSnap(FORM);
  assert.deepEqual(locatorFor({ kind: 'key', key: 'Enter' }, { snapshot: snap }), { via: 'nav' });
  assert.deepEqual(locatorFor({ kind: 'navigate', link: 'start' }, { snapshot: snap }), { via: 'nav' });
  assert.equal(locatorFor({ kind: 'navigate', link: 4 }, { snapshot: snap }).name, 'Quotations');
  assert.deepEqual(locatorFor({ kind: 'tool', name: 'generate-design' }), { via: 'mcp', tool: 'generate-design' });
  assert.deepEqual(locatorFor({ kind: 'tool', name: 'add_shape' }, { toolVia: 'adapter' }), { via: 'adapter', tool: 'add_shape' });
  for (const kind of ['drag', 'scroll_at', 'erp_read', 'lookup', 'ask', 'focus_window']) {
    assert.deepEqual(locatorFor({ kind }, { snapshot: snap }), { via: 'brain' }, kind);
  }
  // A pixel click in Chrome (DOM hit-test label) and a redacted target go to the brain.
  assert.deepEqual(locatorFor({ kind: 'click_at', x: 1, y: 2 }, { snapshot: snap, label: { source: 'dom', text: 'Confirm' } }), { via: 'brain' });
  assert.deepEqual(locatorFor({ kind: 'click', i: 1 }, { snapshot: domSnap([[1, 'row', 'Acme [redacted]']]) }), { via: 'brain' });
});

test('AT-SPI: role/name path separates equal buttons; a pixel click keeps its AT-SPI label', () => {
  const snap = editorSnap();
  assert.deepEqual(atspiPathOf(snap, 5), [['frame', 'untitled'], ['dialog', 'save as'], ['push button', 'save']]);
  const loc = locatorFor({ kind: 'click', i: 5, effect: 'none' }, { snapshot: snap });
  assert.equal(loc.via, 'atspi');
  assert.deepEqual(loc.path, [['frame', 'untitled'], ['dialog', 'save as'], ['push button', 'save']]);
  assert.deepEqual(resolveLocator(loc, snap), { i: 5 });
  assert.deepEqual(resolveLocator(locatorFor({ kind: 'click', i: 3 }, { snapshot: snap }), snap), { i: 3 });
  assert.deepEqual(resolveLocator(loc, editorSnap({ renameSave: true })), { missing: true });

  const px = locatorFor({ kind: 'click_at', x: 9, y: 9 }, { snapshot: snap, label: { source: 'atspi', text: 'File name' } });
  assert.deepEqual(px, { via: 'atspi', role: null, name: 'File name', path: [], ordinal: 0, count: 1 });
  assert.deepEqual(resolveLocator(px, snap), { i: 6 });
  assert.deepEqual(locatorFor({ kind: 'click_at', x: 9, y: 9 }, { snapshot: snap, label: null }), { via: 'brain' });
});

test('path patterns: ids and values become *, query and fragment dropped', () => {
  assert.equal(pathPatternOf(`${ERP}/odoo/sales/42?debug=1#x`), '/odoo/sales/*');
  assert.equal(pathPatternOf(`${ERP}/odoo/sales/new`), '/odoo/sales/new');
  assert.equal(pathPatternOf(`${ERP}/c/acme-corp`, { values: ['acme-corp'] }), '/c/*');
  assert.equal(pathPatternOf(''), '');
  assert.equal(pathMatches('/odoo/sales/*', `${ERP}/odoo/sales/43`), true);
  assert.equal(pathMatches('/odoo/sales/*', `${ERP}/odoo/sales`), false);
  assert.equal(pathMatches('/odoo/sales/*', `${ERP}/odoo/crm/43`), false);
  assert.equal(pathMatches('', 'anything'), true);
});
