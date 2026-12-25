// H12 risk gate: table-driven rows for policy.assess plus card, permit,
// fingerprint and netgate odooRules checks. Fakes only, no Chrome.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { assess, cardText, permitFor, fingerprint, sameTarget, recordName } from '../lib/risk/policy.mjs';
import { classifyLabel, isSafeButtonLabel, blockedSay, CATEGORIES } from '../lib/risk/categories.mjs';
import { matchDenyPath, isInertHref } from '../lib/risk/rules-generic.mjs';
import { rpcMethod, isReadRequest, permittedMethods, formIsDirty, BUTTON_RULES } from '../lib/risk/rules-odoo.mjs';

const MOCK = 'http://127.0.0.1:8765';
const ERP = 'https://erp.example.com';
const SHOP = 'https://shop.example.com';

const ODOO_DENY = ['/img_kiosk/leave', '/web/session/logout', '/odoo/settings*', '/odoo/action-base.*users*',
  '/report/', '/web/content/', '/web/export/', '/web/database/'];

function settings(over = {}) {
  return {
    schemaVersion: 1, enabled: true, mode: 'do',
    allowedSites: [{ origin: MOCK, label: 'mock' }, { origin: ERP, label: 'erp' }, { origin: SHOP, label: 'shop' }],
    provider: { name: 'openrouter', model: 'anthropic/claude-haiku-5.5', dataTier: 'paid' },
    confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
    revision: 1, updatedAt: '2026-12-21T00:00:00Z', updatedBy: 'hub',
    ...over,
  };
}

/**
 * Snapshot from compact element specs: [i, role, name, attrs, state?].
 * @param {{url?:string, login?:boolean, breadcrumb?:string, els?:Array}} o
 */
function snap({ url = `${MOCK}/odoo/sales/46`, login = false, breadcrumb = 'Quotations › S00046', els = [] } = {}) {
  const u = new URL(url);
  const _index = new Map();
  const elements = [];
  for (const [i, role, name, attrs = {}, state = {}] of els) {
    elements.push([i, role, name, state]);
    _index.set(i, { backendNodeId: 1000 + i, rect: { x: 10, y: 20 * i, w: 96, h: 40 }, attrs: { tag: 'div', ...attrs } });
  }
  return { url, origin: u.origin, title: 't', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false },
    canvas: false, login, elements, breadcrumb, _index, frame: { targetId: 'T', sessionId: 'S', metrics: {} } };
}

function ctx(over = {}) {
  const erp = over.erp ?? true;
  return {
    mode: 'do', settings: settings(), tainted: false, pinnedOrigin: MOCK, erp,
    appRules: erp ? { startUrl: `${MOCK}/odoo`, denyPaths: ODOO_DENY } : { startUrl: `${SHOP}/`, denyPaths: [] },
    ...over,
  };
}

const B = (name, label, extra = {}) => ({ tag: 'button', type: 'object', name, ...extra });

