// Wave 2 lane `policy`: the hands-rule parser and validator (design/WAVE2.md §3.2, §3.4).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePolicyFile, validateRule, RULE_THEN, FACT_NAMES, COND_OPS, RULE_LIMITS, isFactName } from '../lib/policy/rules.mjs';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'policies');
const fx = (name) => readFileSync(join(FIX, name), 'utf8');
const file = (title, ...blocks) => `${title ? `# ${title}\n\n` : ''}Prose.\n\n${blocks.map((b) => `\`\`\`hands-rule\n${typeof b === 'string' ? b : JSON.stringify(b)}\n\`\`\`\n`).join('\n')}`;
const ok = { id: 'r1', then: 'confirm', when: { kind: { eq: 'press' } } };

test('the frozen vocabularies match the spec', () => {
  assert.deepEqual(RULE_THEN, ['confirm', 'block']);
  assert.deepEqual(COND_OPS, ['eq', 'in', 'contains', 'startsWith', 'gt', 'gte', 'lt', 'lte', 'exists']);
  for (const f of ['app', 'origin', 'path', 'cls', 'route', 'kind', 'tool', 'server', 'category', 'level', 'effect', 'label',
    'field', 'value', 'erpModel', 'audience', 'preset', 'accessMode', 'profile', 'tainted', 'weekday', 'time']) {
    assert.ok(FACT_NAMES.includes(f), f);
    assert.ok(isFactName(f), f);
  }
  assert.ok(Object.isFrozen(FACT_NAMES) && Object.isFrozen(COND_OPS) && Object.isFrozen(RULE_THEN));
  assert.ok(isFactName('args.design_id') && isFactName('args.options.format'));
  assert.ok(!isFactName('args') && !isFactName('args.a.b.c') && !isFactName('args.') && !isFactName('Kind') && !isFactName('__proto__'));
});

test('the spec example parses: title from "# ", rule from the fence', () => {
  const p = parsePolicyFile(fx('canva-publish.md'), { path: 'canva-publish.md' });
  assert.deepEqual(p.errors, []);
  assert.equal(p.title, 'Publishing in Canva needs staff');
  assert.equal(p.rules.length, 1);
  assert.equal(p.rules[0].id, 'canva-publish-staff');
  assert.equal(p.rules[0].then, 'block');
  assert.deepEqual(p.rules[0].when.audience, { eq: 'public' });
});

test('front-matter title, a JSON list of rules, and other code blocks ignored', () => {
  const p = parsePolicyFile(fx('discounts.md'));
  assert.deepEqual(p.errors, []);
  assert.equal(p.title, 'Discounts over 10% need a manager');
  assert.deepEqual(p.rules.map((r) => r.id), ['discount-over-10', 'discount-over-50']);
  assert.equal(p.rules[1].note, 'Never more than half off');
});

test('a prose-only file has no rules and no errors, with or without a title', () => {
  assert.deepEqual(parsePolicyFile(fx('prose-only.md')), { title: 'Be polite', rules: [], errors: [] });
  assert.deepEqual(parsePolicyFile('just words\n'), { title: '', rules: [], errors: [] });
  assert.deepEqual(parsePolicyFile(''), { title: '', rules: [], errors: [] });
});

