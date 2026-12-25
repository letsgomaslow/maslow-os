// What an `erp_read` may ask Odoo for (DESIGN.md §2 Lane 8, §8.5; design/odoo.md §3.2).
//
// validateRead() turns a model-proposed ErpReadRequest into one fixed call:
// allow-listed model, method, fields and domain only, the model's forced domain
// always ANDed in front, `read(ids)` rewritten as `search_read` so the forced
// domain also applies to it. checkResult() and maskRecords() treat what Odoo
// sends back as untrusted data. Pure functions; no I/O.

import { safeText } from '../log.mjs';

/** Methods a read may use (types.md ErpReadRequest minus read_group, which is not allowed). */
export const READ_METHODS = Object.freeze(['search_read', 'read', 'search_count', 'name_search']);
/** Domain operators (odoo.md §3.2). */
export const DOMAIN_OPS = Object.freeze(['=', '!=', '>', '>=', '<', '<=', 'in', 'not in', 'ilike', 'like', '=ilike', 'child_of']);
/** Never name_search these, whatever the allowlist says (people's names). */
export const NO_NAME_SEARCH = Object.freeze(['hr.leave', 'res.partner']);

export const MAX_FIELDS = 12;
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 20;
export const MAX_IDS = 20;
export const NAME_SEARCH_MAX_LIMIT = 8;
export const MAX_DOMAIN_TOKENS = 40;
export const MAX_DOMAIN_DEPTH = 12;
export const MAX_IN_VALUES = 50;
export const MAX_VALUE_CHARS = 200;
/** Strings in records are cut to this (they are page data, not instructions). */
export const MAX_RESULT_CHARS = 300;
export const MASK = '•••';
/** Fixed context on every call (odoo.md §3.2). */
export const READ_CONTEXT = Object.freeze({ active_test: true, lang: 'en_US' });

const MODEL_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,4}$/;
const FIELD_RE = /^[a-z_][a-z0-9_]{0,63}$/;
const PATH_RE = /^[a-z_][a-z0-9_]{0,63}(\.[a-z_][a-z0-9_]{0,63})?$/;
const OPERATORS = new Set(['&', '|', '!']);

