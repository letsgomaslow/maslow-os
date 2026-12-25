// Wave 2 lane `policy`: evaluate and applyPolicy (design/WAVE2.md §3.3, §3.4).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { evaluate, applyPolicy, policySummary, isNonRead } from '../lib/policy/evaluate.mjs';
import { factsFor } from '../lib/policy/facts.mjs';
import { FACT_NAMES, COND_OPS } from '../lib/policy/rules.mjs';
import { desktopStepLine } from '../lib/access/audit.mjs';
import { CATEGORIES } from '../lib/protocol.mjs';
import { LEVEL_RANK } from '../lib/risk/categories.mjs';

const setOf = (rules, broken = []) => ({
  rules: rules.map((r, i) => ({ title: `Title ${r.id}`, path: `/p/${String(i).padStart(3, '0')}.md`, ...r })),
  broken,
});
const one = (when, then = 'block') => setOf([{ id: 'r', then, when }]);
const hit = (facts, when) => evaluate(facts, one(when)).level === 'block';

const A = (level, category = 'standardInput', extra = {}) => ({
  level, category, reason: 'built_in', card: level === 'confirm' ? { title: 'Save this record?', detail: 'Button “Save”' } : null,
  confirmBy: 'touch_or_voice', permit: level === 'block' ? null : { writes: level === 'auto' ? 0 : 1, methods: [], anyWrite: level !== 'auto' },
  ...extra,
});

test('operator × fact table: every operator on every fact', () => {
  // One sample value per fact, with a value of the same type that differs.
  const samples = {
    app: ['mcp:canva', 'mcp:miro'], origin: ['https://www.canva.com', 'https://miro.com'], path: ['/design/abc', '/home'],
    cls: ['org.gnome.Nautilus', 'kitty'], route: ['desktop', 'cdp'], kind: ['type_text', 'press'], tool: ['export-design', 'list-designs'],
    server: ['canva', 'miro'], category: ['outboundSend', 'dataRead'], level: ['confirm', 'auto'], effect: ['publish', 'none'],
    label: ['Share now', 'Cancel'], field: ['Discount (%)', 'Name'], value: [25, 3], erpModel: ['sale.order', 'res.partner'],
    audience: ['public', 'staff'], preset: ['lockdown', 'browser'], accessMode: ['full_desktop', 'browser'], profile: ['kiosk', 'desktop'],
    tainted: [true, false], weekday: ['sat', 'mon'], time: ['19:30', '09:00'], 'args.format': ['pdf', 'png'],
  };
  for (const name of FACT_NAMES) if (name !== 'args') assert.ok(name in samples, `sample for ${name}`);
  for (const [fact, [v, other]] of Object.entries(samples)) {
    const f = { [fact]: v };
    const g = { [fact]: other };
    const vs = typeof v === 'string' ? v.toUpperCase() : v; // case-insensitive
    // eq / in
    assert.ok(hit(f, { [fact]: { eq: vs } }), `${fact} eq`);
    assert.ok(!hit(g, { [fact]: { eq: vs } }), `${fact} eq other`);
    assert.ok(hit(f, { [fact]: { in: ['zzz', vs] } }), `${fact} in`);
    assert.ok(!hit(g, { [fact]: { in: [vs] } }), `${fact} in other`);
    // exists
    assert.ok(hit(f, { [fact]: { exists: true } }), `${fact} exists`);
    assert.ok(!hit({}, { [fact]: { exists: true } }), `${fact} absent`);
    // every operator on an absent fact is false
    for (const op of COND_OPS) {
      const arg = op === 'in' ? ['x'] : op === 'exists' ? true : op.startsWith('g') || op.startsWith('l') ? 0 : 'x';
      assert.ok(!hit({}, { [fact]: { [op]: arg } }), `${fact} ${op} absent`);
    }
    if (typeof v === 'string') {
      const s = String(v);
      assert.ok(hit(f, { [fact]: { contains: s.slice(1, -1).toUpperCase() || s } }), `${fact} contains`);
      assert.ok(!hit(g, { [fact]: { contains: s } }), `${fact} contains other`);
      assert.ok(hit(f, { [fact]: { startsWith: s.slice(0, 3).toUpperCase() } }), `${fact} startsWith`);
      assert.ok(!hit(f, { [fact]: { startsWith: s.slice(1) + 'q' } }), `${fact} startsWith no`);
      // string ordering (times, dates)
      assert.ok(hit(f, { [fact]: { gte: s } }) && hit(f, { [fact]: { lte: s } }), `${fact} gte/lte self`);
      assert.ok(!hit(f, { [fact]: { gt: s } }) && !hit(f, { [fact]: { lt: s } }), `${fact} gt/lt self`);
      assert.ok(!hit(f, { [fact]: { gt: 1 } }), `${fact}: a string is not a number`);
    } else if (typeof v === 'number') {
      assert.ok(hit(f, { [fact]: { gt: v - 1 } }) && !hit(f, { [fact]: { gt: v } }), `${fact} gt`);
      assert.ok(hit(f, { [fact]: { gte: v } }) && !hit(f, { [fact]: { gte: v + 1 } }), `${fact} gte`);
      assert.ok(hit(f, { [fact]: { lt: v + 1 } }) && !hit(f, { [fact]: { lt: v } }), `${fact} lt`);
      assert.ok(hit(f, { [fact]: { lte: v } }) && !hit(f, { [fact]: { lte: v - 1 } }), `${fact} lte`);
      assert.ok(hit(f, { [fact]: { contains: String(v) } }), `${fact} contains digits`);
    } else {
      // booleans: no substring or ordering tests
      assert.ok(!hit(f, { [fact]: { contains: 'tru' } }), `${fact} contains on boolean`);
      assert.ok(hit(f, { [fact]: { eq: 'TRUE' } }), `${fact}: "true" eq true`);
    }
  }
});