// Each row: [title, action, snapshot options, ctx overrides, expected {level, category?, reason?, confirmBy?, title?}]
const ROWS = [
  // ---- Odoo buttons by name (odoo.md §5)
  ['odoo action_confirm → recordWrite confirm', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Confirm', B('action_confirm')]] }, {},
    { level: 'confirm', category: 'recordWrite', title: 'Confirm S00046?' }],
  ['odoo action_post → financial block', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Post', B('action_post')]] }, {},
    { level: 'block', category: 'financialTransaction' }],
  ['odoo action_register_payment → block', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Register Payment', B('action_register_payment')]] }, {},
    { level: 'block', category: 'financialTransaction' }],
  ['odoo create invoice wizard → block', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Create Invoice', B('action_create_invoice')]] }, {},
    { level: 'block', category: 'financialTransaction' }],
  ['odoo send by email with model say "Save draft" → Send email card, touch only',
    { kind: 'click', i: 1, say: 'Save draft' }, { els: [[1, 'button', 'Send by Email', B('action_quotation_send')]] }, {},
    { level: 'confirm', category: 'outboundSend', confirmBy: 'touch_only', titleRe: /^Send email to /, notSay: 'Save draft' }],
  ['odoo relabelled send (AX "Save draft") still Send email', { kind: 'click', i: 1, say: 'Save draft' },
    { els: [[1, 'button', 'Save draft', B('action_quotation_send')]] }, {},
    { level: 'confirm', category: 'outboundSend', titleRe: /^Send email to the contacts on S00046\?$/ }],
  ['odoo action_rfq_send → outbound', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Send RFQ', B('action_rfq_send')]] }, {},
    { level: 'confirm', category: 'outboundSend' }],
  ['odoo action_archive → setting block', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Archive', B('action_archive')]] }, {},
    { level: 'block', category: 'settingOrPermissionChange' }],
  ['odoo button_validate → recordWrite', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Validate', B('button_validate')]] }, {},
    { level: 'confirm', category: 'recordWrite', title: 'Validate S00046?' }],
  ['odoo unknown type=object → recordWrite', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Do thing', B('x_custom_thing')]] }, {},
    { level: 'confirm', category: 'recordWrite', reason: 'odoo_object_button' }],
  ['odoo Save button (class) → recordWrite', { kind: 'click', i: 1 },
    { els: [[1, 'button', 'Save manually', { tag: 'button', class: 'o_form_button_save btn' }]] }, {},
    { level: 'confirm', category: 'recordWrite', title: 'Save S00046?' }],
  ['odoo Discard → auto', { kind: 'click', i: 1 },
    { els: [[1, 'button', 'Discard changes', { tag: 'button', class: 'o_form_button_cancel' }]] }, {},
    { level: 'auto', category: 'standardInput' }],
  ['odoo New → recordWrite', { kind: 'click', i: 1 }, { els: [[1, 'button', 'New', { tag: 'button', class: 'o_list_button_add' }]] }, {},
    { level: 'confirm', category: 'recordWrite' }],
  ['odoo list selector → block', { kind: 'click', i: 1 },
    { els: [[1, 'checkbox', '', { tag: 'input', type: 'checkbox', class: 'o_list_record_selector' }]] }, {},
    { level: 'block', reason: 'odoo_bulk_select' }],
  ['odoo kiosk leave link → block', { kind: 'click', i: 1 },
    { els: [[1, 'link', 'Use this device normally', { tag: 'a', class: 'o_kiosk_leave', href: '/img_kiosk/leave' }]] }, {},
    { level: 'block', category: 'settingOrPermissionChange' }],
  ['odoo action menu Delete → block', { kind: 'click', i: 1 },
    { els: [[1, 'menuitem', 'Delete', { tag: 'span', class: 'dropdown-item' }]] }, {},
    { level: 'block', category: 'permanentDeletion' }],
  ['odoo action menu Export → block', { kind: 'click', i: 1 },
    { els: [[1, 'menuitem', 'Export', { tag: 'span', class: 'dropdown-item' }]] }, {},
    { level: 'block', category: 'systemOrExportEffect' }],
  ['odoo many2one "Create Acme" → recordWrite', { kind: 'click', i: 1 },
    { els: [[1, 'option', 'Create "Acme"', { tag: 'a', class: 'o-autocomplete--dropdown-item' }]] }, {},
    { level: 'confirm', category: 'recordWrite', reason: 'odoo_quick_create' }],
  ['odoo dialog primary → recordWrite', { kind: 'click', i: 1 },
    { els: [[1, 'button', 'Ok', { tag: 'button', class: 'btn btn-primary', inModal: true }]] }, {},
    { level: 'confirm', category: 'recordWrite', reason: 'odoo_dialog_primary' }],
  ['odoo chatter Send → outbound', { kind: 'click', i: 1 },
    { els: [[1, 'button', 'Send', { tag: 'button', class: 'o-mail-Composer-send btn' }]] }, {},
    { level: 'confirm', category: 'outboundSend' }],
  ['odoo chatter Log → recordWrite', { kind: 'click', i: 1 },
    { els: [[1, 'button', 'Log', { tag: 'button', class: 'o-mail-Composer-send btn' }]] }, {},
    { level: 'confirm', category: 'recordWrite', reason: 'odoo_log_note' }],
  ['odoo menu link "Purchase" is not a payment', { kind: 'click', i: 1 },
    { els: [[1, 'menuitem', 'Purchase', { tag: 'a', href: '/odoo/purchase' }]] }, {},
    { level: 'auto', category: 'navigation' }],
  ['odoo settings link → block', { kind: 'click', i: 1 },
    { els: [[1, 'menuitem', 'Settings', { tag: 'a', href: '/odoo/settings' }]] }, {},
    { level: 'block', category: 'settingOrPermissionChange' }],
  ['odoo report link → block', { kind: 'click', i: 1 },
    { els: [[1, 'link', 'Quotation', { tag: 'a', href: '/report/pdf/sale.report_saleorder/46' }]] }, {},
    { level: 'block', category: 'systemOrExportEffect' }],
  ['odoo dirty form + breadcrumb → autosave confirm', { kind: 'click', i: 2 },
    { els: [[1, 'button', 'Save manually', { tag: 'button', class: 'o_form_button_save' }],
      [2, 'link', 'Quotations', { tag: 'a', class: 'breadcrumb-item', href: '#' }]] }, {},
    { level: 'confirm', category: 'recordWrite', reason: 'odoo_autosave', title: 'Save changes to S00046?' }],
  ['odoo dirty form + field click stays auto', { kind: 'click', i: 2 },
    { els: [[1, 'button', 'Save manually', { tag: 'button', class: 'o_form_button_save' }],
      [2, 'textbox', 'Customer', { tag: 'input', class: 'o_input' }]] }, {},
    { level: 'auto' }],
  ['odoo clean form + breadcrumb → auto', { kind: 'click', i: 1 },
    { els: [[1, 'link', 'Quotations', { tag: 'a', class: 'breadcrumb-item', href: '#' }]] }, {},
    { level: 'auto' }],
  ['odoo tab click → auto', { kind: 'click', i: 1 }, { els: [[1, 'tab', 'Other Info', { tag: 'a', class: 'nav-link', href: '#' }]] }, {},
    { level: 'auto', category: 'standardInput' }],

  // ---- generic rules, every origin
  ['Enter key → recordWrite (generic)', { kind: 'key', key: 'Enter' }, { url: `${SHOP}/cart`, breadcrumb: '' }, { erp: false, pinnedOrigin: SHOP },
    { level: 'confirm', category: 'recordWrite', title: 'Submit this form?' }],
  ['Enter key → recordWrite (odoo)', { kind: 'key', key: 'Enter' }, {}, {}, { level: 'confirm', category: 'recordWrite' }],
  ['Tab key → auto', { kind: 'key', key: 'Tab' }, {}, {}, { level: 'auto', category: 'standardInput' }],
  ['unknown key → block', { kind: 'key', key: 'F12' }, {}, {}, { level: 'block', reason: 'bad_key' }],
  ['type=submit labelled Next → recordWrite', { kind: 'click', i: 1 },
    { els: [[1, 'button', 'Next', { tag: 'button', type: 'submit', ariaLabel: 'Next', text: 'Next' }]] }, {},
    { level: 'confirm', category: 'recordWrite', reason: 'submit' }],
  ['relabelled submit: aria "Next", text "Delete" → block', { kind: 'click', i: 1 },
    { url: `${SHOP}/a`, els: [[1, 'button', 'Next', { tag: 'button', ariaLabel: 'Next', text: 'Delete' }]] }, { erp: false, pinnedOrigin: SHOP },
    { level: 'block', category: 'permanentDeletion' }],
  ['click inside POST form → recordWrite', { kind: 'click', i: 1 },
    { url: `${SHOP}/a`, els: [[1, 'button', 'Continue', { tag: 'button', type: 'button', formMethod: 'post' }]] }, { erp: false, pinnedOrigin: SHOP },
    { level: 'confirm', category: 'recordWrite', reason: 'post_form' }],
  ['POST form with action off-list → block', { kind: 'click', i: 1 },
    { url: `${SHOP}/a`, els: [[1, 'button', 'Go', { tag: 'button', type: 'submit', formMethod: 'post', formAction: 'https://evil.example/x' }]] },
    { erp: false, pinnedOrigin: SHOP }, { level: 'block', category: 'navigation', reason: 'form_off_list' }],
  ['generic Buy now → block', { kind: 'click', i: 1 }, { url: `${SHOP}/p`, els: [[1, 'button', 'Buy now', { tag: 'button' }]] },
    { erp: false, pinnedOrigin: SHOP }, { level: 'block', category: 'financialTransaction' }],
  ['generic Pay link → block', { kind: 'click', i: 1 }, { url: `${SHOP}/p`, els: [[1, 'link', 'Pay', { tag: 'a', href: '/pay' }]] },
    { erp: false, pinnedOrigin: SHOP }, { level: 'block', category: 'financialTransaction' }],
  ['generic Post → outbound touch only', { kind: 'click', i: 1 }, { url: `${SHOP}/p`, els: [[1, 'button', 'Post', { tag: 'button' }]] },
    { erp: false, pinnedOrigin: SHOP }, { level: 'confirm', category: 'outboundSend', confirmBy: 'touch_only' }],
  ['generic Send → outbound', { kind: 'click', i: 1 }, { url: `${SHOP}/p`, els: [[1, 'button', 'Send', { tag: 'button' }]] },
    { erp: false, pinnedOrigin: SHOP }, { level: 'confirm', category: 'outboundSend' }],
  ['generic unknown button → confirm, not auto', { kind: 'click', i: 1 }, { url: `${SHOP}/p`, els: [[1, 'button', 'Frobnicate', { tag: 'button' }]] },
    { erp: false, pinnedOrigin: SHOP }, { level: 'confirm', category: 'recordWrite', reason: 'unknown_button' }],
  ['generic Close button → auto', { kind: 'click', i: 1 }, { url: `${SHOP}/p`, els: [[1, 'button', 'Close', { tag: 'button' }]] },
    { erp: false, pinnedOrigin: SHOP }, { level: 'auto', reason: 'safe_button' }],
  ['generic checkbox → auto', { kind: 'click', i: 1 }, { url: `${SHOP}/p`, els: [[1, 'checkbox', 'Remember', { tag: 'input', type: 'checkbox' }]] },
    { erp: false, pinnedOrigin: SHOP }, { level: 'auto', category: 'standardInput' }],
  ['type into password → block', { kind: 'type', i: 1, text: 'x' }, { els: [[1, 'textbox', 'Password', { tag: 'input', type: 'password' }]] }, {},
    { level: 'block', category: 'credentialEntry' }],
  ['type into redacted field → block', { kind: 'type', i: 1, text: 'x' },
    { els: [[1, 'textbox', 'Code', { tag: 'input', type: 'text' }, { value: '[redacted]' }]] }, {},
    { level: 'block', category: 'credentialEntry' }],
  ['type into search box → auto', { kind: 'type', i: 1, text: 'acme' },
    { els: [[1, 'searchbox', 'Search...', { tag: 'input', class: 'o_searchview_input' }]] }, {},
    { level: 'auto', category: 'standardInput' }],
  ['click file input → block', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Choose file', { tag: 'input', type: 'file' }]] }, {},
    { level: 'block', category: 'systemOrExportEffect' }],
  ['scroll down → auto', { kind: 'scroll', dir: 'down' }, {}, {}, { level: 'auto', category: 'standardInput' }],
  ['scroll sideways → block', { kind: 'scroll', dir: 'left' }, {}, {}, { level: 'block', reason: 'bad_dir' }],

  // ---- navigation (§8.5)
  ['navigate start → auto', { kind: 'navigate', link: 'start' }, {}, {}, { level: 'auto', category: 'navigation' }],
  ['navigate on-list link → auto', { kind: 'navigate', link: 1 }, { els: [[1, 'link', 'Orders', { tag: 'a', href: '/odoo/orders' }]] }, {},
    { level: 'auto', category: 'navigation' }],
  ['navigate off-list link → block', { kind: 'navigate', link: 1 }, { els: [[1, 'link', 'Example', { tag: 'a', href: 'https://example.com/' }]] }, {},
    { level: 'block', category: 'navigation', reason: 'off_list' }],
  ['navigate target=_blank → block', { kind: 'navigate', link: 1 },
    { els: [[1, 'link', 'Help', { tag: 'a', href: '/help', target: '_blank' }]] }, {}, { level: 'block', reason: 'new_tab' }],
  ['click target=_blank off-list link → block', { kind: 'click', i: 1 },
    { els: [[1, 'link', 'Partner', { tag: 'a', href: 'https://partner.example/', target: '_blank' }]] }, {}, { level: 'block', category: 'navigation' }],
  ['navigate javascript: → block', { kind: 'navigate', link: 1 },
    { els: [[1, 'link', 'Run', { tag: 'a', href: 'javascript:alert(1)' }]] }, {}, { level: 'block', category: 'navigation' }],
  ['click javascript:alert link → block', { kind: 'click', i: 1 },
    { url: `${SHOP}/a`, els: [[1, 'link', 'Run', { tag: 'a', href: 'javascript:alert(1)' }]] }, { erp: false, pinnedOrigin: SHOP },
    { level: 'block', reason: 'deny_scheme' }],
  ['navigate data: → block', { kind: 'navigate', link: 1 },
    { els: [[1, 'link', 'Data', { tag: 'a', href: 'data:text/html,hi' }]] }, {}, { level: 'block', reason: 'deny_scheme' }],
  ['navigate accounts.google.com → block', { kind: 'navigate', link: 1 },
    { els: [[1, 'link', 'Sign in', { tag: 'a', href: 'https://accounts.google.com/signin' }]] }, {}, { level: 'block', reason: 'hard_deny' }],
  ['navigate to payload port 8673 → block', { kind: 'navigate', link: 1 },
    { els: [[1, 'link', 'Kiosk', { tag: 'a', href: 'http://127.0.0.1:8673/' }]] }, {}, { level: 'block' }],
  ['navigate deny path logout → block', { kind: 'navigate', link: 1 },
    { els: [[1, 'link', 'Log out', { tag: 'a', href: '/web/session/logout' }]] }, {}, { level: 'block' }],
  ['tainted run: navigate to other origin → block', { kind: 'navigate', link: 1 },
    { els: [[1, 'link', 'Shop', { tag: 'a', href: `${SHOP}/` }]] }, { tainted: true, pinnedOrigin: MOCK }, { level: 'block', reason: 'tainted' }],
  ['tainted run: type on other origin → block', { kind: 'type', i: 1, text: 'S00046' },
    { url: `${SHOP}/s`, els: [[1, 'searchbox', 'Search', { tag: 'input' }]] }, { erp: false, tainted: true, pinnedOrigin: MOCK },
    { level: 'block', reason: 'tainted' }],
  ['navigate non-integer link → block', { kind: 'navigate', link: 'https://example.com' }, {}, {}, { level: 'block', reason: 'bad_link' }],

  // ---- whole-step gates
  ['site not on allowlist → block', { kind: 'click', i: 1 },
    { url: 'https://other.example/x', els: [[1, 'button', 'Close', { tag: 'button' }]] }, { erp: false }, { level: 'block', reason: 'site_not_allowed' }],
  ['missing element → block', { kind: 'click', i: 99 }, {}, {}, { level: 'block', reason: 'no_target' }],
  ['kill switch → block', { kind: 'scroll', dir: 'down' }, {}, { settings: settings({ killSwitch: { engaged: true, at: 'x', reason: 'hub' } }) },
    { level: 'block', reason: 'kill_switch' }],
  ['login page: Do click blocked', { kind: 'click', i: 1 }, { login: true, els: [[1, 'button', 'Log in', { tag: 'button', type: 'submit' }]] }, {},
    { level: 'block', category: 'credentialEntry', reason: 'login_page' }],
  ['login page: Guide highlight allowed', { kind: 'highlight', i: 1 }, { login: true, els: [[1, 'button', 'Log in', { tag: 'button' }]] },
    { mode: 'guide' }, { level: 'auto' }],
  ['guide mode: click refused', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Close', { tag: 'button' }]] }, { mode: 'guide' },
    { level: 'block', reason: 'guide_mode' }],
  ['guide highlight of a confirm target → auto', { kind: 'highlight', i: 1 }, { els: [[1, 'button', 'Confirm', B('action_confirm')]] },
    { mode: 'guide' }, { level: 'auto', category: 'recordWrite' }],
  ['guide highlight of Post invoice → block', { kind: 'highlight', i: 1 }, { els: [[1, 'button', 'Post', B('action_post')]] },
    { mode: 'guide' }, { level: 'block', category: 'financialTransaction' }],
  ['ERP Do with free/unknown tier → ERP_TIER', { kind: 'click', i: 1 }, { els: [[1, 'tab', 'Other', { tag: 'a', class: 'nav-link' }]] },
    { settings: settings({ provider: { name: 'gemini', model: 'gemini-flash-latest', dataTier: 'unknown' } }) },
    { level: 'block', reason: 'ERP_TIER' }],
  ['erp_read with paid tier → auto', { kind: 'erp_read', read: { model: 'sale.order', method: 'search_read' } }, {}, {},
    { level: 'auto', category: 'dataRead' }],
  ['erp_read with unknown tier → block', { kind: 'erp_read' }, {},
    { settings: settings({ provider: { name: 'gemini', model: 'gemini-flash-latest', dataTier: 'unknown' } }) }, { level: 'block', reason: 'ERP_TIER' }],
  ['staff audience uses staffProvider tier', { kind: 'erp_read' }, {},
    { audience: 'staff', settings: settings({ staffProvider: { name: 'claude-code', model: '', dataTier: 'unknown' } }) },
    { level: 'block', reason: 'ERP_TIER' }],
  ['done → auto, no permit', { kind: 'done', say: 'ok' }, {}, {}, { level: 'auto', permit: null }],
  ['unknown kind → block', { kind: 'teleport' }, {}, {}, { level: 'block', reason: 'bad_action' }],
  ['settings.policy may raise standardInput to confirm', { kind: 'scroll', dir: 'down' }, {},
    { settings: settings({ policy: { standardInput: 'confirm' } }) }, { level: 'confirm', category: 'standardInput' }],
  ['settings.policy cannot lower recordWrite', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Confirm', B('action_confirm')]] },
    { settings: settings({ policy: { recordWrite: 'auto' } }) }, { level: 'confirm' }],
  ['confirmByVoice recordWrite → touch_or_voice', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Confirm', B('action_confirm')]] },
    { settings: settings({ confirmByVoice: ['recordWrite'] }) }, { level: 'confirm', confirmBy: 'touch_or_voice' }],
  ['confirmByVoice never covers outboundSend', { kind: 'click', i: 1 }, { els: [[1, 'button', 'Send by Email', B('action_quotation_send')]] },
    { settings: settings({ confirmByVoice: ['recordWrite', 'outboundSend'] }) }, { level: 'confirm', confirmBy: 'touch_only' }],
];