/** Thrown inside this module; callers get `{ok:false, error, detail}`. */
class Refusal extends Error {
  constructor(error, detail) {
    super(detail);
    this.error = error;
    this.detail = detail;
  }
}
const refuse = (detail, error = 'not_allowed') => {
  throw new Refusal(error, detail);
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPosInt = (n) => Number.isSafeInteger(n) && n > 0;

// ---------------------------------------------------------------- allowlist

/**
 * @typedef {{sensitive?:boolean, redact_on_screen?:boolean, rel?:string}} FieldRule
 * @typedef {{enabled?:boolean, fields:Record<string,FieldRule>, name_search?:boolean,
 *            reveal_to_model?:boolean, forced_domain?:Array}} ModelRule
 * @typedef {{version:number, models:Record<string,ModelRule>}} Allowlist
 */

/**
 * Check an allowlist (config/odoo-allowlist.json) once at load. Throws on a bad file
 * so a typo cannot silently widen or break the policy.
 * @param {unknown} al
 * @returns {Allowlist}
 */
export function checkAllowlist(al) {
  if (!isObj(al) || al.version !== 1 || !isObj(al.models)) throw new Error('odoo allowlist: need {version:1, models:{}}');
  for (const [model, rule] of Object.entries(al.models)) {
    if (!MODEL_RE.test(model)) throw new Error(`odoo allowlist: bad model name ${model}`);
    if (!isObj(rule) || !isObj(rule.fields)) throw new Error(`odoo allowlist: ${model} needs fields`);
    for (const [f, fr] of Object.entries(rule.fields)) {
      if (!FIELD_RE.test(f) || f === 'id') throw new Error(`odoo allowlist: ${model}.${f} bad field name`);
      if (!isObj(fr)) throw new Error(`odoo allowlist: ${model}.${f} must be an object`);
      if (fr.rel !== undefined && !MODEL_RE.test(fr.rel)) throw new Error(`odoo allowlist: ${model}.${f} bad rel`);
      if (fr.redact_on_screen !== undefined && typeof fr.redact_on_screen !== 'boolean') {
        throw new Error(`odoo allowlist: ${model}.${f} redact_on_screen must be true or false`);
      }
      if (fr.redact_on_screen && SHARED_FIELD_NAMES.has(f)) {
        throw new Error(`odoo allowlist: ${model}.${f} is on every model; redacting it on screen would hide it everywhere`);
      }
    }
    if (rule.forced_domain !== undefined) {
      // Parse once with a uid stand-in, so a broken forced domain fails at load.
      try {
        parseDomain(resolveForced(rule.forced_domain, { uid: 1 }), () => {});
      } catch (e) {
        throw new Error(`odoo allowlist: ${model} forced_domain: ${e.detail ?? e.message}`);
      }
    }
  }
  return al;
}

/** The enabled rule for a model, or null. */
function modelRule(allowlist, model) {
  const r = Object.hasOwn(allowlist.models, model) ? allowlist.models[model] : null;
  return r && r.enabled !== false ? r : null;
}

/**
 * Field names too common to redact on screen: the snapshot does not know which
 * model a page shows, so `hr.leave.state` would hide every model's `state`.
 */
const SHARED_FIELD_NAMES = new Set(['state', 'name', 'display_name', 'partner_id', 'employee_id', 'user_id',
  'company_id', 'currency_id', 'date', 'create_date', 'write_date', 'active', 'stage_id']);

/**
 * Field names hidden from the snapshot (§8.6): only fields marked
 * `redact_on_screen:true`. Separate from `sensitive`, which masks `erp_read`
 * results and bars a field from domains, because on screen a field name is
 * matched without its model.
 * @param {Allowlist} allowlist
 * @returns {Set<string>}
 */
export function sensitiveFields(allowlist) {
  const out = new Set();
  for (const rule of Object.values(allowlist.models)) {
    for (const [f, fr] of Object.entries(rule.fields)) if (fr.redact_on_screen === true) out.add(f);
  }
  return out;
}

// ---------------------------------------------------------------- domains

/**
 * Parse an Odoo prefix-notation domain into a tree. Top-level terms are ANDed
 * implicitly (as Odoo does), but every term must be a complete expression: an
 * operator without all its operands is refused (operator-arity check), so a
 * dangling `"|"` can never reach across into the forced domain.
 * @param {unknown} domain
 * @param {(leaf:[string,string,unknown]) => void} checkLeaf throws Refusal to refuse
 * @returns {null|object} null for an empty domain
 */
export function parseDomain(domain, checkLeaf) {
  if (!Array.isArray(domain)) refuse('domain must be a list');
  if (domain.length > MAX_DOMAIN_TOKENS) refuse('domain too long');
  let pos = 0;
  const expr = (depth) => {
    if (depth > MAX_DOMAIN_DEPTH) refuse('domain too deep');
    if (pos >= domain.length) refuse('dangling operator in domain');
    const tok = domain[pos++];
    if (tok === '&' || tok === '|') return { op: tok, args: [expr(depth + 1), expr(depth + 1)] };
    if (tok === '!') return { op: '!', args: [expr(depth + 1)] };
    if (Array.isArray(tok)) {
      if (tok.length !== 3 || typeof tok[0] !== 'string' || typeof tok[1] !== 'string') refuse('domain term must be [field, operator, value]');
      checkLeaf(tok);
      return { leaf: [tok[0], tok[1], tok[2]] };
    }
    if (typeof tok === 'string' && OPERATORS.has(tok)) refuse('bad operator');
    return refuse('domain may hold only terms and & | !');
  };
  const terms = [];
  while (pos < domain.length) terms.push(expr(0));
  if (terms.length === 0) return null;
  // Fold implicit AND into one tree: [A, B, C] == & A & B C.
  return terms.reduceRight((acc, t) => (acc ? { op: '&', args: [t, acc] } : t), null);
}

/**
 * A tree back to one prefix-notation list.
 * @param {null|object} tree
 * @returns {Array}
 */
export function emitDomain(tree) {
  if (!tree) return [];
  if (tree.leaf) return [[...tree.leaf]];
  return [tree.op, ...tree.args.flatMap(emitDomain)];
}

/** Field paths used in a tree (for the audit; names only). */
function treeFields(tree, out = []) {
  if (!tree) return out;
  if (tree.leaf) out.push(tree.leaf[0]);
  else tree.args.forEach((a) => treeFields(a, out));
  return out;
}

/** `{"$uid":true}` placeholders in a forced domain become the signed-in user's id. */
function resolveForced(forced, ctx) {
  const sub = (v) => {
    if (isObj(v)) {
      if (v.$uid === true && Object.keys(v).length === 1) {
        if (!isPosInt(ctx.uid)) refuse('no signed-in user', 'signed_out');
        return ctx.uid;
      }
      refuse('bad placeholder in forced domain');
    }
    return Array.isArray(v) ? v.map(sub) : v;
  };
  if (!Array.isArray(forced)) refuse('forced domain must be a list');
  return forced.map(sub);
}

const isScalar = (v) =>
  v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && v.length <= MAX_VALUE_CHARS);