test('comparison details: NFKC, numeric strings, time windows, list facts', () => {
  assert.ok(hit({ label: 'ＳＨＡＲＥ' }, { label: { eq: 'share' } }), 'fullwidth folds by NFKC');
  assert.ok(hit({ value: '42' }, { value: { gt: 40 } }), 'a numeric string compares as a number');
  assert.ok(hit({ value: 10 }, { value: { eq: '10' } }), '"10" eq 10');
  assert.ok(!hit({ value: 'lots' }, { value: { gt: 0 } }));
  assert.ok(hit({ time: '18:05' }, { time: { gte: '18:00' } }) && !hit({ time: '07:59' }, { time: { gte: '18:00' } }));
  assert.ok(hit({ 'args.tags': ['draft', 'Final'] }, { 'args.tags': { eq: 'final' } }), 'a list fact matches by any item');
  assert.ok(!hit({ 'args.tags': ['draft'] }, { 'args.tags': { eq: 'final' } }));
  assert.ok(!hit({ label: '' }, { label: { exists: true } }), 'an empty string is absent');
  assert.ok(!hit({ label: '   ' }, { label: { exists: true } }));
  assert.ok(hit({ kind: 'press', label: 'Send' }, { kind: { eq: 'press' }, label: { eq: 'send', contains: 'en', startsWith: 's' } }), 'all ops of a fact');
  assert.ok(!hit({ kind: 'press', label: 'Send' }, { kind: { eq: 'press' }, label: { eq: 'send', contains: 'zz' } }));
  // `any`: OR of ANDs, AND-ed with `when`
  const set = setOf([{ id: 'r', then: 'block', when: { effect: { eq: 'send' } }, any: [{ weekday: { eq: 'sun' } }, { time: { gte: '18:00' } }] }]);
  assert.equal(evaluate({ effect: 'send', weekday: 'sun', time: '10:00' }, set).level, 'block');
  assert.equal(evaluate({ effect: 'send', weekday: 'mon', time: '19:00' }, set).level, 'block');
  assert.equal(evaluate({ effect: 'send', weekday: 'mon', time: '10:00' }, set).level, null);
  assert.equal(evaluate({ effect: 'edit', weekday: 'sun', time: '19:00' }, set).level, null);
  // prototype keys are not facts
  assert.equal(evaluate(Object.assign(Object.create({ kind: 'press' })), one({ kind: { eq: 'press' } })).level, null);
});

