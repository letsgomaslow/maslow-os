// H16 odoo-policy: domain tree, forced domain, read -> search_read, sensitive
// fields, name_search limits, result schema check, masking, shipped allowlist.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  validateRead, parseDomain, emitDomain, checkResult, maskRecords, checkAllowlist, sensitiveFields, MASK,
} from '../lib/connectors/odoo-policy.mjs';
import { configPath } from '../lib/paths.mjs';

const AL = checkAllowlist({
  version: 1,
  models: {
    'stock.quant': { fields: { product_id: { rel: 'product.product' }, location_id: {}, quantity: {} } },
    'product.product': { name_search: true, fields: { name: {}, default_code: {}, list_price: { sensitive: true } } },
    'sale.order': {
      name_search: true,
      fields: { name: {}, state: {}, partner_id: { rel: 'res.partner' }, amount_total: { sensitive: true }, leave_id: { rel: 'hr.leave' } },
    },
    'res.partner': { name_search: true, fields: { name: {}, city: {}, email: { sensitive: true } } },
    'hr.leave': {
      name_search: true,
      forced_domain: [['employee_id.user_id', '=', { $uid: true }]],
      fields: { employee_id: { sensitive: true }, state: { sensitive: true }, number_of_days: { sensitive: true } },
    },
    'account.move': { enabled: false, fields: { name: {} } },
  },
});

const ok = (req, ctx) => {
  const r = validateRead(req, AL, ctx);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.call;
};
const no = (req, ctx, detail) => {
  const r = validateRead(req, AL, ctx);
  assert.equal(r.ok, false, `expected refusal for ${JSON.stringify(req)}`);
  if (detail) assert.match(r.detail, detail);
  return r;
};

test('plain search_read: defaults, fixed context, domain kept', () => {
  const c = ok({ model: 'stock.quant', fields: ['product_id', 'quantity'], domain: [['product_id.default_code', '=', 'JH-1042']] });
  assert.equal(c.method, 'search_read');
  assert.deepEqual(c.params, { domain: [['product_id.default_code', '=', 'JH-1042']], fields: ['product_id', 'quantity'], limit: 10 });
  assert.deepEqual(c.context, { active_test: true, lang: 'en_US' });
  assert.deepEqual(c.domainFields, ['product_id.default_code']);
});

test('implicit AND at the top level is folded into one tree', () => {
  const c = ok({ model: 'sale.order', fields: ['name'], domain: [['state', '=', 'sale'], ['name', 'ilike', 'S00']] });
  assert.deepEqual(c.params.domain, ['&', ['state', '=', 'sale'], ['name', 'ilike', 'S00']]);
  const c2 = ok({ model: 'sale.order', fields: ['name'], domain: ['|', ['state', '=', 'sale'], ['state', '=', 'draft'], ['name', 'ilike', 'S']] });
  assert.deepEqual(c2.params.domain, ['&', '|', ['state', '=', 'sale'], ['state', '=', 'draft'], ['name', 'ilike', 'S']]);
});

test('dangling "|" against a forced domain is rejected', () => {
  // Without the arity check, ["&", forced, "|", A] would let "|" swallow the forced term.
  no({ model: 'hr.leave', fields: ['state'], domain: ['|'] }, { uid: 7 }, /dangling/);
  no({ model: 'hr.leave', fields: ['state'], domain: ['|', ['id', '>', 0]] }, { uid: 7 }, /dangling/);
  no({ model: 'hr.leave', fields: ['state'], domain: [['id', '>', 0], '|'] }, { uid: 7 }, /dangling/);
  no({ model: 'hr.leave', fields: ['state'], domain: ['!'] }, { uid: 7 }, /dangling/);
  no({ model: 'sale.order', fields: ['name'], domain: ['&', ['state', '=', 'sale']] }, {}, /dangling/);
});

test('forced domain always comes first, ANDed with the user tree', () => {
  const c = ok({ model: 'hr.leave', fields: ['state'], domain: ['|', ['id', '=', 1], ['id', '=', 2]] }, { uid: 7 });
  assert.deepEqual(c.params.domain, ['&', ['employee_id.user_id', '=', 7], '|', ['id', '=', 1], ['id', '=', 2]]);
  const bare = ok({ model: 'hr.leave', fields: ['state'] }, { uid: 7 });
  assert.deepEqual(bare.params.domain, [['employee_id.user_id', '=', 7]]);
});

