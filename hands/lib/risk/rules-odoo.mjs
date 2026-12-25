// Odoo risk rules (design/odoo.md §4.1 and §5; DESIGN.md §2 Lane 4, §8.2).
//
// Buttons are judged by `button[name]` first (labels are translatable), then by
// Odoo's own CSS classes. Also exports `odooRules` for cdp/netgate.mjs: which
// JSON-RPC calls are reads, and which methods an approved button may call.
// Stock method names are from general Odoo knowledge (guess until checked on NYC).

import { normalizeLabel } from './categories.mjs';
import { canonicalPath } from './rules-generic.mjs';

/**
 * `button[name]` → category and the card verb (verb is followed by the record name).
 * @type {Readonly<Record<string, {category:string, verb:string}>>}
 */
export const BUTTON_RULES = Object.freeze(Object.fromEntries([
  // financialTransaction: blocked in phase 1
  ...['action_post', 'action_register_payment', 'action_create_payments', 'action_reverse', 'button_draft',
    'action_create_invoice', '_create_invoices', 'create_invoices', 'action_invoice_paid']
    .map((n) => [n, { category: 'financialTransaction', verb: 'Post or pay' }]),
  // outboundSend: always touch only
  ...['action_quotation_send', 'action_rfq_send', 'action_invoice_sent', 'action_send_and_print', 'action_send_mail',
    'action_send', 'send_mail', 'action_send_email']
    .map((n) => [n, { category: 'outboundSend', verb: 'Send email' }]),
  // recordWrite (state changes)
  ['action_confirm', { category: 'recordWrite', verb: 'Confirm' }],
  ['button_confirm', { category: 'recordWrite', verb: 'Confirm' }],
  ['button_validate', { category: 'recordWrite', verb: 'Validate' }],
  ['action_validate', { category: 'recordWrite', verb: 'Validate' }],
  ['action_assign', { category: 'recordWrite', verb: 'Reserve stock for' }],
  ['action_done', { category: 'recordWrite', verb: 'Mark as done' }],
  ['button_mark_done', { category: 'recordWrite', verb: 'Mark as done' }],
  ['action_approve', { category: 'recordWrite', verb: 'Approve' }],
  ['action_refuse', { category: 'recordWrite', verb: 'Refuse' }],
  ['action_cancel', { category: 'recordWrite', verb: 'Cancel' }],
  ['button_cancel', { category: 'recordWrite', verb: 'Cancel' }],
  ['action_draft', { category: 'recordWrite', verb: 'Set to draft' }],
  ['action_lock', { category: 'recordWrite', verb: 'Lock' }],
  ['action_unlock', { category: 'recordWrite', verb: 'Unlock' }],
  // settingOrPermissionChange / deletion / export: blocked
  ['action_archive', { category: 'settingOrPermissionChange', verb: 'Archive' }],
  ['action_unarchive', { category: 'settingOrPermissionChange', verb: 'Unarchive' }],
  ['toggle_active', { category: 'settingOrPermissionChange', verb: 'Archive' }],
  ['unlink', { category: 'permanentDeletion', verb: 'Delete' }],
  ['action_print', { category: 'systemOrExportEffect', verb: 'Print' }],
]));

/** Class → rule, for controls Odoo marks by class rather than `name`. First match wins. */
const CLASS_RULES = [
  ['o_kiosk_leave', { category: 'settingOrPermissionChange', level: 'block', reason: 'kiosk_exit' }],
  ['o_kiosk_seg_desktop', { category: 'settingOrPermissionChange', level: 'block', reason: 'kiosk_exit' }],
  ['o_list_button_delete', { category: 'permanentDeletion', level: 'block', reason: 'odoo_delete' }],
  ['o_list_record_selector', { category: 'standardInput', level: 'block', reason: 'odoo_bulk_select' }],
  ['o_form_button_save', { category: 'recordWrite', level: 'confirm', reason: 'odoo_save', verb: 'Save', methods: ['web_save'] }],
  ['o_form_button_cancel', { category: 'standardInput', level: 'auto', reason: 'odoo_discard' }],
  ['o_list_button_add', { category: 'recordWrite', level: 'confirm', reason: 'odoo_new', verb: 'Create a new record in', methods: ['web_save'] }],
  ['o_form_button_create', { category: 'recordWrite', level: 'confirm', reason: 'odoo_new', verb: 'Create a new record in', methods: ['web_save'] }],
  ['o_field_x2many_list_row_add', { category: 'recordWrite', level: 'confirm', reason: 'odoo_add_line', verb: 'Add a line to', methods: ['web_save'] }],
  ['o_arrow_button', { category: 'recordWrite', level: 'confirm', reason: 'odoo_stage', verb: 'Change the stage of', methods: ['web_save'] }],
  ['o_delete', { category: 'recordWrite', level: 'confirm', reason: 'odoo_tag_remove', verb: 'Remove a tag from', methods: ['web_save'] }],
  ['o-mail-Composer-send', { category: 'outboundSend', level: 'confirm', reason: 'odoo_chatter_send', verb: 'Send email', methods: ['message_post'] }],
];