test('fences: tildes, longer fences, info words, nesting and headings inside code', () => {
  const tilde = '# T\n\n~~~ hands-rule\n{"id":"a","then":"block","when":{"kind":{"eq":"drag"}}}\n~~~\n';
  assert.deepEqual(parsePolicyFile(tilde).rules.map((r) => r.id), ['a']);
  // A ```` markdown example that shows a hands-rule block is documentation, not a rule.
  const doc = '# T\n\n````markdown\n```hands-rule\n{"id":"x","then":"block","when":{"kind":{"eq":"drag"}}}\n```\n````\n';
  assert.deepEqual(parsePolicyFile(doc), { title: 'T', rules: [], errors: [] });
  // A "# heading" inside a code block is not the title.
  const inCode = '```sh\n# not the title\n```\n\n# Real title\n';
  assert.equal(parsePolicyFile(inCode).title, 'Real title');
  // The closing fence must be at least as long as the opening one and bare.
  const long = '# T\n\n````hands-rule\n{"id":"b","then":"confirm",\n```\n"when":{"kind":{"eq":"drag"}}}\n````\n';
  assert.ok(parsePolicyFile(long).errors[0].includes('not valid JSON'));
  // `hands-rules` or `json hands-rule` are other languages.
  assert.deepEqual(parsePolicyFile('# T\n```hands-rules\n{}\n```\n').rules, []);
  assert.deepEqual(parsePolicyFile('# T\n```json hands-rule\n{}\n```\n').errors, []);
  // CRLF and a BOM
  assert.equal(parsePolicyFile('﻿# T\r\n\r\n```hands-rule\r\n{"id":"c","then":"block","when":{"kind":{"eq":"drag"}}}\r\n```\r\n').rules.length, 1);
});

test('the title is cleaned and capped', () => {
  const p = parsePolicyFile(file(`**Bold** \`code\` ${'x'.repeat(200)}`, ok));
  assert.ok(p.title.startsWith('Bold code'));
  assert.ok(Array.from(p.title).length <= RULE_LIMITS.title);
  assert.equal(parsePolicyFile(file('Check https://evil.example/path?q=1 first', ok)).title, 'Check evil.example first');
});

test('every bad shape is an error, and one error drops every rule of the file', () => {
  const bad = [
    ['not json', 'not valid JSON'],
    ['"a string"', 'must be a JSON object'],
    ['[]', 'empty list'],
    [{ ...ok, id: 'Bad_Id' }, 'id:'],
    [{ ...ok, id: 'x'.repeat(41) }, 'id:'],
    [{ ...ok, then: 'allow' }, 'then:'],
    [{ ...ok, then: 'auto' }, 'then:'],
    [{ id: 'r1', then: 'block' }, 'needs when or any'],
    [{ ...ok, extra: 1 }, 'not a rule field'],
    [{ ...ok, note: 'n'.repeat(81) }, 'note:'],
    [{ ...ok, note: 5 }, 'note:'],
    [{ ...ok, when: {} }, 'has no facts'],
    [{ ...ok, when: [] }, 'must be an object'],
    [{ ...ok, when: { colour: { eq: 'red' } } }, 'not a fact'],
    [{ ...ok, when: { kind: 'press' } }, 'must be an object such as'],
    [{ ...ok, when: { kind: {} } }, 'has no test'],
    [{ ...ok, when: { kind: { matches: '.*' } } }, 'there is no regex'],
    [{ ...ok, when: { kind: { not: 'press' } } }, 'there is no regex or not'],
    [{ ...ok, when: { kind: { eq: { a: 1 } } } }, 'eq:'],
    [{ ...ok, when: { kind: { eq: null } } }, 'eq:'],
    [{ ...ok, when: { kind: { in: [] } } }, 'in:'],
    [{ ...ok, when: { kind: { in: 'press' } } }, 'in:'],
    [{ ...ok, when: { kind: { in: Array(65).fill('a') } } }, 'in:'],
    [{ ...ok, when: { kind: { in: [['a']] } } }, 'in:'],
    [{ ...ok, when: { label: { contains: '' } } }, 'contains:'],
    [{ ...ok, when: { label: { startsWith: 3 } } }, 'startsWith:'],
    [{ ...ok, when: { label: { contains: 'x'.repeat(201) } } }, 'contains:'],
    [{ ...ok, when: { value: { gt: true } } }, 'gt:'],
    [{ ...ok, when: { value: { lte: Infinity } } }, 'lte:'],
    [{ ...ok, when: { value: { exists: false } } }, 'exists:'],
    [{ ...ok, any: [] }, 'any:'],
    [{ ...ok, any: {} }, 'any:'],
    [{ ...ok, any: Array(21).fill({ kind: { eq: 'a' } }) }, 'any:'],
    [{ ...ok, any: [{ kind: { eq: 'a' } }, { nope: { eq: 1 } }] }, 'any[1].nope'],
    [{ ...ok, when: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`args.k${i}`, { exists: true }])) }, 'more than 24 facts'],
  ];
  for (const [rule, want] of bad) {
    const body = typeof rule === 'string' ? rule : JSON.stringify(rule);
    const p = parsePolicyFile(file('T', ok.id === 'r1' ? { ...ok, id: 'good-one' } : ok, body));
    assert.deepEqual(p.rules, [], `${body}: no rules`);
    assert.ok(p.errors.some((e) => e.includes(want)), `${body}: wants "${want}", got ${JSON.stringify(p.errors)}`);
  }
  assert.ok(validateRule(null).length && validateRule([]).length && validateRule(Object.create(null)).length);
  assert.deepEqual(validateRule(ok), []);
  assert.deepEqual(validateRule({ id: 'a', then: 'block', any: [{ kind: { eq: 'x' } }] }), []);
});