test('strictest wins; the first by path then file order is cited', () => {
  const set = setOf([
    { id: 'c1', then: 'confirm', when: { kind: { eq: 'press' } } },
    { id: 'c2', then: 'confirm', when: { kind: { eq: 'press' } } },
    { id: 'b1', then: 'block', when: { label: { eq: 'publish' } } },
    { id: 'b2', then: 'block', when: { kind: { eq: 'press' } } },
  ]);
  const c = evaluate({ kind: 'press', label: 'Save' }, set);
  assert.equal(c.level, 'block');
  assert.equal(c.rule.id, 'b2', 'block beats confirm even when the confirm comes first');
  const b = evaluate({ kind: 'press', label: 'Publish' }, set);
  assert.deepEqual(b.rule, { id: 'b1', title: 'Title b1', path: '/p/002.md' }, 'the first matching block is cited');
  const only = setOf([{ id: 'c1', then: 'confirm', when: { kind: { eq: 'press' } } }, { id: 'c2', then: 'confirm', when: { kind: { eq: 'press' } } }]);
  assert.equal(evaluate({ kind: 'press' }, only).rule.id, 'c1');
  assert.deepEqual(evaluate({ kind: 'click' }, only), { level: null, rule: null, broken: false });
  assert.deepEqual(evaluate({ kind: 'click' }, null), { level: null, rule: null, broken: false });
  assert.deepEqual(evaluate({ kind: 'click' }, { rules: [] }), { level: null, rule: null, broken: false });
});

test('a broken file: every non-read step asks, reads do not, a matched block still blocks', () => {
  const set = setOf([{ id: 'b', then: 'block', when: { label: { eq: 'delete' } } }], [{ path: '/dev/policies/oops.md', errors: ['bad'] }]);
  for (const f of [{ kind: 'click', level: 'confirm' }, { kind: 'type_text' }, { kind: 'type' }, { kind: 'press' }, { kind: 'drag' },
    { kind: 'tool', effect: 'edit' }, { kind: 'tool' }, { kind: 'click_at', level: 'block' }]) {
    const v = evaluate(f, set);
    assert.equal(v.level, 'confirm', JSON.stringify(f));
    assert.equal(v.broken, true);
    assert.equal(v.brokenPath, '/dev/policies/oops.md');
    assert.equal(v.rule, null);
  }
  for (const f of [{ kind: 'click', level: 'auto' }, { kind: 'look', level: 'auto' }, { kind: 'scroll_at', level: 'auto' }, { kind: 'tool', effect: 'none', level: 'auto' }]) {
    const v = evaluate(f, set);
    assert.equal(v.level, null, JSON.stringify(f));
    assert.equal(v.broken, true);
  }
  assert.equal(evaluate({ kind: 'click', label: 'Delete' }, set).level, 'block');
  const withConfirm = setOf([{ id: 'c', then: 'confirm', when: { kind: { eq: 'press' } } }], [{ path: '/x.md', errors: [] }]);
  const v = evaluate({ kind: 'press' }, withConfirm);
  assert.equal(v.rule.id, 'c', 'a matched rule is cited over the broken file');
  assert.equal(v.brokenPath, undefined);
  assert.ok(isNonRead({ kind: 'tool', effect: 'send' }) && !isNonRead({ kind: 'tool', effect: 'none', level: 'auto' }));
});

test('applyPolicy: auto → confirm builds a touch-only card that starts with the rule', () => {
  const v = evaluate({ kind: 'click_at' }, setOf([{ id: 'canva-any', then: 'confirm', when: { kind: { eq: 'click_at' } }, title: 'Anything in Canva needs a tap' }]));
  const calls = [];
  const cardFor = (category, o) => {
    calls.push([category, o.assessment.level]);
    return { title: 'Use the page?', detail: '' };
  };
  const out = applyPolicy(A('auto'), v, { cardFor });
  assert.equal(out.level, 'confirm');
  assert.equal(out.confirmBy, 'touch_only');
  assert.deepEqual(out.card, { title: 'Use the page?', detail: 'Rule: Anything in Canva needs a tap · Using the page' });
  assert.deepEqual(out.rule, { id: 'canva-any', title: 'Anything in Canva needs a tap' });
  assert.deepEqual(out.permit, A('auto').permit, 'the permit is never widened');
  assert.equal(out.reason, 'built_in');
  assert.deepEqual(calls, [['standardInput', 'auto']]);
  // without cardFor (or a cardFor that fails) the category label is the title
  assert.equal(applyPolicy(A('auto', 'dataRead'), v).card.title, 'Reading records?');
  assert.equal(applyPolicy(A('auto', 'dataRead'), v, { cardFor: () => { throw new Error('x'); } }).card.title, 'Reading records?');
  // a long title is cut to 50 in the card
  const long = 'L'.repeat(70);
  const lv = { level: 'confirm', rule: { id: 'l', title: long, path: '/l.md' }, broken: false };
  assert.ok(applyPolicy(A('auto'), lv).card.detail.startsWith(`Rule: ${'L'.repeat(49)}…`));
});