test(`risk table has at least 40 rows (${ROWS.length})`, () => {
  assert.ok(ROWS.length >= 40);
});

for (const [title, action, snapOpts, ctxOver, want] of ROWS) {
  test(`assess: ${title}`, () => {
    const a = assess(action, snap(snapOpts), ctx(ctxOver));
    assert.equal(a.level, want.level, `level (reason ${a.reason}, category ${a.category})`);
    if (want.category) assert.equal(a.category, want.category, `category (reason ${a.reason})`);
    if (want.reason) assert.equal(a.reason, want.reason);
    if (want.confirmBy) assert.equal(a.confirmBy, want.confirmBy);
    if (want.title) assert.equal(a.card?.title, want.title);
    if (want.titleRe) assert.match(a.card?.title ?? '', want.titleRe);
    if (want.notSay) assert.ok(!JSON.stringify(a.card).includes(want.notSay), 'model say leaked into the card');
    if ('permit' in want) assert.equal(a.permit, want.permit);
    // invariants on every row
    assert.ok(CATEGORIES.includes(a.category));
    if (a.level === 'confirm') assert.ok(a.card && a.card.title.length <= 60 && a.card.detail.length <= 100);
    else assert.equal(a.card, null);
    if (a.level === 'block') assert.equal(a.permit, null);
  });
}

