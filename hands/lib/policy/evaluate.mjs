// Match the business rules against one step's facts and raise its assessment (design/WAVE2.md §3.3).
//
// Order in a step: the built-in assess (and mcpAssess for `tool`), then evaluate + applyPolicy,
// then the card, then applyFloor as today. Rules only ever raise:
//   auto → confirm   the card is touch only; its detail starts "Rule: <title>";
//   confirm → block  the refusal's reason is `policy:<id>`;
//   block stays block with its own (outer) reason.
// Strictest wins (block, then confirm); among rules with the same result the first by file path,
// then by order in the file, is cited.
//
// A broken policy file (fail safe, never stranding): every non-read step needs a tap, with the card
// "A rule file has a mistake: <file>. Ask staff". Non-read = a level above auto before policy, or
// `type`, `type_text`, `press`, `drag`, or a `tool` whose effect is not `none` (MCP class edit or above).
//
// The verdict and the raised assessment carry the rule's id, title and path only: never facts, the
// typed `value` or MCP arguments.

import { basename } from 'node:path';
import { CATEGORY_LABELS } from '../protocol.mjs';
import { safeText } from '../log.mjs';
import { LEVEL_RANK } from '../risk/categories.mjs';
import { compileRule, normFact, indexKeyOf, factKey } from './rules.mjs';

const CARD_TITLE_MAX = 60;
/** runs.mjs caps a card's detail at 120. */
const CARD_DETAIL_MAX = 120;
const RULE_TITLE_MAX = 50;
const INPUT_KINDS = new Set(['type', 'type_text', 'press', 'drag']);

const compiled = new WeakMap(); // rule object → matcher

function matcherOf(rule) {
  let m = compiled.get(rule);
  if (!m) {
    try {
      m = compileRule(rule);
    } catch {
      m = () => true; // a rule that cannot be compiled matches everything: fail safe
    }
    compiled.set(rule, m);
  }
  return m;
}

const indexes = new WeakMap(); // rules array → {byFact: Map(fact → Map(key → rule index[])), scan: rule index[]}

/**
 * Rules grouped by an equality test in their `when` (most rules name an app, a kind or a tool), so a
 * step is only matched against the rules that can apply to it. Built once per rules array: treat a
 * PolicySet as immutable (loadPolicies freezes its arrays); a new set is a new load.
 */
function indexOfRules(rules) {
  let ix = indexes.get(rules);
  if (ix && ix.n === rules.length) return ix;
  ix = { byFact: new Map(), scan: [], n: rules.length };
  rules.forEach((r, i) => {
    let k = null;
    try {
      k = indexKeyOf(r);
    } catch {
      k = null;
    }
    if (!k) {
      ix.scan.push(i);
      return;
    }
    let m = ix.byFact.get(k.fact);
    if (!m) ix.byFact.set(k.fact, (m = new Map()));
    for (const key of k.keys) {
      if (!m.has(key)) m.set(key, []);
      m.get(key).push(i);
    }
  });
  indexes.set(rules, ix);
  return ix;
}

/** The indexes of the rules that may match, in file order. */
function candidates(rules, get) {
  const ix = indexOfRules(rules);
  if (!ix.byFact.size) return ix.scan;
  const out = [...ix.scan];
  for (const [fact, m] of ix.byFact) {
    const f = get(fact);
    if (f === undefined) continue;
    for (const v of Array.isArray(f) ? f : [f]) {
      const hits = m.get(factKey(v));
      if (hits) for (const i of hits) out.push(i);
    }
  }
  out.sort((a, b) => a - b);
  return out;
}

/** A step that is more than reading (§3.3), judged from its facts. */
export function isNonRead(facts) {
  const f = facts ?? {};
  if (f.level === 'confirm' || f.level === 'block') return true;
  if (INPUT_KINDS.has(f.kind)) return true;
  if (f.kind === 'tool' && f.effect !== 'none') return true;
  return false;
}

// The title is passed on as loaded; applyPolicy makes it safe once (safeText twice would turn "…" into "...").
const ruleRef = (r) => ({ id: r.id, title: typeof r.title === 'string' ? r.title.slice(0, 400) : '', path: typeof r.path === 'string' ? r.path : '' });

/**
 * @param {Record<string, unknown>} facts from factsFor
 * @param {{rules:object[], broken?:{path:string}[]}|null} set from loadPolicies; null = no policies
 * @returns {{level:'confirm'|'block'|null, rule:{id:string, title:string, path:string}|null,
 *            broken:boolean, brokenPath?:string}}
 *   `level` null: no rule matched and no broken file applies. `broken`: the set has a broken file;
 *   `brokenPath`: the first one, when it raised this step.
 */
export function evaluate(facts, set) {
  if (!set || typeof set !== 'object') return { level: null, rule: null, broken: false };
  const rules = Array.isArray(set.rules) ? set.rules : [];
  const broken = Array.isArray(set.broken) && set.broken.length > 0;
  const cache = new Map();
  const src = facts ?? {};
  const get = (name) => {
    if (cache.has(name)) return cache.get(name);
    const v = Object.hasOwn(src, name) ? normFact(src[name]) : undefined;
    cache.set(name, v);
    return v;
  };
  let best = null;
  let last = -1;
  for (const i of candidates(rules, get)) {
    if (i === last) continue; // listed under two keys
    last = i;
    const r = rules[i];
    if (!r || (r.then !== 'block' && r.then !== 'confirm')) continue;
    if (best && r.then !== 'block') continue; // a confirm is already cited; only a block can beat it
    if (!matcherOf(r)(get)) continue;
    best = r;
    if (r.then === 'block') break;
  }
  let level = best?.then ?? null;
  const out = { level, rule: best ? ruleRef(best) : null, broken };
  if (broken && level !== 'block' && isNonRead(src)) {
    level = 'confirm';
    out.level = level;
    if (!best) out.brokenPath = typeof set.broken[0]?.path === 'string' ? set.broken[0].path : '';
  }
  return out;
}