test('applyPolicy: confirm keeps its card and gains the rule first; a model citation gives way', () => {
  const v = { level: 'confirm', rule: { id: 'd', title: 'Discounts over 10% need a manager', path: '/d.md' }, broken: false };
  const out = applyPolicy(A('confirm', 'recordWrite', { card: { title: 'Save S00042?', detail: 'Rule: Model cited · Button “Save”' } }), v);
  assert.equal(out.card.title, 'Save S00042?');
  assert.equal(out.card.detail, 'Rule: Discounts over 10% need a manager · Button “Save”');
  assert.equal(out.confirmBy, 'touch_only', 'a rule card is touch only');
  assert.ok(Array.from(out.card.detail).length <= 120);
});

test('applyPolicy: confirm → block refuses with policy:<id>; block stays block with its own reason', () => {
  const v = { level: 'block', rule: { id: 'canva-publish-staff', title: 'Publishing in Canva needs staff', path: '/c.md' }, broken: false };
  for (const lvl of ['auto', 'confirm']) {
    const out = applyPolicy(A(lvl, 'outboundSend'), v);
    assert.equal(out.level, 'block');
    assert.equal(out.reason, 'policy:canva-publish-staff');
    assert.equal(out.card, null);
    assert.equal(out.permit, null);
    assert.deepEqual(out.rule, { id: 'canva-publish-staff', title: 'Publishing in Canva needs staff' });
  }
  const floor = applyPolicy(A('block', 'financialTransaction', { reason: 'floor' }), v);
  assert.equal(floor.level, 'block');
  assert.equal(floor.reason, 'floor', 'outermost wins');
});

test('applyPolicy: a broken file card names the file only', () => {
  const v = { level: 'confirm', rule: null, broken: true, brokenPath: '/home/x/.local/share/maslow-hands/kb/policies/oops.md' };
  const out = applyPolicy(A('auto'), v, { cardFor: () => ({ title: 'Use the page?', detail: '' }) });
  assert.equal(out.level, 'confirm');
  assert.equal(out.card.detail, 'A rule file has a mistake: oops.md. Ask staff · Using the page');
  assert.equal(out.ruleFile, 'oops.md');
  assert.equal(out.rule, undefined);
  const c = applyPolicy(A('confirm'), v);
  assert.equal(c.card.detail, 'A rule file has a mistake: oops.md. Ask staff · Button “Save”');
});

test('applyPolicy: no verdict, null level and bad input', () => {
  const a = A('auto');
  assert.equal(applyPolicy(a, null), a);
  assert.equal(applyPolicy(a, { level: null, rule: null, broken: false }), a);
  assert.equal(applyPolicy(a, { level: 'auto', rule: null, broken: false }), a);
  assert.equal(applyPolicy(null, null).level, 'block');
  assert.equal(applyPolicy({ level: 'allow' }, null).level, 'block');
  const frozen = Object.freeze(A('confirm'));
  applyPolicy(frozen, { level: 'block', rule: { id: 'x', title: 'X' }, broken: false }); // never mutates
});

test('property: no rule, verdict or broken file ever lowers a level', () => {
  let seed = 7;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const levels = ['auto', 'confirm', 'block'];
  const kinds = ['click', 'click_at', 'type_text', 'press', 'drag', 'tool', 'look', 'scroll_at'];
  const effects = ['none', 'edit', 'send', 'publish', undefined];
  for (let i = 0; i < 3000; i++) {
    const a = A(levels[rnd(3)], CATEGORIES[rnd(CATEGORIES.length)]);
    const rules = Array.from({ length: rnd(4) }, (_, k) => ({
      id: `r${k}`, then: ['confirm', 'block'][rnd(2)],
      when: rnd(2) ? { kind: { in: [kinds[rnd(kinds.length)], kinds[rnd(kinds.length)]] } } : { effect: { eq: effects[rnd(4)] } },
    }));
    const broken = rnd(3) === 0 ? [{ path: '/b.md', errors: ['x'] }] : [];
    const facts = { kind: kinds[rnd(kinds.length)], effect: effects[rnd(5)], level: a.level, category: a.category };
    const v = evaluate(facts, setOf(rules, broken));
    const out = applyPolicy(a, v, { cardFor: () => ({ title: 'Go?', detail: '' }) });
    assert.ok(LEVEL_RANK[out.level] >= LEVEL_RANK[a.level], `lowered ${a.level} → ${out.level}`);
    if (out.level === 'confirm') assert.ok(out.card?.title, 'a confirm always has a card');
    if (out.level === 'block') assert.equal(out.permit, null);
    if (a.permit && out.permit) assert.deepEqual(out.permit, a.permit, 'the permit is never changed');
  }
});