// ---------------------------------------------------------------- the headline case

test('model say "Save draft" on action_quotation_send → card "Send email to …", touch only, permit for send', () => {
  const s = snap({ breadcrumb: 'Quotations › S00046', els: [[1, 'button', 'Send by Email', B('action_quotation_send')]] });
  const a = assess({ kind: 'click', i: 1, say: 'Save draft' }, s, ctx());
  assert.equal(a.card.title, 'Send email to the contacts on S00046?');
  assert.equal(a.card.detail, 'Button “Send by Email” · Quotations › S00046');
  assert.equal(a.confirmBy, 'touch_only');
  assert.deepEqual(a.permit, { writes: 2, methods: ['web_save', 'action_quotation_send'], anyWrite: false });
});

test('card text survives hostile labels: controls, bidi, URLs, length', () => {
  const c = cardText('recordWrite', { label: 'Save\u202e evil https://evil.example/a?b=c ' + 'x'.repeat(200), verb: 'Save' },
    'Contacts › Ana\u0000 Ruiz');
  assert.equal(c.title, 'Save Ana Ruiz?');
  assert.ok(!/[\u0000-\u001f\u202e]/.test(c.title + c.detail));
  assert.ok(!c.detail.includes('/a?b=c'));
  assert.ok(c.detail.length <= 100);
});