test('forced $uid without a signed-in user -> signed_out', () => {
  const r = no({ model: 'hr.leave', fields: ['state'] }, {});
  assert.equal(r.error, 'signed_out');
  // A bad request is refused as bad even with nobody signed in (no page call needed).
  assert.equal(no({ model: 'hr.leave', fields: ['nope'] }, {}).error, 'not_allowed');
  assert.equal(no({ model: 'hr.leave', fields: ['state'], order: 'state asc' }, {}).error, 'not_allowed');
});

test('read(ids) becomes search_read with id in ids AND the forced domain', () => {
  const c = ok({ model: 'hr.leave', method: 'read', ids: [11, 12, 11], fields: ['state'] }, { uid: 7 });
  assert.equal(c.method, 'search_read');
  assert.equal(c.requested, 'read');
  assert.deepEqual(c.params.domain, ['&', ['employee_id.user_id', '=', 7], ['id', 'in', [11, 12]]]);
  assert.equal(c.params.limit, 2);
  no({ model: 'hr.leave', method: 'read', ids: [], fields: ['state'] }, { uid: 7 }, /ids/);
  no({ model: 'hr.leave', method: 'read', ids: Array.from({ length: 21 }, (_, i) => i + 1), fields: ['state'] }, { uid: 7 }, /ids/);
  no({ model: 'hr.leave', method: 'read', ids: [1.5], fields: ['state'] }, { uid: 7 }, /ids/);
  no({ model: 'hr.leave', method: 'read', ids: [1], domain: [], fields: ['state'] }, { uid: 7 }, /domain/);
});

test('sensitive fields: refused in domain, order and one-hop paths; allowed in fields', () => {
  no({ model: 'sale.order', fields: ['name'], domain: [['amount_total', '>', 1000]] }, {}, /amount_total/);
  no({ model: 'sale.order', fields: ['name'], domain: ['!', ['amount_total', '>', 1000]] }, {}, /amount_total/);
  no({ model: 'sale.order', fields: ['name'], order: 'amount_total desc' }, {}, /amount_total/);
  no({ model: 'sale.order', fields: ['name'], domain: [['partner_id.email', 'ilike', '@']] }, {}, /email/);
  no({ model: 'stock.quant', fields: ['quantity'], domain: [['product_id.list_price', '>', 5]] }, {}, /list_price/);
  const c = ok({ model: 'sale.order', fields: ['name', 'amount_total'] });
  assert.deepEqual(c.fields, ['name', 'amount_total']);
});

test('one hop only, only through allow-listed relations, never into a forced-domain model', () => {
  ok({ model: 'sale.order', fields: ['name'], domain: [['partner_id.city', '=', 'Newark']] });
  no({ model: 'sale.order', fields: ['name'], domain: [['partner_id.country_id.code', '=', 'US']] }, {}, /path/);
  no({ model: 'sale.order', fields: ['name'], domain: [['state.x', '=', 1]] }, {}, /followed/);
  no({ model: 'sale.order', fields: ['name'], domain: [['leave_id.state', '=', 'validate']] }, {}, /restricted/);
  no({ model: 'sale.order', fields: ['name'], domain: [['partner_id.nope', '=', 1]] }, {}, /nope/);
});

test('fields: required, known, at most 12, no paths', () => {
  no({ model: 'sale.order' }, {}, /fields are required/);
  no({ model: 'sale.order', fields: [] }, {}, /fields are required/);
  no({ model: 'sale.order', fields: ['name', 'secret_field'] }, {}, /secret_field/);
  no({ model: 'sale.order', fields: ['partner_id.name'] }, {}, /bad field/);
  no({ model: 'sale.order', fields: Array(13).fill('name') }, {}, /at most/);
});

