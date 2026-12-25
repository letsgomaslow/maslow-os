// Business rules as data: the `hands-rule` blocks in policy Markdown (design/WAVE2.md §3.1, §3.2).
//
// A policy file is Markdown. Its `# Title` is the card's "Rule: …" text and its prose is what
// `lookup` indexes. Enforcement comes only from fenced blocks with the info string `hands-rule`,
// each holding one rule object or an array of them:
//
//   {id: /^[a-z0-9-]{1,40}$/, then: 'confirm'|'block', when?: Cond, any?: Cond[], note?: string ≤ 80}
//
// `when` is an AND over facts; `any` is an OR of ANDs; with both, the rule needs `when` and one of
// `any`. A Cond maps a fact name to `{op: value, …}` (all ops must hold). There is no regex (no ReDoS)
// and no `not`, and `exists` only takes `true`, so a rule can only ever match more steps, never fewer:
// rules are monotone. Strings compare case-insensitively after NFKC.
//
// Pure: no file access. load.mjs reads the files, evaluate.mjs matches compiled rules against facts.

import { safeText } from '../log.mjs';

export const RULE_THEN = Object.freeze(['confirm', 'block']);

/**
 * The facts a rule may test (§3.2). `args` stands for `args.<key>` and `args.<key>.<key>`
 * (MCP arguments, top level plus one nested level); a bare `args` is not a fact.
 */
export const FACT_NAMES = Object.freeze([
  'app', 'origin', 'path', 'cls', 'route', 'kind', 'tool', 'server', 'category', 'level', 'effect',
  'label', 'field', 'value', 'args', 'erpModel', 'audience', 'preset', 'accessMode', 'profile', 'tainted',
  'weekday', 'time',
]);

export const COND_OPS = Object.freeze(['eq', 'in', 'contains', 'startsWith', 'gt', 'gte', 'lt', 'lte', 'exists']);

export const RULE_ID_RE = /^[a-z0-9-]{1,40}$/;
/** `args.<key>` or `args.<key>.<key>`; keys as MCP schemas name them. */
export const ARGS_FACT_RE = /^args\.[A-Za-z0-9_-]{1,40}(\.[A-Za-z0-9_-]{1,40})?$/;

export const RULE_LIMITS = Object.freeze({
  rules: 200, // in all (and so in one file)
  fileBytes: 64 * 1024,
  files: 500,
  note: 80,
  title: 80, // kept; the card shows 50
  factsPerCond: 24,
  any: 20,
  inItems: 64,
  string: 200,
  errors: 20,
});

const RULE_KEYS = new Set(['id', 'then', 'when', 'any', 'note']);
const FACT_SET = new Set(FACT_NAMES.filter((n) => n !== 'args'));

/** True for a fact name a rule may test. */
export function isFactName(name) {
  return typeof name === 'string' && (FACT_SET.has(name) || ARGS_FACT_RE.test(name));
}

/** The comparison form of a string: NFKC, lower case, trimmed. */
export function norm(s) {
  return String(s).normalize('NFKC').toLowerCase().trim();
}

const isPlain = (o) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const isScalar = (v) => (typeof v === 'string' && v.length <= RULE_LIMITS.string)
  || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean';
const len = (s) => Array.from(s).length;
const show = (s) => safeText(s, 40);