/** Action-menu and dialog items judged by their (English) label. */
const MENU_LABELS = new Map([
  ['delete', { category: 'permanentDeletion', level: 'block', reason: 'odoo_menu' }],
  ['archive', { category: 'settingOrPermissionChange', level: 'block', reason: 'odoo_menu' }],
  ['unarchive', { category: 'settingOrPermissionChange', level: 'block', reason: 'odoo_menu' }],
  ['export', { category: 'systemOrExportEffect', level: 'block', reason: 'odoo_menu' }],
  ['print', { category: 'systemOrExportEffect', level: 'block', reason: 'odoo_menu' }],
  ['duplicate', { category: 'recordWrite', level: 'confirm', reason: 'odoo_menu', verb: 'Duplicate', methods: ['copy'] }],
]);

/** Path prefixes and their category when an Odoo link points there. */
const PATH_RULES = [
  [/^\/odoo\/settings/, 'settingOrPermissionChange'],
  [/^\/odoo\/action-base\..*users/, 'settingOrPermissionChange'],
  [/^\/img_kiosk\/leave/, 'settingOrPermissionChange'],
  [/^\/web\/session\/logout/, 'settingOrPermissionChange'],
  [/^\/web\/database\//, 'settingOrPermissionChange'],
  [/^\/(report|web\/content|web\/export)\//, 'systemOrExportEffect'],
];

/** call_kw / json2 methods that never write (DESIGN.md §8.2 read list). */
export const READ_METHODS = Object.freeze([
  'search_read', 'web_search_read', 'web_read', 'read', 'search', 'search_count', 'name_search', 'web_name_search',
  'name_get', 'read_group', 'web_read_group', 'read_progress_bar', 'fields_get', 'get_views', 'load_views',
  'default_get', 'onchange', 'check_access_rights', 'check_access_rule', 'has_access', 'has_group',
  'search_panel_select_range', 'search_panel_select_multi_range', 'get_formview_id', 'get_formview_action',
  'get_empty_list_help', 'get_session_info',
]);

/**
 * POST endpoints of the Odoo web client that read only (anything else POST is a write).
 * The /mail/* entries are a guess until checked on NYC's Odoo (some may mark messages fetched).
 */
export const READ_ENDPOINTS = Object.freeze([
  '/web/action/load', '/web/session/get_session_info', '/web/webclient/load_menus', '/web/webclient/translations',
  '/web/webclient/version_info', '/mail/data', '/mail/thread/data', '/mail/thread/messages', '/mail/inbox/messages',
  '/mail/starred/messages', '/mail/history/messages',
]);

const CALL_KW_RE = /^\/web\/dataset\/(?:call_kw|call_button)(?:\/([\w.]+)\/(\w+))?\/?$/;
const JSON2_RE = /^\/json\/2\/([\w.]+)\/(\w+)\/?$/;
/** Chatter routes that post a message (Odoo 17+); an approved Send permits `message_post`. */
const MESSAGE_POST_RE = /^\/mail\/message\/post\/?$/;

/**
 * The model method a JSON-RPC request calls, or null if it is not one.
 * Odoo runs the method named in the JSON body (`params.method`), not the one in
 * the path, so a call_kw/call_button request returns `'?'` (treated as a write)
 * unless the body is present, parses to an object with a string
 * `params.method`, and that method agrees with the path. CDP leaves `postData`
 * out for large bodies, so a missing body is never a read.
 * @param {string} url
 * @param {string|undefined} postData
 * @returns {null|string}
 */
export function rpcMethod(url, postData) {
  const path = canonicalPath(url);
  if (path === null) return null;
  const j = JSON2_RE.exec(path);
  if (j) return j[2];
  if (MESSAGE_POST_RE.test(path)) return 'message_post';
  const m = CALL_KW_RE.exec(path);
  if (!m) return null;
  if (typeof postData !== 'string' || !postData) return '?';
  let bodyMethod;
  try {
    const b = JSON.parse(postData);
    bodyMethod = b !== null && typeof b === 'object' && !Array.isArray(b) && typeof b.params?.method === 'string' ? b.params.method : null;
  } catch {
    return '?';
  }
  if (!bodyMethod) return '?';
  if (m[2] && m[2] !== bodyMethod) return '?';
  return bodyMethod;
}

/**
 * True when a non-GET request to an Odoo origin is a read (§8.2). Pure; netgate
 * decides with this plus its permit. `hasPostData` without `postData` (CDP omits
 * large bodies) is never a read.
 * @param {{url:string, method:string, postData?:string, hasPostData?:boolean}} req
 */
export function isReadRequest(req) {
  const method = String(req.method ?? '').toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return true;
  if (req.hasPostData && (typeof req.postData !== 'string' || !req.postData)) return false;
  const rpc = rpcMethod(req.url, req.postData);
  if (rpc !== null) return READ_METHODS.includes(rpc);
  const path = canonicalPath(req.url);
  if (path === null) return false;
  return READ_ENDPOINTS.includes(path.replace(/\/+$/, ''));
}

/**
 * call_kw methods an approved Odoo button may use. `type=object` buttons save
 * the form first, so they get `web_save` plus their own method (§8.2).
 * @param {{name?:string, type?:string}} attrs
 * @param {string[]} [extra]
 * @returns {string[]}
 */
export function permittedMethods(attrs = {}, extra = []) {
  const out = new Set(extra);
  const name = typeof attrs.name === 'string' && /^[a-z_][a-z0-9_]{0,63}$/.test(attrs.name) ? attrs.name : null;
  if (name && String(attrs.type ?? '').toLowerCase() === 'object') {
    out.add('web_save');
    out.add(name);
  }
  if (!out.size) out.add('web_save');
  return [...out];
}

const PAGE_MODEL_RE = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+){1,4}$/;

/**
 * The Odoo model the page shows, when its URL names one (`#model=sale.order`,
 * `?model=…`, or a `/odoo/m-sale.order/…` / `/odoo/sale.order/…` segment), else null.
 * Used to bind a permit to that model (types.md Permit).
 * @param {string} url
 * @returns {string|null}
 */
export function pageModel(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const fromHash = new URLSearchParams(u.hash.replace(/^#/, '')).get('model');
  const fromQuery = u.searchParams.get('model');
  for (const m of [fromHash, fromQuery]) if (m && PAGE_MODEL_RE.test(m)) return m;
  const segs = u.pathname.split('/');
  if (segs[1] === 'odoo') {
    for (const seg of segs.slice(2)) {
      const m = seg.replace(/^m-/, '');
      if (PAGE_MODEL_RE.test(m)) return m;
    }
  }
  return null;
}

/** The netgate's Odoo rule set (Lane 2 imports this). */
export const odooRules = Object.freeze({ READ_METHODS, READ_ENDPOINTS, rpcMethod, isReadRequest, permittedMethods, canonicalPath, pageModel });

const hasClass = (attrs, c) => ` ${attrs.class ?? ''} `.includes(` ${c} `);

/** The open form has unsaved changes (Odoo shows its manual-save button). */
export function formIsDirty(snapshot) {
  for (const entry of snapshot?._index?.values?.() ?? []) {
    if (hasClass(entry.attrs ?? {}, 'o_form_button_save')) return true;
  }
  return false;
}

// Clicks that stay inside the dirty form and so do not trigger an autosave.
const STAY_CLASSES = ['o_form_button_save', 'o_form_button_cancel', 'nav-link', 'o_field_widget', 'o_input',
  'o-autocomplete--input', 'o-autocomplete--dropdown-item', 'o_datetime_input', 'dropdown-item'];
const STAY_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'checkbox', 'radio', 'option', 'tab', 'listbox']);

/**
 * Odoo findings for one action on one element (only used on `erp:true` origins).
 * @param {object} action
 * @param {object} snapshot
 * @param {object} ctx
 * @param {{role:string, name:string, state:object, attrs:object}|null} el
 * @returns {import('./rules-generic.mjs').Finding[]}
 */
export function classify(action, snapshot, ctx, el) {
  const out = [];
  const dirty = formIsDirty(snapshot);
  const leaves = { category: 'recordWrite', level: 'confirm', reason: 'odoo_autosave', verb: 'Save changes to', methods: ['web_save'] };

  if (action.kind === 'navigate') {
    if (dirty) out.push(leaves);
    if (el) pathFinding(el.attrs.href, snapshot.url, out);
    else if (action.link === 'back' && typeof ctx.backUrl === 'string') pathFinding(ctx.backUrl, snapshot.url, out);
    return out;
  }
  if (action.kind === 'type' && /[\r\n]/.test(String(action.text ?? ''))) {
    out.push({ category: 'recordWrite', level: 'confirm', reason: 'enter_key', verb: 'Save changes to', methods: ['web_save'] });
    return out;
  }
  if (action.kind === 'key') {
    if (action.key === 'Enter') out.push({ category: 'recordWrite', level: 'confirm', reason: 'enter_key', verb: 'Save changes to', methods: ['web_save'] });
    return out;
  }
  if (!el || (action.kind !== 'click' && action.kind !== 'highlight')) return out;

  const { attrs, role } = el;
  pathFinding(attrs.href, snapshot.url, out);

  for (const [cls, rule] of CLASS_RULES) {
    if (!hasClass(attrs, cls)) continue;
    // The chatter composer's button is "Send" for messages and "Log" for internal notes.
    const logNote = cls === 'o-mail-Composer-send' && normalizeLabel(el.name) === 'log';
    out.push(logNote ? { ...rule, category: 'recordWrite', reason: 'odoo_log_note', verb: 'Log a note on' } : { ...rule });
    break;
  }

  const name = typeof attrs.name === 'string' ? attrs.name : '';
  const isButton = attrs.tag === 'button' || role === 'button';
  const rule = Object.hasOwn(BUTTON_RULES, name) ? BUTTON_RULES[name] : undefined;
  if (isButton && rule) {
    out.push({ category: rule.category, level: rule.category === 'recordWrite' || rule.category === 'outboundSend' ? 'confirm' : 'block',
      reason: 'odoo_button', verb: rule.verb, methods: permittedMethods(attrs) });
  } else if (isButton && String(attrs.type ?? '').toLowerCase() === 'object') {
    // An unknown server method never defaults to standardInput (odoo.md §5).
    out.push({ category: 'recordWrite', level: 'confirm', reason: 'odoo_object_button', verb: 'Run an action on', methods: permittedMethods(attrs) });
  }

  const label = normalizeLabel(el.name);
  const menu = MENU_LABELS.get(label);
  if (menu && (role === 'menuitem' || hasClass(attrs, 'dropdown-item') || isButton)) out.push({ ...menu });
  if (/^create\b/.test(label) && hasClass(attrs, 'o-autocomplete--dropdown-item')) {
    out.push({ category: 'recordWrite', level: 'confirm', reason: 'odoo_quick_create', verb: 'Create a new record from', methods: ['name_create', 'web_save'] });
  }

  // The primary button of a dialog is the consequential step of whatever opened it.
  if (attrs.inModal && hasClass(attrs, 'btn-primary') && !out.some((f) => f.level !== 'auto')) {
    out.push({ category: 'recordWrite', level: 'confirm', reason: 'odoo_dialog_primary', verb: 'Go ahead with', methods: permittedMethods(attrs) });
  }

  if (dirty && action.kind === 'click' && !out.some((f) => f.level !== 'auto')) {
    const stays = STAY_ROLES.has(role) || STAY_CLASSES.some((c) => hasClass(attrs, c));
    if (!stays) out.push(leaves);
  }
  return out;
}

function pathFinding(href, base, out) {
  if (typeof href !== 'string' || !href || href.startsWith('#')) return;
  let abs;
  try {
    abs = new URL(href, base).href;
  } catch {
    return;
  }
  const path = canonicalPath(abs);
  if (path === null) {
    out.push({ category: 'navigation', level: 'block', reason: 'bad_path' });
    return;
  }
  for (const [re, category] of PATH_RULES) {
    if (re.test(path)) {
      out.push({ category, level: 'block', reason: 'odoo_path' });
      return;
    }
  }
}