test('methods, models, operators, values and limits', () => {
  no({ model: 'sale.order', method: 'write', fields: ['name'] }, {}, /method/);
  no({ model: 'sale.order', method: 'unlink' }, {}, /method/);
  no({ model: 'sale.order', method: 'read_group', fields: ['name'] }, {}, /method/);
  no({ model: 'res.users', fields: ['name'] }, {}, /not allowed/);
  no({ model: 'account.move', fields: ['name'] }, {}, /not allowed/); // enabled:false
  no({ model: 'sale.order', fields: ['name'], domain: [['name', '=like', 'S%']] }, {}, /operator/);
  no({ model: 'sale.order', fields: ['name'], domain: [[1, '=', 1]] }, {}, /term/);
  no({ model: 'sale.order', fields: ['name'], domain: [['name', '=', { $ne: 1 }]] }, {}, /plain/);
  no({ model: 'sale.order', fields: ['name'], domain: [['name', 'in', 'S1']] }, {}, /list/);
  no({ model: 'sale.order', fields: ['name'], domain: ['xor', ['name', '=', 'a']] }, {}, /only terms/);
  no({ model: 'sale.order', fields: ['name'], domain: 'name = 1' }, {}, /list/);
  no({ model: 'sale.order', fields: ['name'], limit: 21 }, {}, /limit/);
  no({ model: 'sale.order', fields: ['name'], limit: 0 }, {}, /limit/);
  no({ model: 'sale.order', fields: ['name'], context: { active_test: false } }, {}, /unknown key/);
  assert.equal(ok({ model: 'sale.order', fields: ['name'], limit: 20 }).limit, 20);
  assert.equal(ok({ model: 'sale.order', fields: ['name'], order: 'Name DESC, id' }).params.order, 'name desc, id asc');
});

test('search_count and count_only', () => {
  const c = ok({ model: 'stock.quant', count_only: true, domain: [['quantity', '>', 0]] });
  assert.equal(c.method, 'search_count');
  assert.deepEqual(c.params, { domain: [['quantity', '>', 0]] });
  no({ model: 'stock.quant', method: 'search_count', fields: ['quantity'] }, {}, /fields/);
});

test('name_search: only where enabled, never hr.leave / res.partner, limit <= 8', () => {
  const c = ok({ model: 'product.product', method: 'name_search', name: 'bracket' });
  assert.deepEqual(c.params, { name: 'bracket', domain: [], operator: 'ilike', limit: 8 });
  no({ model: 'product.product', method: 'name_search', name: 'b', limit: 9 }, {}, /limit/);
  no({ model: 'stock.quant', method: 'name_search', name: 'b' }, {}, /name_search/);
  no({ model: 'res.partner', method: 'name_search', name: 'Ana' }, {}, /name_search/);   // flagged true, still refused
  no({ model: 'hr.leave', method: 'name_search', name: 'x' }, { uid: 7 }, /name_search/); // flagged true, still refused
  no({ model: 'product.product', method: 'name_search', name: 'b', domain: [] }, {}, /domain/);
});

test('parseDomain / emitDomain round trip', () => {
  const d = ['&', '!', ['a', '=', 1], '|', ['b', '=', 2], ['c', '=', 3]];
  assert.deepEqual(emitDomain(parseDomain(d, () => {})), d);
  assert.equal(parseDomain([], () => {}), null);
  assert.deepEqual(emitDomain(null), []);
});

test('checkResult: schema-checks untrusted records', () => {
  const call = ok({ model: 'sale.order', fields: ['name', 'partner_id'], limit: 2 });
  const good = checkResult(call, [{ id: 1, name: 'S1', partner_id: [3, 'Acme‮, Newark'] }]);
  assert.equal(good.ok, true);
  assert.deepEqual(good.records[0].partner_id, [3, 'Acme , Newark']);
  assert.equal(checkResult(call, [{ id: 1, name: 'S1', amount_total: 9 }]).error, 'bad_response'); // not requested
  assert.equal(checkResult(call, [{ name: 'S1' }]).error, 'bad_response');                       // no id
  assert.equal(checkResult(call, [{ id: 1 }, { id: 2 }, { id: 3 }]).error, 'bad_response');      // over limit
  assert.equal(checkResult(call, [{ id: 1, name: { $x: 1 } }]).error, 'bad_response');           // bad type
  assert.equal(checkResult(call, { records: [] }).error, 'bad_response');
  const long = checkResult(call, [{ id: 1, name: 'x'.repeat(5000) }]);
  assert.ok(long.records[0].name.length <= 300);
  const cnt = ok({ model: 'stock.quant', count_only: true });
  assert.deepEqual(checkResult(cnt, 4), { ok: true, count: 4 });
  assert.equal(checkResult(cnt, -1).ok, false);
  const ns = ok({ model: 'product.product', method: 'name_search', name: 'b' });
  assert.deepEqual(checkResult(ns, [[4, '[JH-1042] Bracket']]).matches, [[4, '[JH-1042] Bracket']]);
  assert.equal(checkResult(ns, [[4]]).ok, false);
});