function checkValue(op, value) {
  if (op === 'in' || op === 'not in') {
    if (!Array.isArray(value) || value.length > MAX_IN_VALUES || !value.every(isScalar)) refuse(`"${op}" needs a list of up to ${MAX_IN_VALUES} plain values`);
  } else if (op === 'child_of') {
    if (!(isPosInt(value) || (Array.isArray(value) && value.length <= MAX_IN_VALUES && value.every(isPosInt)))) refuse('child_of needs record ids');
  } else if (op === 'ilike' || op === 'like' || op === '=ilike') {
    if (typeof value !== 'string' || value.length > MAX_VALUE_CHARS) refuse(`"${op}" needs text`);
  } else if (!isScalar(value)) {
    refuse('domain values must be plain values');
  }
}

/**
 * A checker for user-supplied leaves on `model`: allow-listed, non-sensitive
 * fields; at most one `.` hop, and only through an allow-listed relation into a
 * model that has no forced domain (a hop would bypass that model's row rule).
 */
function leafChecker(allowlist, model) {
  const rule = modelRule(allowlist, model);
  return ([path, op, value]) => {
    if (!PATH_RE.test(path)) refuse(`bad field path ${safeText(path, 40)}`);
    if (!DOMAIN_OPS.includes(op)) refuse(`operator ${safeText(op, 12)} is not allowed`);
    checkValue(op, value);
    const [head, sub] = path.split('.');
    if (head === 'id' && !sub) return;
    const fr = Object.hasOwn(rule.fields, head) ? rule.fields[head] : null;
    if (!fr) refuse(`field ${head} is not allowed on ${model}`);
    if (fr.sensitive) refuse(`field ${head} cannot be used to filter`);
    const textual = typeof value === 'string' || (Array.isArray(value) && value.some((v) => typeof v === 'string'));
    if (!sub && textual && NO_NAME_SEARCH.includes(model) && (head === 'name' || head === 'display_name')) {
      // The same lookup name_search is barred from on this model.
      refuse(`${model} cannot be searched by name`);
    }
    if (!sub && !(fr.rel && textual)) return;
    // A text value on a relation makes Odoo name_search the related model: the same hop rules apply.
    const target = fr.rel ? modelRule(allowlist, fr.rel) : null;
    if (!target) refuse(`${head} cannot be followed`);
    if (target.forced_domain) refuse(`${head} leads to a restricted model`);
    if (!sub || sub === 'id') return;
    const tf = Object.hasOwn(target.fields, sub) ? target.fields[sub] : null;
    if (!tf) refuse(`field ${sub} is not allowed on ${fr.rel}`);
    if (tf.sensitive) refuse(`field ${sub} cannot be used to filter`);
  };
}

// ---------------------------------------------------------------- requests

/**
 * @typedef {{model:string, method:'search_read'|'search_count'|'name_search',
 *            params:{domain:Array, fields?:string[], limit?:number, order?:string,
 *                    name?:string, operator?:'ilike'},
 *            context:object, fields:string[], domainFields:string[], limit:number,
 *            requested:string}} ReadCall
 *   `requested` is the method the model asked for (read becomes search_read).
 */

/**
 * Validate a model-proposed ErpReadRequest against the allowlist and build the
 * one call that will run. Unknown fields are refused (not dropped) so the model
 * learns. The model's forced domain is always ANDed first: `["&", …forced, …user]`.
 * @param {object} req ErpReadRequest (`count_only:true` is accepted as `search_count`)
 * @param {Allowlist} allowlist
 * @param {{uid?:number}} [ctx] the signed-in user (for `$uid` in forced domains)
 * @returns {{ok:true, call:ReadCall} | {ok:false, error:string, detail:string}}
 */
export function validateRead(req, allowlist, ctx = {}) {
  try {
    return { ok: true, call: buildCall(req, allowlist, ctx) };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, error: e.error, detail: e.detail };
    throw e;
  }
}