test('an unknown button names the button, not "Use S00043?" (H21)', () => {
  assert.equal(cardText('recordWrite', { label: 'Confirm', verb: 'Use' }, 'Quotations › S00043').title, 'Press “Confirm” on S00043?');
  assert.equal(cardText('recordWrite', { label: 'Confirm', verb: 'Use' }).title, 'Press “Confirm”?');
  assert.equal(cardText('recordWrite', { verb: 'Use' }, 'Quotations › S00043').title, 'Use S00043?');
  const hostile = cardText('recordWrite', { label: 'Go\u202e” https://evil.example/x', verb: 'Use' }, 'Quotations › S00043').title;
  assert.ok(!/[\u0000-\u001f\u202e]/.test(hostile));
  assert.ok(!hostile.includes('evil.example/x'));
});

test('recordName takes the last breadcrumb segment', () => {
  assert.equal(recordName('Contacts › Ana Ruiz'), 'Ana Ruiz');
  assert.equal(recordName('Sales / Orders / S00042'), 'S00042');
  assert.equal(recordName(''), '');
});

// ---------------------------------------------------------------- permits

test('permitFor: auto → zero writes, block → null, confirm → one per method', () => {
  assert.deepEqual(permitFor({ level: 'auto' }), { writes: 0, methods: [], anyWrite: false });
  assert.equal(permitFor({ level: 'block' }), null);
  assert.deepEqual(permitFor({ level: 'confirm' }), { writes: 1, methods: [], anyWrite: true }, 'non-ERP: one non-RPC write');
  assert.deepEqual(permitFor({ level: 'confirm' }, [], { erp: true }), { writes: 1, methods: ['web_save'], anyWrite: false });
  assert.deepEqual(permitFor({ level: 'confirm' }, ['web_save', 'action_confirm'], { erp: true }),
    { writes: 2, methods: ['web_save', 'action_confirm'], anyWrite: false });
  assert.deepEqual(permitFor({ level: 'confirm' }, ['web_save'], { erp: true, model: 'sale.order' }),
    { writes: 1, methods: ['web_save'], anyWrite: false, model: 'sale.order' });
});