test('MCP: the spec example blocks an export for the public and lets staff through', () => {
  const set = setOf([{ id: 'canva-publish-staff', then: 'block', title: 'Publishing in Canva needs staff',
    when: { app: { in: ['mcp:canva', 'web:https://www.canva.com'] }, effect: { in: ['send', 'publish'] }, audience: { eq: 'public' } } }]);
  const action = { kind: 'tool', name: 'canva__export-design', args: { design_id: 'DAF123', format: { type: 'pdf', pages: [1, 2] } } };
  const mcpTool = { server: 'canva', tool: 'export-design', cls: 'send', category: 'outboundSend', level: 'confirm', mcp: true };
  const pub = factsFor(action, { mcpTool, audience: 'public', assessment: A('confirm', 'outboundSend') });
  assert.equal(pub.app, 'mcp:canva');
  assert.equal(pub.effect, 'send');
  assert.equal(pub['args.design_id'], 'DAF123');
  assert.equal(pub['args.format.type'], 'pdf');
  assert.deepEqual(pub['args.format.pages'], [1, 2]);
  assert.equal(evaluate(pub, set).level, 'block');
  const staff = factsFor(action, { mcpTool, audience: 'staff', assessment: A('confirm', 'outboundSend') });
  assert.equal(evaluate(staff, set).level, null);
  // a rule on an argument
  const argRule = setOf([{ id: 'no-pdf', then: 'confirm', when: { tool: { eq: 'export-design' }, 'args.format.type': { eq: 'PDF' } } }]);
  assert.equal(evaluate(staff, argRule).rule.id, 'no-pdf');
  // a read-class tool has effect none: a broken file does not make it ask
  const read = factsFor({ kind: 'tool', name: 'canva__list', args: {} }, { mcpTool: { server: 'canva', tool: 'list-designs', cls: 'read', category: 'dataRead', level: 'auto' }, assessment: A('auto', 'dataRead') });
  assert.equal(read.effect, 'none');
  assert.equal(evaluate(read, setOf([], [{ path: '/b.md', errors: ['x'] }])).level, null);
});

test('the typed value never reaches applyPolicy output or the activity line', () => {
  const secret = 'Hunter2-Secret-99';
  const action = { kind: 'type_text', text: secret, effect: 'edit' };
  const facts = factsFor(action, { route: 'desktop', target: { cls: 'libreoffice', appId: 'cls:libreoffice' }, focusedLabel: { text: 'Discount' }, assessment: A('auto') });
  assert.equal(facts.value, secret);
  const set = setOf([{ id: 'typed', then: 'confirm', when: { value: { contains: 'secret' } } }]);
  const v = evaluate(facts, set);
  assert.equal(v.rule.id, 'typed');
  assert.ok(!JSON.stringify(v).includes(secret));
  const out = applyPolicy(A('auto'), v, { cardFor: () => ({ title: 'Type here?', detail: '' }) });
  assert.ok(!JSON.stringify(out).includes(secret));
  const line = desktopStepLine({ run: 'r-1', n: 1, route: 'desktop', target: { cls: 'libreoffice', appId: 'cls:libreoffice' }, action, assessment: out, by: 'touch', profile: 'desktop' });
  assert.ok(!JSON.stringify(line).toLowerCase().includes(secret.toLowerCase()));
  assert.equal(line.len, secret.length);
  // an MCP argument neither
  const mv = evaluate(factsFor({ kind: 'tool', args: { body: secret } }, { mcpTool: { server: 's', tool: 't', cls: 'send' } }),
    setOf([{ id: 'a', then: 'block', when: { 'args.body': { exists: true } } }]));
  assert.ok(!JSON.stringify(applyPolicy(A('confirm'), mv)).includes(secret));
});

test('policySummary lists rules and broken files for Hub, without conditions', () => {
  const s = policySummary(setOf([{ id: 'a', then: 'block', when: { kind: { eq: 'press' } } }], [{ path: '/b.md', errors: ['line 3: bad'] }]));
  assert.deepEqual(s, { rules: [{ id: 'a', title: 'Title a', then: 'block', path: '/p/000.md' }], broken: [{ path: '/b.md', errors: ['line 3: bad'] }] });
  assert.deepEqual(policySummary(null), { rules: [], broken: [] });
});