test('structural errors: unclosed fence, duplicate ids, a rule file without a title', () => {
  const unclosed = '# T\n\n```hands-rule\n{"id":"a","then":"block","when":{"kind":{"eq":"drag"}}}\n';
  assert.ok(parsePolicyFile(unclosed).errors[0].includes('never closed'));
  const dup = parsePolicyFile(file('T', ok, ok));
  assert.deepEqual(dup.rules, []);
  assert.ok(dup.errors.some((e) => e.includes('used twice')));
  const untitled = parsePolicyFile(file('', ok));
  assert.deepEqual(untitled.rules, []);
  assert.ok(untitled.errors.some((e) => e.includes('# Title')));
  // the fixture with bad JSON keeps its good rule out too
  const broken = parsePolicyFile(fx('broken/bad-json.md'));
  assert.deepEqual(broken.rules, []);
  assert.equal(broken.errors.length, 1);
  assert.match(broken.errors[0], /^line 3: the hands-rule block is not valid JSON$/);
});

test('limits: 64 KB per file and 200 rules', () => {
  const big = `# T\n\n${'x'.repeat(RULE_LIMITS.fileBytes)}\n`;
  assert.ok(parsePolicyFile(big).errors[0].includes('over 64 KB'));
  const many = Array.from({ length: 201 }, (_, i) => ({ id: `r${i}`, then: 'confirm', when: { kind: { eq: 'drag' } } }));
  const p = parsePolicyFile(file('T', many));
  assert.deepEqual(p.rules, []);
  assert.ok(p.errors.some((e) => e.includes('more than 200 rules')));
  const max = parsePolicyFile(file('T', many.slice(0, 200)));
  assert.deepEqual(max.errors, []);
  assert.equal(max.rules.length, 200);
});

test('errors are capped, single-line and carry the rule id, never the file body', () => {
  const rules = Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, then: 'nope', when: { kind: { eq: 'secret-word' } } }));
  const p = parsePolicyFile(file('T', rules));
  assert.equal(p.errors.length, RULE_LIMITS.errors);
  assert.ok(p.errors[0].includes('(r0)'));
  for (const e of p.errors) {
    assert.ok(!e.includes('\n') && Array.from(e).length <= 160);
    assert.ok(!e.includes('secret-word'));
  }
});

test('parsed rules are frozen copies holding only the known fields', () => {
  const src = { id: 'r', then: 'block', when: { kind: { in: ['press'] } }, any: [{ label: { eq: 'x' } }] };
  const r = parsePolicyFile(file('T', src)).rules[0];
  assert.ok(Object.isFrozen(r.when) && Object.isFrozen(r.when.kind) && Object.isFrozen(r.when.kind.in) && Object.isFrozen(r.any[0]));
  assert.deepEqual(Object.keys(r), ['id', 'then', 'when', 'any']);
});