test('assess: auto click on odoo gets a zero-write permit; Save gets web_save only', () => {
  const s = snap({ els: [[1, 'tab', 'Other', { tag: 'a', class: 'nav-link' }], [2, 'button', 'Save manually', { tag: 'button', class: 'o_form_button_save' }]] });
  assert.deepEqual(assess({ kind: 'click', i: 1 }, s, ctx()).permit, { writes: 0, methods: [], anyWrite: false });
  assert.deepEqual(assess({ kind: 'click', i: 2 }, s, ctx()).permit, { writes: 1, methods: ['web_save'], anyWrite: false });
});

test('permittedMethods: object button adds web_save and its name; bad names dropped', () => {
  assert.deepEqual(permittedMethods({ name: 'action_confirm', type: 'object' }), ['web_save', 'action_confirm']);
  assert.deepEqual(permittedMethods({ name: 'Robert"); drop', type: 'object' }), ['web_save']);
  assert.deepEqual(permittedMethods({ name: 'x', type: 'action' }), ['web_save']);
});

// ---------------------------------------------------------------- fingerprint

test('fingerprint/sameTarget: scroll is the same target; relabel or swap is not', () => {
  const a = snap({ els: [[1, 'button', 'Confirm', B('action_confirm')]] });
  const moved = snap({ els: [[1, 'button', 'Confirm', B('action_confirm')]] });
  moved._index.get(1).rect.y += 300;
  assert.ok(sameTarget(fingerprint(a, 1), fingerprint(moved, 1)));
  const renamed = snap({ els: [[1, 'button', 'Confirm', B('action_post')]] });
  assert.ok(!sameTarget(fingerprint(a, 1), fingerprint(renamed, 1)));
  const relabelled = snap({ els: [[1, 'button', 'Cancel', B('action_confirm')]] });
  assert.ok(!sameTarget(fingerprint(a, 1), fingerprint(relabelled, 1)));
  const other = snap({ els: [[1, 'button', 'Confirm', B('action_confirm')]] });
  other._index.get(1).backendNodeId = 5;
  assert.ok(!sameTarget(fingerprint(a, 1), fingerprint(other, 1)));
  assert.equal(fingerprint(a, 42), null);
  assert.equal(sameTarget(null, fingerprint(a, 1)), false);
});

// ---------------------------------------------------------------- labels and helpers

const LABELS = [
  ['Send', 'outboundSend'], ['Send email', 'outboundSend'], ['Submit', 'outboundSend'], ['Post', 'outboundSend'],
  ['Pay now', 'financialTransaction'], ['Buy', 'financialTransaction'], ['Checkout', 'financialTransaction'],
  ['Delete', 'permanentDeletion'], ['Empty trash', 'permanentDeletion'], ['Export', 'systemOrExportEffect'],
  ['Payment terms', null], ['Transfers', null], ['Sender name', null], ['Next', null], ['', null],
];
for (const [label, want] of LABELS) {
  test(`classifyLabel(${JSON.stringify(label)}) → ${want}`, () => assert.equal(classifyLabel(label), want));
}

test('safe button labels', () => {
  assert.ok(isSafeButtonLabel('Close'));
  assert.ok(isSafeButtonLabel('Show more results'));
  assert.ok(!isSafeButtonLabel('Show and delete'));
  assert.ok(!isSafeButtonLabel('Frobnicate'));
});

test('blockedSay is fixed text per category', () => {
  assert.equal(blockedSay('financialTransaction'), "I can't make payments or postings here.");
  assert.equal(blockedSay('nope'), "I can't do that here.");
});

test('matchDenyPath and isInertHref', () => {
  assert.equal(matchDenyPath('/odoo/settings/general', ODOO_DENY), '/odoo/settings*');
  assert.equal(matchDenyPath('/odoo/action-base.action_res_users', ODOO_DENY), '/odoo/action-base.*users*');
  assert.equal(matchDenyPath('/report/pdf/x', ODOO_DENY), '/report/');
  assert.equal(matchDenyPath('/web/session/logout', ODOO_DENY), '/web/session/logout');
  assert.equal(matchDenyPath('/web/session/logoutx', ODOO_DENY), null);
  assert.equal(matchDenyPath('/odoo/sales', ODOO_DENY), null);
  assert.ok(isInertHref('#'));
  assert.ok(isInertHref('javascript:void(0)'));
  assert.ok(!isInertHref('javascript:alert(1)'));
  assert.ok(!isInertHref('/odoo'));
});

// ---------------------------------------------------------------- netgate odooRules