function condErrors(cond, at) {
  const errs = [];
  if (!isPlain(cond)) return [`${at}: must be an object of fact → test`];
  const keys = Object.keys(cond);
  if (!keys.length) errs.push(`${at}: has no facts`);
  if (keys.length > RULE_LIMITS.factsPerCond) errs.push(`${at}: more than ${RULE_LIMITS.factsPerCond} facts`);
  for (const fact of keys) {
    const fa = `${at}.${show(fact)}`;
    if (!isFactName(fact)) {
      errs.push(`${fa}: not a fact Hands knows`);
      continue;
    }
    const test = cond[fact];
    if (!isPlain(test)) {
      errs.push(`${fa}: must be an object such as {"eq": …}`);
      continue;
    }
    const ops = Object.keys(test);
    if (!ops.length) errs.push(`${fa}: has no test`);
    for (const op of ops) {
      const v = test[op];
      const oa = `${fa}.${show(op)}`;
      if (!COND_OPS.includes(op)) errs.push(`${oa}: not one of ${COND_OPS.join(', ')} (there is no regex or not)`);
      else if (op === 'eq' && !isScalar(v)) errs.push(`${oa}: a string (≤ ${RULE_LIMITS.string}), number or true/false`);
      else if (op === 'in' && (!Array.isArray(v) || !v.length || v.length > RULE_LIMITS.inItems || !v.every(isScalar))) {
        errs.push(`${oa}: a list of 1 to ${RULE_LIMITS.inItems} strings, numbers or true/false`);
      } else if ((op === 'contains' || op === 'startsWith') && (typeof v !== 'string' || !v.trim() || v.length > RULE_LIMITS.string)) {
        errs.push(`${oa}: a non-empty string (≤ ${RULE_LIMITS.string})`);
      } else if (['gt', 'gte', 'lt', 'lte'].includes(op)
        && !((typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() && v.length <= RULE_LIMITS.string))) {
        errs.push(`${oa}: a number or a non-empty string`);
      } else if (op === 'exists' && v !== true) errs.push(`${oa}: only true (rules cannot test that something is missing)`);
    }
  }
  return errs;
}

/**
 * Problems with one rule, in plain words for Hub; empty when the rule is valid.
 * @param {unknown} rule
 * @returns {string[]}
 */
export function validateRule(rule) {
  if (!isPlain(rule)) return ['a rule must be a JSON object'];
  const errs = [];
  for (const k of Object.keys(rule)) if (!RULE_KEYS.has(k)) errs.push(`${show(k)}: not a rule field (id, then, when, any, note)`);
  if (typeof rule.id !== 'string' || !RULE_ID_RE.test(rule.id)) errs.push('id: 1 to 40 of a-z, 0-9 and -');
  if (!RULE_THEN.includes(rule.then)) errs.push(`then: one of ${RULE_THEN.join(', ')}`);
  if (rule.note !== undefined && (typeof rule.note !== 'string' || len(rule.note) > RULE_LIMITS.note)) {
    errs.push(`note: a string of at most ${RULE_LIMITS.note} characters`);
  }
  if (rule.when === undefined && rule.any === undefined) errs.push('needs when or any (a rule with no test would match every step)');
  if (rule.when !== undefined) errs.push(...condErrors(rule.when, 'when'));
  if (rule.any !== undefined) {
    if (!Array.isArray(rule.any) || !rule.any.length || rule.any.length > RULE_LIMITS.any) {
      errs.push(`any: a list of 1 to ${RULE_LIMITS.any} tests`);
    } else rule.any.forEach((c, i) => errs.push(...condErrors(c, `any[${i}]`)));
  }
  return errs;
}