test('maskRecords hides sensitive values unless reveal_to_model', () => {
  const m = maskRecords([{ id: 1, name: 'S1', amount_total: 99 }], 'sale.order', AL);
  assert.deepEqual(m.records, [{ id: 1, name: 'S1', amount_total: MASK }]);
  assert.deepEqual(m.masked, ['amount_total']);
  const al2 = structuredClone(AL);
  al2.models['sale.order'].reveal_to_model = true;
  assert.deepEqual(maskRecords([{ id: 1, amount_total: 99 }], 'sale.order', al2).records, [{ id: 1, amount_total: 99 }]);
});

test('checkAllowlist refuses broken files', () => {
  assert.throws(() => checkAllowlist({ version: 2, models: {} }));
  assert.throws(() => checkAllowlist({ version: 1, models: { 'Bad Model': { fields: {} } } }));
  assert.throws(() => checkAllowlist({ version: 1, models: { 'a.b': { fields: { id: {} } } } }));
  assert.throws(() => checkAllowlist({ version: 1, models: { 'a.b': { fields: {}, forced_domain: ['|', ['x', '=', 1]] } } }));
});

test('shipped config/odoo-allowlist.json is valid and matches odoo.md §3.3', () => {
  const al = checkAllowlist(JSON.parse(readFileSync(configPath('odoo-allowlist.json'), 'utf8')));
  assert.ok(sensitiveFields(al).has('amount_total'));
  assert.ok(sensitiveFields(al).has('list_price'));
  assert.equal(al.models['account.move'].enabled, false);
  assert.ok(!al.models['res.partner'].fields.email, 'no email by default');
  const r = validateRead({ model: 'hr.leave', fields: ['state'] }, al, { uid: 3 });
  assert.deepEqual(r.call.params.domain, [['employee_id.user_id', '=', 3]]);
  assert.equal(validateRead({ model: 'res.partner', method: 'name_search', name: 'a' }, al).ok, false);
});

// ---------------------------------------------------------------- wave A review fixes

test('screen redaction uses redact_on_screen only, never names shared by every model', () => {
  const al = checkAllowlist(JSON.parse(readFileSync(configPath('odoo-allowlist.json'), 'utf8')));
  const s = sensitiveFields(al);
  assert.ok(!s.has('state') && !s.has('employee_id'), 'hr.leave.state must not hide the sale order status');
  assert.ok(s.has('number_of_days'));
  assert.ok(!sensitiveFields(AL).has('amount_total'), 'sensitive alone masks reads, not the screen');
  assert.throws(() => checkAllowlist({ version: 1, models: { 'a.b': { fields: { state: { sensitive: true, redact_on_screen: true } } } } }), /every model/);
  assert.throws(() => checkAllowlist({ version: 1, models: { 'a.b': { fields: { x: { redact_on_screen: 'yes' } } } } }));
});

test('a text value on a relation is a hop: restricted targets refused, plain ones allowed', () => {
  no({ model: 'sale.order', fields: ['name'], domain: [['leave_id', 'ilike', 'sick']] }, undefined, /restricted/);
  no({ model: 'sale.order', fields: ['name'], domain: [['leave_id', 'in', ['sick']]] }, undefined, /restricted/);
  ok({ model: 'sale.order', fields: ['name'], domain: [['leave_id', '=', 5]] });
  ok({ model: 'sale.order', fields: ['name'], domain: [['partner_id', 'ilike', 'Acme']] });
});

test('models barred from name_search cannot be filtered by name either', () => {
  no({ model: 'res.partner', fields: ['name'], domain: [['name', 'ilike', 'Ana']] }, undefined, /by name/);
  no({ model: 'res.partner', fields: ['name'], domain: [['display_name', '=', 'Ana Ruiz']] });
  ok({ model: 'res.partner', fields: ['name'], domain: [['city', '=', 'Quakertown']] });
});