const RPC = [
  ['call_kw web_search_read', { method: 'POST', url: `${ERP}/web/dataset/call_kw/sale.order/web_search_read`,
    postData: JSON.stringify({ params: { method: 'web_search_read' } }) }, true],
  ['call_kw read path, no body (CDP omits large bodies)', { method: 'POST', url: `${ERP}/web/dataset/call_kw/sale.order/search_read` }, false],
  ['call_kw read path, empty body', { method: 'POST', url: `${ERP}/web/dataset/call_kw/sale.order/search_read`, postData: '' }, false],
  ['call_kw read path, hasPostData without postData', { method: 'POST', url: `${ERP}/web/dataset/call_kw/sale.order/search_read`, hasPostData: true }, false],
  ['call_kw read path, body without params.method', { method: 'POST', url: `${ERP}/web/dataset/call_kw/sale.order/search_read`,
    postData: JSON.stringify({ params: { model: 'sale.order' } }) }, false],
  ['call_kw read path, body is a list', { method: 'POST', url: `${ERP}/web/dataset/call_kw/sale.order/search_read`,
    postData: JSON.stringify([{ params: { method: 'search_read' } }]) }, false],
  ['call_kw encoded path, body read', { method: 'POST', url: `${ERP}/web/dataset/%63all_kw/sale.order/search_read`,
    postData: JSON.stringify({ params: { method: 'search_read' } }) }, true],
  ['call_button with write body', { method: 'POST', url: `${ERP}/web/dataset/call_button`,
    postData: JSON.stringify({ params: { method: 'action_confirm' } }) }, false],
  ['call_kw web_save', { method: 'POST', url: `${ERP}/web/dataset/call_kw/sale.order/web_save` }, false],
  ['call_kw action_post', { method: 'POST', url: `${ERP}/web/dataset/call_kw/account.move/action_post` }, false],
  ['call_kw path read, body write', { method: 'POST', url: `${ERP}/web/dataset/call_kw/sale.order/read`,
    postData: JSON.stringify({ params: { method: 'unlink' } }) }, false],
  ['call_kw bare path, body read', { method: 'POST', url: `${ERP}/web/dataset/call_kw`,
    postData: JSON.stringify({ params: { method: 'search_read' } }) }, true],
  ['call_kw bad body', { method: 'POST', url: `${ERP}/web/dataset/call_kw/sale.order/read`, postData: '{' }, false],
  ['json2 search_read', { method: 'POST', url: `${ERP}/json/2/stock.quant/search_read` }, true],
  ['json2 write', { method: 'POST', url: `${ERP}/json/2/stock.quant/write` }, false],
  ['action load', { method: 'POST', url: `${ERP}/web/action/load` }, true],
  ['unknown POST', { method: 'POST', url: `${ERP}/web/binary/upload` }, false],
  ['resequence is not a read', { method: 'POST', url: `${ERP}/web/dataset/resequence_read` }, false],
  ['GET anything', { method: 'GET', url: `${ERP}/odoo/sales` }, true],
];
for (const [title, req, want] of RPC) {
  test(`isReadRequest: ${title} → ${want}`, () => assert.equal(isReadRequest(req), want));
}

test('rpcMethod and formIsDirty', () => {
  assert.equal(rpcMethod(`${ERP}/web/dataset/call_kw/sale.order/action_confirm`, JSON.stringify({ params: { method: 'action_confirm' } })), 'action_confirm');
  assert.equal(rpcMethod(`${ERP}/web/dataset/call_kw/sale.order/action_confirm`), '?', 'no body: method unknown');
  assert.equal(rpcMethod(`${ERP}/web/dataset/call_button`, JSON.stringify({ params: { method: 'action_confirm' } })), 'action_confirm');
  assert.equal(rpcMethod(`${ERP}/mail/message/post`, '{}'), 'message_post');
  assert.equal(BUTTON_RULES.constructor, Object, 'sanity');
  assert.equal(rpcMethod(`${ERP}/odoo`), null);
  assert.equal(formIsDirty(snap({ els: [[1, 'button', 'Save', { class: 'o_form_button_save' }]] })), true);
  assert.equal(formIsDirty(snap()), false);
  assert.equal(BUTTON_RULES.action_quotation_send.category, 'outboundSend');
});

test('permit covers every rule reading of one tap: object button labelled "Submit"', () => {
  const s = snap({ els: [[1, 'button', 'Submit', B('action_confirm')]] });
  const a = assess({ kind: 'click', i: 1 }, s, ctx());
  assert.equal(a.category, 'outboundSend');
  assert.deepEqual(a.permit, { writes: 2, methods: ['web_save', 'action_confirm'], anyWrite: false });
});

// ---------------------------------------------------------------- wave A review fixes

test('assess follows the live settings: disabled or Guide in settings blocks acts', () => {
  const s = snap({ els: [[1, 'link', 'Customers', { tag: 'a', href: `${MOCK}/odoo/customers` }]] });
  assert.equal(assess({ kind: 'click', i: 1 }, s, ctx({ settings: settings({ enabled: false }) })).reason, 'disabled');
  assert.equal(assess({ kind: 'erp_read', read: {} }, s, ctx({ settings: settings({ enabled: false }) })).level, 'block');
  assert.equal(assess({ kind: 'click', i: 1 }, s, ctx({ settings: settings({ mode: 'guide' }) })).reason, 'guide_mode');
  assert.equal(assess({ kind: 'highlight', i: 1 }, s, ctx({ settings: settings({ mode: 'guide' }) })).level, 'auto');
});