const KNOWN_KEYS = new Set(['model', 'method', 'domain', 'fields', 'ids', 'limit', 'order', 'name', 'groupby', 'count_only']);

function buildCall(req, allowlist, ctx) {
  if (!isObj(req)) refuse('request must be an object');
  for (const k of Object.keys(req)) if (!KNOWN_KEYS.has(k)) refuse(`unknown key ${safeText(k, 30)}`);
  const model = req.model;
  if (typeof model !== 'string' || !MODEL_RE.test(model)) refuse('bad model');
  const rule = modelRule(allowlist, model);
  if (!rule) refuse(`model ${model} is not allowed`);

  let method = req.method ?? (req.count_only === true ? 'search_count' : 'search_read');
  if (req.count_only === true && method !== 'search_count') refuse('count_only goes with search_count');
  if (!READ_METHODS.includes(method)) refuse(`method ${safeText(method, 40)} is not allowed`);
  if (req.groupby !== undefined) refuse('groupby is not allowed');

  // Resolved only after the user part is checked, so a bad request is refused
  // as such even when nobody is signed in.
  const forced = () => (rule.forced_domain ? parseDomain(resolveForced(rule.forced_domain, ctx), () => {}) : null);
  const combine = (userTree) => {
    const f = forced();
    return f && userTree ? { op: '&', args: [f, userTree] } : f ?? userTree;
  };

  if (method === 'name_search') {
    if (!rule.name_search || NO_NAME_SEARCH.includes(model)) refuse(`name_search is not allowed on ${model}`);
    for (const k of ['domain', 'fields', 'ids', 'order']) if (req[k] !== undefined) refuse(`name_search takes no ${k}`);
    if (typeof req.name !== 'string' || req.name.length > 100) refuse('name_search needs a name of up to 100 characters');
    const limit = checkLimit(req.limit, NAME_SEARCH_MAX_LIMIT, NAME_SEARCH_MAX_LIMIT);
    const forcedTree = forced();
    return {
      model, method, requested: method, limit, fields: [], domainFields: [],
      params: { name: req.name, domain: emitDomain(forcedTree), operator: 'ilike', limit },
      context: { ...READ_CONTEXT },
    };
  }
  if (req.name !== undefined) refuse('name is only for name_search');

  let userTree;
  let limit;
  const requested = method;
  if (method === 'read') {
    if (req.domain !== undefined) refuse('read takes ids, not a domain');
    if (!Array.isArray(req.ids) || req.ids.length === 0 || req.ids.length > MAX_IDS || !req.ids.every(isPosInt)) {
      refuse(`read needs 1-${MAX_IDS} record ids`);
    }
    if (req.limit !== undefined) refuse('read takes no limit');
    const ids = [...new Set(req.ids)];
    userTree = { leaf: ['id', 'in', ids] };
    limit = ids.length;
    method = 'search_read';
  } else {
    if (req.ids !== undefined) refuse('ids are only for read');
    userTree = parseDomain(req.domain ?? [], leafChecker(allowlist, model));
    limit = method === 'search_count' ? null : checkLimit(req.limit, DEFAULT_LIMIT, MAX_LIMIT);
  }
  const domainFields = requested === 'read' ? ['id'] : treeFields(userTree);

  if (method === 'search_count') {
    for (const k of ['fields', 'order', 'limit']) if (req[k] !== undefined) refuse(`search_count takes no ${k}`);
    const domain = emitDomain(combine(userTree));
    return { model, method, requested, limit: 0, fields: [], domainFields, params: { domain }, context: { ...READ_CONTEXT } };
  }

  const fields = checkFields(req.fields, rule, model);
  const order = req.order !== undefined ? checkOrder(req.order, rule, model) : undefined;
  const params = { domain: emitDomain(combine(userTree)), fields, limit };
  if (order !== undefined) params.order = order;
  return { model, method, requested, limit, fields, domainFields, params, context: { ...READ_CONTEXT } };
}

function checkLimit(limit, dflt, max) {
  if (limit === undefined) return dflt;
  if (!isPosInt(limit) || limit > max) refuse(`limit must be 1-${max}`);
  return limit;
}

function checkFields(fields, rule, model) {
  if (!Array.isArray(fields) || fields.length === 0) refuse('fields are required');
  if (fields.length > MAX_FIELDS) refuse(`at most ${MAX_FIELDS} fields`);
  const out = [];
  for (const f of fields) {
    if (typeof f !== 'string' || !FIELD_RE.test(f)) refuse(`bad field name ${safeText(f, 40)}`);
    if (f !== 'id' && !Object.hasOwn(rule.fields, f)) refuse(`field ${f} is not allowed on ${model}`);
    if (!out.includes(f)) out.push(f);
  }
  return out;
}

