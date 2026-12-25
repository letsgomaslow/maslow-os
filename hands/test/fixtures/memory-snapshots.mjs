// Snapshot fixtures for the memory lane (saved steps): a mock-ERP quotation form in
// snapshot.mjs's DOM shape, and a text editor window in the desktop route's AT-SPI shape.

import { nodeRows } from '../../lib/server/desktop-target.mjs';

export const ERP = 'http://127.0.0.1:8765';

/**
 * A DOM snapshot from rows `[i, role, name, attrs]`.
 * @param {Array<[number, string, string, object?]>} els
 * @param {{url?:string, login?:boolean, title?:string}} [o]
 */
export function domSnap(els, { url = `${ERP}/odoo/sales/new`, login = false, title = 'New quotation' } = {}) {
  const _index = new Map();
  const elements = [];
  for (const [i, role, name, attrs = {}] of els) {
    elements.push([i, role, name, {}]);
    _index.set(i, { backendNodeId: 1000 + i, rect: { x: 10, y: 20 * i, w: 96, h: 40 }, attrs: { tag: 'div', ...attrs } });
  }
  return {
    url, origin: new URL(url).origin, title, viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false },
    canvas: false, login, elements, breadcrumb: 'Quotations › New', _index, frame: { targetId: 'T', sessionId: 'S', metrics: {} },
  };
}

/** The new-quotation form, before a customer is picked. */
export const FORM = [
  [1, 'combobox', 'Customer', { tag: 'input', type: 'text', name: 'partner_id' }],
  [2, 'button', 'Save', { tag: 'button', type: 'button', name: 'save' }],
  [3, 'button', 'Confirm', { tag: 'button', type: 'object', name: 'action_confirm' }],
  [4, 'link', 'Quotations', { tag: 'a', href: '/odoo/sales' }],
];

/** The form with the customer dropdown open on `customer`. */
export function formWithOptions(customers) {
  return [...FORM, ...customers.map((c, j) => [10 + j, 'option', c, { tag: 'li' }])];
}

/** A list with three equal "Open" buttons (ordinal tests). */
export const LIST = [
  [1, 'button', 'Open', { tag: 'button', name: 'open' }],
  [2, 'button', 'Open', { tag: 'button', name: 'open' }],
  [3, 'button', 'Open', { tag: 'button', name: 'open' }],
  [4, 'button', 'Delete', { tag: 'button', ariaLabel: 'Delete row' }],
  [5, 'button', 'Delete', { tag: 'button', ariaLabel: 'Delete all' }],
];

/**
 * A desktop-route snapshot (desktop-target.mjs) of a text editor: two "Save" buttons,
 * one in the header bar and one in a dialog.
 */
export function editorSnap({ renameSave = false } = {}) {
  const nodes = [
    { n: 1, ref: '0', role: 'frame', name: 'Untitled', rect: { x: 0, y: 0, w: 800, h: 600 }, states: [] },
    { n: 2, ref: '0.0', role: 'panel', name: 'Header', rect: { x: 0, y: 0, w: 800, h: 40 }, states: [] },
    { n: 3, ref: '0.0.1', role: 'push button', name: renameSave ? 'Store' : 'Save', rect: { x: 700, y: 5, w: 60, h: 30 }, states: [] },
    { n: 4, ref: '0.1', role: 'dialog', name: 'Save As', rect: { x: 200, y: 100, w: 400, h: 300 }, states: [] },
    { n: 5, ref: '0.1.0', role: 'push button', name: renameSave ? 'Store' : 'Save', rect: { x: 500, y: 350, w: 60, h: 30 }, states: [] },
    { n: 6, ref: '0.1.1', role: 'text', name: 'File name', rect: { x: 220, y: 150, w: 300, h: 30 }, states: ['editable', 'focused'] },
  ];
  const { elements, index } = nodeRows(nodes);
  const snap = { route: 'desktop', url: '', origin: 'cls:org.gnome.TextEditor', title: 'Untitled', elements };
  Object.defineProperty(snap, '_index', { value: index, enumerable: false });
  return snap;
}