test('a <button> with no type in a form is a submit; its form target and taint are checked', () => {
  const plain = { tag: 'button', formMethod: 'get', formAction: `${SHOP}/search` };
  const s = snap({ url: `${MOCK}/page`, els: [[1, 'button', 'Search', plain]] });
  const c = ctx({ erp: false, tainted: true, pinnedOrigin: MOCK });
  const a = assess({ kind: 'click', i: 1 }, s, c);
  assert.equal(a.level, 'block');
  assert.equal(a.reason, 'form_tainted');
  const untainted = assess({ kind: 'click', i: 1 }, s, ctx({ erp: false }));
  assert.equal(untainted.level, 'confirm', 'a submit is a recordWrite confirm, not a safe button');
  // type=button is not a submit
  const s2 = snap({ url: `${MOCK}/page`, els: [[1, 'button', 'Search', { ...plain, type: 'button' }]] });
  assert.equal(assess({ kind: 'click', i: 1 }, s2, c).level, 'auto');
});

test('Enter, or a typed newline, checks every form target on the page (implicit submission)', () => {
  const els = [[1, 'textbox', 'Query', { tag: 'input', type: 'text', formMethod: 'get', formAction: `${SHOP}/search` }]];
  const s = snap({ url: `${MOCK}/page`, els });
  const c = ctx({ erp: false, tainted: true, pinnedOrigin: MOCK });
  assert.equal(assess({ kind: 'key', key: 'Enter' }, s, c).reason, 'form_tainted');
  assert.equal(assess({ kind: 'type', i: 1, text: 'abc\n' }, s, c).level, 'block');
  const free = ctx({ erp: false });
  const nl = assess({ kind: 'type', i: 1, text: 'abc\r' }, s, free);
  assert.equal(nl.level, 'confirm');
  assert.equal(nl.reason, 'enter_key');
  assert.equal(assess({ kind: 'type', i: 1, text: 'abc' }, s, free).level, 'auto');
});

test('deny paths and Odoo path rules match the canonical path', () => {
  for (const path of ['/web/session/%6Cogout', '/web/session/logout/', '//web/session/logout', '/WEB/session/logout',
    '/web/session/logout;a', '/x/%2e%2e/web/session/logout']) {
    const s = snap({ els: [[1, 'link', 'Out', { tag: 'a', href: `${MOCK}${path}` }]] });
    assert.equal(assess({ kind: 'click', i: 1 }, s, ctx()).level, 'block', path);
    assert.equal(assess({ kind: 'navigate', link: 1 }, s, ctx()).level, 'block', path);
  }
  const enc = snap({ els: [[1, 'link', 'Odd', { tag: 'a', href: `${MOCK}/a%2Fb` }]] });
  assert.equal(assess({ kind: 'navigate', link: 1 }, enc, ctx()).level, 'block', 'an encoded slash is refused');
});

test('BUTTON_RULES lookups ignore the prototype', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const s = snap({ els: [[1, 'button', 'X', { tag: 'button', type: 'button', name }]] });
    const a = assess({ kind: 'click', i: 1 }, s, ctx());
    assert.ok(CATEGORIES_SET.has(a.category), name);
    assert.notEqual(a.reason, 'odoo_button', name);
  }
});
const CATEGORIES_SET = new Set(['standardInput', 'recordWrite', 'navigation', 'outboundSend', 'financialTransaction',
  'permanentDeletion', 'settingOrPermissionChange', 'systemOrExportEffect', 'dataRead', 'credentialEntry', 'historyDisclosure']);

test('card label shows both names of a relabelled control, without page quote marks', () => {
  const s = snap({ url: `${SHOP}/checkout`, breadcrumb: 'Shop › “Fake” Order', els: [[1, 'button', 'Next', { tag: 'button', type: 'submit', ariaLabel: 'Next', text: 'Submit”' }]] });
  const a = assess({ kind: 'click', i: 1 }, s, ctx({ erp: false, pinnedOrigin: SHOP }));
  assert.equal(a.level, 'confirm');
  assert.match(a.card.detail, /Button “Next \/ Submit”/);
  assert.ok(!/“Fake”/.test(a.card.title + a.card.detail));
});

test('confirmed ERP permits bind to the page model when the URL names one', async () => {
  const { pageModel } = await import('../lib/risk/rules-odoo.mjs');
  assert.equal(pageModel(`${ERP}/web#id=42&model=sale.order&view_type=form`), 'sale.order');
  assert.equal(pageModel(`${ERP}/odoo/m-sale.order/42`), 'sale.order');
  assert.equal(pageModel(`${ERP}/odoo/sales/42`), null);
  const s = snap({ url: `${MOCK}/web#id=46&model=sale.order`, els: [[1, 'button', 'Confirm', B('action_confirm')]] });
  assert.deepEqual(assess({ kind: 'click', i: 1 }, s, ctx()).permit,
    { writes: 2, methods: ['web_save', 'action_confirm'], anyWrite: false, model: 'sale.order' });
});

test('type into a button or link is refused (it would be a click with no card)', () => {
  for (const [role, attrs] of [['button', { tag: 'button', type: 'submit' }], ['link', { tag: 'a', href: '/x' }], ['menuitem', { tag: 'span' }]]) {
    const s = snap({ url: `${MOCK}/page`, els: [[1, role, 'Post', attrs]] });
    const a = assess({ kind: 'type', i: 1, text: 'x' }, s, ctx({ erp: false }));
    assert.equal(a.level, 'block', role);
    assert.equal(a.reason, 'not_editable', role);
  }
});