const ORDER_TERM_RE = /^([a-z_][a-z0-9_]{0,63})(?: (asc|desc))?$/;

function checkOrder(order, rule, model) {
  if (typeof order !== 'string' || order.length > 100) refuse('bad order');
  const terms = order.trim().toLowerCase().split(/\s*,\s*/);
  if (terms.length > 2) refuse('order takes at most 2 fields');
  return terms.map((t) => {
    const m = ORDER_TERM_RE.exec(t.replace(/\s+/g, ' '));
    if (!m) refuse('order must be "<field> asc|desc"');
    const f = m[1];
    if (f !== 'id') {
      const fr = Object.hasOwn(rule.fields, f) ? rule.fields[f] : null;
      if (!fr) refuse(`field ${f} is not allowed on ${model}`);
      if (fr.sensitive) refuse(`field ${f} cannot be used to sort`);
    }
    return `${f} ${m[2] ?? 'asc'}`;
  }).join(', ');
}

// ---------------------------------------------------------------- results

const cleanString = (s) => safeText(s, MAX_RESULT_CHARS);

function cleanValue(v) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) refuse('bad number in response', 'bad_response');
    return v;
  }
  if (typeof v === 'string') return cleanString(v);
  if (Array.isArray(v)) {
    // many2one: [id, "display name"]
    if (v.length === 2 && isPosInt(v[0]) && typeof v[1] === 'string') return [v[0], cleanString(v[1])];
    // x2many: [id, …]
    if (v.length <= 200 && v.every(isPosInt)) return [...v];
  }
  return refuse('unexpected value shape in response', 'bad_response');
}

/**
 * Schema-check what Odoo returned for `call` (§2 Lane 8). The response is
 * untrusted: wrong types, more records than the limit, or field names that were
 * not requested make the whole result `bad_response`. Strings come back
 * safeText'd and capped.
 * @param {ReadCall} call
 * @param {unknown} result
 * @returns {{ok:true, count:number, records?:object[], matches?:[number,string][]} | {ok:false, error:'bad_response', detail:string}}
 */
export function checkResult(call, result) {
  try {
    if (call.method === 'search_count') {
      if (!Number.isSafeInteger(result) || result < 0) refuse('count is not a number', 'bad_response');
      return { ok: true, count: result };
    }
    if (!Array.isArray(result) || result.length > call.limit) refuse('too many or no records', 'bad_response');
    if (call.method === 'name_search') {
      const matches = result.map((r) => {
        if (!Array.isArray(r) || r.length !== 2 || !isPosInt(r[0]) || typeof r[1] !== 'string') refuse('bad name_search row', 'bad_response');
        return [r[0], cleanString(r[1])];
      });
      return { ok: true, count: matches.length, matches };
    }
    const allowed = new Set(['id', ...call.fields]);
    const records = result.map((r) => {
      if (!isObj(r) || !isPosInt(r.id)) refuse('record without an id', 'bad_response');
      const out = {};
      for (const [k, v] of Object.entries(r)) {
        if (!allowed.has(k)) refuse('field that was not requested', 'bad_response');
        out[k] = cleanValue(v);
      }
      return out;
    });
    return { ok: true, count: records.length, records };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, error: e.error, detail: e.detail };
    throw e;
  }
}

/**
 * Replace sensitive values with `•••` unless the model is marked
 * `reveal_to_model` (odoo.md §3.2). Returns new records and the masked field names.
 * @param {object[]} records
 * @param {string} model
 * @param {Allowlist} allowlist
 * @returns {{records:object[], masked:string[]}}
 */
export function maskRecords(records, model, allowlist) {
  const rule = modelRule(allowlist, model);
  if (!rule) return { records: records.map(() => ({})), masked: [] };
  if (rule.reveal_to_model) return { records: records.map((r) => ({ ...r })), masked: [] };
  const masked = new Set();
  const out = records.map((r) => {
    const o = {};
    for (const [k, v] of Object.entries(r)) {
      if (k !== 'id' && rule.fields[k]?.sensitive) {
        o[k] = MASK;
        masked.add(k);
      } else o[k] = v;
    }
    return o;
  });
  return { records: out, masked: [...masked] };
}