const fallbackCard = (category) => ({ title: `${CATEGORY_LABELS[category] ?? 'Go ahead'}?`, detail: '' });

/** Cut already-safe card text to `n` characters (no second safeText: NFKC would turn "…" into "..."). */
function cap(s, n) {
  const a = Array.from(String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' '));
  return a.length <= n ? a.join('') : `${a.slice(0, n - 1).join('').trimEnd()}…`;
}

function joinDetail(parts) {
  const seen = new Set();
  const keep = parts.map((p) => String(p ?? '').trim()).filter((p) => p && !seen.has(p) && seen.add(p));
  return cap(keep.join(' · '), CARD_DETAIL_MAX);
}

/**
 * Raise an assessment by a verdict. Never lowers a level, never widens a permit, never mutates its input.
 * @param {object} assessment types.md Assessment
 * @param {ReturnType<typeof evaluate>|null} verdict
 * @param {{cardFor?:(category:string, o:{assessment:object})=>({title:string, detail?:string}|null)}} [o]
 *   cardFor: builds the category card for a step that had none (risk/policy.mjs, integrator).
 * @returns {object} the assessment; when a rule applied it gains `rule:{id, title}` (for the audit
 *   line `rule: <id>` and the overlay's "Not allowed by the rule: <title>"); a broken-file card
 *   gains `ruleFile:<basename>`.
 */
export function applyPolicy(assessment, verdict, { cardFor } = {}) {
  if (!assessment || typeof assessment !== 'object' || !(assessment.level in LEVEL_RANK)) {
    return { level: 'block', category: assessment?.category ?? 'standardInput', reason: 'bad_assessment', card: null, confirmBy: 'touch_only', permit: null };
  }
  const want = verdict?.level;
  if (want !== 'confirm' && want !== 'block') return assessment;
  const rule = verdict.rule && typeof verdict.rule.id === 'string'
    ? { id: verdict.rule.id, title: safeText(verdict.rule.title ?? '', 80) } : null;
  const ruleLine = rule ? `Rule: ${safeText(rule.title || rule.id, RULE_TITLE_MAX)}` : null;
  const file = !rule && verdict.broken && typeof verdict.brokenPath === 'string'
    ? safeText(basename(verdict.brokenPath), 40) || 'a policy file' : null;
  const fileLine = file ? `A rule file has a mistake: ${file}. Ask staff` : null;

  if (assessment.level === 'block') {
    // Outermost wins: a step the built-in rules or the floor already refuse keeps its reason.
    return rule ? { ...assessment, rule } : assessment;
  }
  if (want === 'block') {
    if (!rule) return { ...assessment, level: 'block', reason: 'policy', card: null, permit: null };
    return { ...assessment, level: 'block', reason: `policy:${rule.id}`, card: null, permit: null, rule };
  }
  // want === 'confirm'
  const lead = ruleLine ?? fileLine;
  if (!lead) return assessment;
  let base = assessment.card;
  if (!base) {
    try {
      base = typeof cardFor === 'function' ? cardFor(assessment.category, { assessment }) : null;
    } catch {
      base = null;
    }
    if (!base || typeof base.title !== 'string' || !base.title) base = fallbackCard(assessment.category);
  }
  const categoryLabel = assessment.level === 'auto' ? CATEGORY_LABELS[assessment.category] : null;
  // A matched rule's line replaces nothing else on the card; any older "Rule: …" (a model citation) gives way.
  const rest = String(base.detail ?? '').split(' · ').filter((p) => !/^Rule: /.test(p)).join(' · ');
  const card = {
    title: cap(base.title, CARD_TITLE_MAX),
    detail: joinDetail([lead, categoryLabel, rest]),
  };
  const out = { ...assessment, level: 'confirm', card, confirmBy: 'touch_only' };
  if (rule) out.rule = rule;
  if (fileLine) out.ruleFile = file;
  return out;
}

/**
 * What Hub shows (read only): every loaded rule and every broken file.
 * @param {{rules?:object[], broken?:{path:string, errors:string[]}[]}|null} set
 * @returns {{rules:{id:string, title:string, then:string, path:string}[], broken:{path:string, errors:string[]}[]}}
 */
export function policySummary(set) {
  const rules = (Array.isArray(set?.rules) ? set.rules : []).map((r) => ({
    id: r.id, title: safeText(r.title ?? '', 80), then: r.then, path: typeof r.path === 'string' ? r.path : '',
  }));
  const broken = (Array.isArray(set?.broken) ? set.broken : []).map((b) => ({
    path: typeof b.path === 'string' ? b.path : '',
    errors: (Array.isArray(b.errors) ? b.errors : []).map((e) => safeText(e, 160)),
  }));
  return { rules, broken };
}