test('speed: 200 rules × 1,000 requests under 50 ms', (t) => {
  const kinds = ['click', 'click_at', 'type_text', 'press', 'drag', 'tool'];
  const rules = Array.from({ length: 200 }, (_, i) => ({
    id: `r${i}`, then: i % 7 === 0 ? 'block' : 'confirm',
    when: { app: { in: [`web:https://site${i}.example`, `mcp:server${i}`] }, effect: { in: ['send', 'publish'] }, audience: { eq: 'public' } },
    ...(i % 3 === 0 ? { any: [{ time: { gte: '18:00' } }, { label: { contains: `word${i}` } }] } : {}),
  }));
  const set = setOf(rules);
  const requests = Array.from({ length: 1000 }, (_, i) => factsFor(
    { kind: kinds[i % kinds.length], effect: 'send', text: String(i) },
    { route: 'cdp', snapshot: { url: `https://site${i % 400}.example/p?q=1` }, audience: i % 2 ? 'public' : 'staff', label: { text: `Send word${i % 200}` },
      assessment: A('confirm', 'outboundSend'), clock: { now: () => 1_766_000_000_000 + i * 60_000 } },
  ));
  for (const f of requests.slice(0, 50)) evaluate(f, set); // compile and warm up
  let best = Infinity;
  let matched = 0;
  for (let round = 0; round < 3; round++) {
    const t0 = process.hrtime.bigint();
    matched = 0;
    for (const f of requests) if (evaluate(f, set).level) matched++;
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  t.diagnostic(`200 rules × 1000 requests: ${best.toFixed(1)} ms (best of 3), ${matched} matched`);
  assert.ok(matched > 0 && matched < 1000);
  assert.ok(best < 50, `${best} ms`);

  // Worst case: no rule has an equality test to look it up by, so every rule is tried on every step.
  const scanSet = setOf(rules.map((r, i) => ({ id: r.id, then: r.then, when: { origin: { startsWith: `https://site${i}.ex` }, label: { contains: 'word' } } })));
  for (const f of requests.slice(0, 50)) evaluate(f, scanSet);
  let worst = Infinity;
  for (let round = 0; round < 3; round++) {
    const t0 = process.hrtime.bigint();
    for (const f of requests) evaluate(f, scanSet);
    worst = Math.min(worst, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  t.diagnostic(`200 unindexed rules × 1000 requests: ${worst.toFixed(1)} ms (best of 3)`);
  assert.ok(worst < 250, `${worst} ms`); // a sanity bound only: shared CI load makes a tight one flaky
});

test('property: the rule index gives the same verdict as trying every rule', async () => {
  const { compileRule, normFact } = await import('../lib/policy/rules.mjs');
  let seed = 11;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const pool = { app: ['mcp:canva', 'web:https://a.example', 'cls:kitty'], kind: ['press', 'click', 'tool'], audience: ['public', 'staff'],
    value: [5, '5', 50], tainted: [true, 'TRUE', false], 'args.tags': [['a', 'b'], 'B', ['c']] };
  const names = Object.keys(pool);
  const pick = (k) => pool[k][rnd(pool[k].length)];
  const scalar = (k) => { const v = pick(k); return Array.isArray(v) ? v[0] : v; };
  for (let i = 0; i < 500; i++) {
    const rules = Array.from({ length: 1 + rnd(6) }, (_, k) => {
      const when = {};
      for (let j = 0; j <= rnd(2); j++) {
        const f = names[rnd(names.length)];
        when[f] = rnd(2) ? { eq: scalar(f) } : { in: [scalar(f), scalar(f)] };
      }
      const r = { id: `r${k}`, then: rnd(2) ? 'block' : 'confirm', when };
      if (rnd(3) === 0) r.any = [{ kind: { eq: scalar('kind') } }, { value: { gt: 10 } }];
      return r;
    });
    const facts = Object.fromEntries(names.filter(() => rnd(4)).map((n) => [n, pick(n)]));
    const set = setOf(rules);
    const got = evaluate(facts, set);
    const get = (n) => (Object.hasOwn(facts, n) ? normFact(facts[n]) : undefined);
    const hits = set.rules.filter((r) => compileRule(r)(get));
    const want = hits.find((r) => r.then === 'block') ?? hits[0] ?? null;
    assert.equal(got.rule?.id ?? null, want?.id ?? null, JSON.stringify({ rules, facts }));
    assert.equal(got.level, want?.then ?? null);
  }
});