// ---------------------------------------------------------------- parsing

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function cleanTitle(s) {
  return safeText(String(s ?? '').replace(/[*_`#]+/g, ' '), RULE_LIMITS.title);
}

/**
 * Parse one policy file. A file with any problem gives no rules at all (§3.3: the loader then makes
 * every write ask). A file with no `hands-rule` block is prose only: no rules, no errors.
 * @param {string} text
 * @param {{path?:string}} [o]
 * @returns {{title:string, rules:object[], errors:string[]}}
 */
export function parsePolicyFile(text, { path = '' } = {}) {
  const errors = [];
  const src = String(text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (Buffer.byteLength(src, 'utf8') > RULE_LIMITS.fileBytes) {
    return { title: '', rules: [], errors: [`the file is over ${RULE_LIMITS.fileBytes / 1024} KB`] };
  }
  const lines = src.split('\n');
  let start = 0;
  let title = '';
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) {
      const t = lines.slice(1, end).map((l) => /^title:\s*(.+)$/.exec(l)).find(Boolean);
      if (t) title = cleanTitle(t[1].trim().replace(/^["']|["']$/g, ''));
      start = end + 1;
    }
  }

  const blocks = []; // {line, body}
  let fence = null; // {ch, n, rule, line, body[]}
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    const f = FENCE_RE.exec(l);
    if (fence) {
      if (f && f[1][0] === fence.ch && f[1].length >= fence.n && !f[2].trim()) {
        if (fence.rule) blocks.push({ line: fence.line, body: fence.body.join('\n') });
        fence = null;
      } else if (fence.rule) fence.body.push(l);
      continue;
    }
    if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
      const info = f[2].trim().split(/\s+/)[0] ?? '';
      fence = { ch: f[1][0], n: f[1].length, rule: info === 'hands-rule', line: i + 1, body: [] };
      continue;
    }
    if (!title) {
      const h = /^ {0,3}#\s+(.*?)\s*#*\s*$/.exec(l);
      if (h) title = cleanTitle(h[1]);
    }
  }
  if (fence?.rule) errors.push(`line ${fence.line}: the hands-rule block is never closed`);

  const rules = [];
  const ids = new Set();
  for (const b of blocks) {
    let parsed;
    try {
      parsed = JSON.parse(b.body);
    } catch {
      errors.push(`line ${b.line}: the hands-rule block is not valid JSON`);
      continue;
    }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (!list.length) errors.push(`line ${b.line}: the hands-rule block is an empty list`);
    list.forEach((r, k) => {
      const at = `line ${b.line}${list.length > 1 ? ` rule ${k + 1}` : ''}`;
      const errs = validateRule(r);
      if (errs.length) {
        errors.push(...errs.map((e) => `${at}${typeof r?.id === 'string' && RULE_ID_RE.test(r.id) ? ` (${r.id})` : ''}: ${e}`));
        return;
      }
      if (ids.has(r.id)) {
        errors.push(`${at}: the id ${r.id} is used twice in this file`);
        return;
      }
      ids.add(r.id);
      rules.push(copyRule(r));
    });
  }
  if (rules.length > RULE_LIMITS.rules) errors.push(`more than ${RULE_LIMITS.rules} rules`);
  if ((rules.length || errors.length) && !title) errors.push('a file with rules needs a "# Title" line (it is the card\'s "Rule: …" text)');
  void path;
  return {
    title,
    rules: errors.length ? [] : rules,
    errors: errors.slice(0, RULE_LIMITS.errors).map((e) => safeText(e, 160)),
  };
}

/** A deep, frozen copy of a valid rule (only the known fields). */
function copyRule(r) {
  const cond = (c) => Object.freeze(Object.fromEntries(Object.entries(c).map(([k, t]) => [k, Object.freeze(
    Object.fromEntries(Object.entries(t).map(([op, v]) => [op, Array.isArray(v) ? Object.freeze([...v]) : v])),
  )])));
  const out = { id: r.id, then: r.then };
  if (r.when !== undefined) out.when = cond(r.when);
  if (r.any !== undefined) out.any = Object.freeze(r.any.map(cond));
  if (r.note !== undefined) out.note = safeText(r.note, RULE_LIMITS.note);
  return out;
}

// ---------------------------------------------------------------- compiling

/** Comparison form of a scalar rule value. */
const nv = (v) => (typeof v === 'string' ? norm(v) : v);
/** String form of a normalized scalar. */
const sv = (v) => (typeof v === 'string' ? v : String(v).toLowerCase());

/**
 * The keys `eq` and `in` compare: equal types compare as they are, mixed ones by their string form
 * ("10" eq 10, "TRUE" eq true; matching more is the strict side). `ruleKey` takes a raw rule value,
 * `factKey` a normFact value (one scalar). The rule index uses the same keys.
 */
export const ruleKey = (v) => sv(nv(v));
export const factKey = (f) => sv(f);

/**
 * The fact a rule can be looked up by: a `when` fact tested with `eq` or `in`, and its keys; null
 * when the rule must be tried on every step (only `any`, or no equality test in `when`).
 * @returns {{fact:string, keys:string[]}|null}
 */
export function indexKeyOf(rule) {
  const when = rule?.when;
  if (!when || typeof when !== 'object') return null;
  let best = null;
  for (const [fact, t] of Object.entries(when)) {
    if (!t || typeof t !== 'object') continue;
    const vals = t.eq !== undefined ? [t.eq] : Array.isArray(t.in) ? t.in : null;
    if (!vals || !vals.every((v) => ['string', 'number', 'boolean'].includes(typeof v))) continue;
    // Few-valued facts (audience, kind …) split the steps badly: prefer an app, tool, label …
    const score = (BROAD_FACTS.has(fact) ? 1000 : 0) + vals.length;
    if (!best || score < best.score) best = { fact, keys: [...new Set(vals.map(ruleKey))], score };
  }
  return best && { fact: best.fact, keys: best.keys };
}
const BROAD_FACTS = new Set(['audience', 'tainted', 'profile', 'route', 'level', 'weekday', 'accessMode', 'preset', 'effect', 'category', 'kind']);
const NUMERIC_RE = /^[-+]?\d+(\.\d+)?$/;
const asNum = (f) => (typeof f === 'number' ? f : typeof f === 'string' && NUMERIC_RE.test(f) ? Number(f) : NaN);

function opTest(op, raw) {
  switch (op) {
    // eq and in compare keys, which agree with scalarEq ("10" eq 10, "TRUE" eq true).
    case 'eq': { const k = ruleKey(raw); return (f) => factKey(f) === k; }
    case 'in': { const ks = new Set(raw.map(ruleKey)); return (f) => ks.has(factKey(f)); }
    case 'contains': { const r = norm(raw); return (f) => typeof f !== 'boolean' && sv(f).includes(r); }
    case 'startsWith': { const r = norm(raw); return (f) => typeof f !== 'boolean' && sv(f).startsWith(r); }
    case 'exists': return () => true; // a present fact (absent ones never reach a test)
    default: {
      const cmp = op === 'gt' ? (a, b) => a > b : op === 'gte' ? (a, b) => a >= b : op === 'lt' ? (a, b) => a < b : (a, b) => a <= b;
      if (typeof raw === 'number') return (f) => { const n = asNum(f); return Number.isFinite(n) && cmp(n, raw); };
      const r = norm(raw);
      return (f) => typeof f === 'string' && cmp(f, r);
    }
  }
}

function allOps(ops, f) {
  for (let i = 0; i < ops.length; i++) if (!ops[i](f)) return false;
  return true;
}

/** One fact's tests hold for the fact (a list fact: for one of its items). */
function factHolds(ops, f) {
  if (!Array.isArray(f)) return allOps(ops, f);
  for (let i = 0; i < f.length; i++) if (allOps(ops, f[i])) return true;
  return false;
}

function compileCond(cond) {
  const tests = Object.entries(cond).map(([fact, t]) => ({ fact, ops: Object.entries(t).map(([op, v]) => opTest(op, v)) }));
  return (get) => {
    for (let i = 0; i < tests.length; i++) {
      const f = get(tests[i].fact);
      if (f === undefined || !factHolds(tests[i].ops, f)) return false;
    }
    return true;
  };
}

/**
 * A matcher for a valid rule: `(get) => boolean`, where `get(fact)` gives the normalized fact
 * (see normFact) or undefined when it is absent.
 */
export function compileRule(rule) {
  const when = rule.when ? compileCond(rule.when) : null;
  const any = rule.any ? rule.any.map(compileCond) : null;
  return (get) => {
    if (when && !when(get)) return false;
    if (!any) return true;
    for (let i = 0; i < any.length; i++) if (any[i](get)) return true;
    return false;
  };
}

/**
 * The comparison form of a fact: strings normalized, finite numbers and booleans kept, arrays of
 * those mapped; undefined for an absent or empty fact (so `exists` and every other test fail).
 */
export function normFact(v) {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string') {
    const s = norm(v);
    return s ? s : undefined;
  }
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'boolean') return v;
  if (Array.isArray(v)) {
    const a = v.map(normFact).filter((x) => x !== undefined && !Array.isArray(x));
    return a.length ? a : undefined;
  }
  return undefined;
}
