// The recipe bench (design/WAVE3.md §3.4): which combination of brains and
// shortcuts makes Hands most useful for the money and the wait.
//
// A recipe is {id, label, planner:{name, model, dataTier?, endpoint?},
// step:{…}|null, instant:boolean, replay:boolean}. runRecipes runs every eval
// task `repeat` times per recipe through a driver and summarises:
//   success rate; success rate leaving out runs that stopped only because no one
//   could tap (`needsTouch`, the independent review's correction: that is not a
//   failure of the brain); p50/p90 time per task; p50 time per brain turn; brain
//   calls; tokens in and out; cost (providers/pricing.mjs: local 0, free tier 0
//   and marked "free tier", unknown prices make the total unknown, never 0).
//
// Pure: the driver does the running (bin/hands-recipes builds the real one on
// the eval driver; tests pass a fake). The bench runs only on a laptop or a test
// machine, never against the live engine (the eval driver refuses real dirs).

import * as protocol from './protocol.mjs';
import { priceOf } from './providers/pricing.mjs';
import { GROQ_MODEL_RE } from './providers/groq.mjs';
import { LOCAL_MODEL_RE, LOCAL_KINDS } from './providers/local.mjs';

export const RECIPE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_RECIPES = 40;
export const MAX_REPEAT = 20;
/** Run outcomes a driver may report. */
export const OUTCOMES = Object.freeze(['pass', 'fail', 'needsTouch', 'skipped']);
/** Brains and data tiers a recipe may name (protocol.mjs, wave 3 included). */
const BRAINS = [...protocol.PROVIDERS];
const SUBSCRIPTION = new Set(protocol.SUBSCRIPTION_PROVIDERS);
const TIERS = [...protocol.DATA_TIERS];
const BRAIN_KEYS = new Set(['name', 'model', 'dataTier', 'endpoint', 'freeTier']);
const RECIPE_KEYS = new Set(['id', 'label', 'planner', 'step', 'instant', 'replay']);

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

function modelOk(name, model) {
  if (typeof model !== 'string') return false;
  if (name === 'groq') return GROQ_MODEL_RE.test(model);
  if (name === 'local') return LOCAL_MODEL_RE.test(model);
  if (name === 'openrouter') return protocol.OPENROUTER_MODEL_RE.test(model);
  if (SUBSCRIPTION.has(name)) return model === '' || protocol.MODEL_RE.test(model);
  return protocol.MODEL_RE.test(model);
}

function checkBrain(where, b, errs, { step = false } = {}) {
  if (!isObj(b)) return errs.push(`${where}: not an object`);
  for (const k of Object.keys(b)) if (!BRAIN_KEYS.has(k)) errs.push(`${where}.${k}: unknown key`);
  if (!BRAINS.includes(b.name)) return errs.push(`${where}.name: unknown brain`);
  if (step && SUBSCRIPTION.has(b.name)) errs.push(`${where}: a subscription brain cannot be the step brain`);
  if (step && b.name === 'scripted') errs.push(`${where}: scripted cannot be the step brain`);
  if (!modelOk(b.name, b.model)) errs.push(`${where}.model: malformed`);
  if (b.dataTier !== undefined && !TIERS.includes(b.dataTier)) errs.push(`${where}.dataTier: unknown`);
  if (b.freeTier !== undefined && typeof b.freeTier !== 'boolean') errs.push(`${where}.freeTier: not a boolean`);
  if (b.name === 'local') {
    if (!isObj(b.endpoint) || !Object.hasOwn(LOCAL_KINDS, b.endpoint.kind)) errs.push(`${where}.endpoint: needs {kind: ollama|llamacpp|lmstudio}`);
    else if (b.endpoint.port !== undefined && !(Number.isInteger(b.endpoint.port) && b.endpoint.port >= 1 && b.endpoint.port <= 65535)) errs.push(`${where}.endpoint.port: bad`);
  } else if (b.endpoint !== undefined) errs.push(`${where}.endpoint: only for local`);
  return undefined;
}

/**
 * Problems with a recipe list; empty means valid.
 * @param {unknown} list
 * @returns {string[]}
 */
export function validateRecipes(list) {
  const errs = [];
  if (!Array.isArray(list)) return ['recipes: not a list'];
  if (list.length === 0 || list.length > MAX_RECIPES) errs.push(`recipes: 1 to ${MAX_RECIPES}`);
  const ids = new Set();
  list.forEach((r, i) => {
    const w = `recipes[${i}]`;
    if (!isObj(r)) return errs.push(`${w}: not an object`);
    for (const k of Object.keys(r)) if (!RECIPE_KEYS.has(k)) errs.push(`${w}.${k}: unknown key`);
    if (typeof r.id !== 'string' || !RECIPE_ID_RE.test(r.id)) errs.push(`${w}.id: malformed`);
    else if (ids.has(r.id)) errs.push(`${w}.id: duplicate`);
    else ids.add(r.id);
    if (typeof r.label !== 'string' || r.label.length < 1 || r.label.length > 80) errs.push(`${w}.label: 1 to 80 characters`);
    checkBrain(`${w}.planner`, r.planner, errs);
    if (r.step !== null) checkBrain(`${w}.step`, r.step, errs, { step: true });
    if (typeof r.instant !== 'boolean') errs.push(`${w}.instant: not a boolean`);
    if (typeof r.replay !== 'boolean') errs.push(`${w}.replay: not a boolean`);
    return undefined;
  });
  return errs;
}

/** Nearest-rank percentile of a list of numbers, or null when empty. */
export function percentile(values, p) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
}

/**
 * Sum the cost of one run's per-brain usage. Unknown prices make the total null.
 * @param {{provider:string, model:string, usage:object, freeTier?:boolean}[]} usageBy
 * @param {{table?:object, openrouterCache?:object}} pricing
 */
function runCost(usageBy, pricing) {
  let usd = 0;
  let free = false;
  for (const u of usageBy ?? []) {
    const p = priceOf(u, pricing);
    if (p.free) free = true;
    if (p.usd === null) return { usd: null, free };
    usd += p.usd;
  }
  return { usd, free };
}

/**
 * @typedef {{outcome:'pass'|'fail'|'needsTouch'|'skipped', reason?:string, durationMs?:number,
 *            brainCalls?:number, usageBy?:{provider:string, model:string, usage:{inputTokens:number, outputTokens:number}, freeTier?:boolean}[]}} RunResult
 * @typedef {{open?(recipe:object):Promise<{skip?:string}|void>, run(recipe:object, task:object, attempt:number):Promise<RunResult>,
 *            close?(recipe:object):Promise<void>}} RecipeDriver
 */

/**
 * Run every task `repeat` times per recipe.
 * @param {{recipes:object[], tasks:{id:string|number}[], repeat?:number, driver:RecipeDriver,
 *          clock?:{now():number}, pricing?:{table?:object, openrouterCache?:object},
 *          onRun?:(line:object) => void}} o
 * @returns {Promise<object>} the report
 */
export async function runRecipes({ recipes, tasks, repeat = 3, driver, clock = Date, pricing = {}, onRun = () => {} }) {
  const problems = validateRecipes(recipes);
  if (problems.length) throw new Error(`recipes invalid: ${problems.join('; ')}`);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > MAX_REPEAT) throw new Error(`repeat: 1 to ${MAX_REPEAT}`);
  const started = clock.now();
  const rows = [];
  for (const recipe of recipes) {
    const runs = [];
    let skip = null;
    try {
      skip = (await driver.open?.(recipe))?.skip ?? null;
    } catch (e) {
      skip = `open failed: ${String(e?.message ?? e).slice(0, 120)}`;
    }
    if (!skip) {
      for (const task of tasks) {
        for (let a = 0; a < repeat; a += 1) {
          let r;
          try {
            r = await driver.run(recipe, task, a);
          } catch (e) {
            r = { outcome: 'fail', reason: `driver: ${String(e?.message ?? e).slice(0, 120)}` };
          }
          if (!OUTCOMES.includes(r?.outcome)) r = { ...r, outcome: 'fail', reason: 'bad outcome' };
          const line = { recipe: recipe.id, task: task.id, attempt: a, ...r };
          runs.push(line);
          onRun(line);
        }
      }
      try {
        await driver.close?.(recipe);
      } catch { /* the next recipe opens its own */ }
    }
    rows.push(summarise(recipe, runs, skip, pricing));
  }
  return {
    version: 1,
    at: new Date(started).toISOString(),
    durationMs: clock.now() - started,
    repeat,
    tasks: tasks.map((t) => t.id),
    recipes: rows,
  };
}

function summarise(recipe, runs, skip, pricing) {
  const done = runs.filter((r) => r.outcome !== 'skipped');
  const pass = done.filter((r) => r.outcome === 'pass').length;
  const needsTouch = done.filter((r) => r.outcome === 'needsTouch').length;
  const sum = (f) => done.reduce((n, r) => n + (Number.isFinite(f(r)) ? f(r) : 0), 0);
  const brainCalls = sum((r) => r.brainCalls);
  const tok = (k) => sum((r) => (r.usageBy ?? []).reduce((n, u) => n + (Number.isFinite(u.usage?.[k]) ? u.usage[k] : 0), 0));
  let costUsd = 0;
  let free = false;
  for (const r of done) {
    const c = runCost(r.usageBy, pricing);
    if (c.free) free = true;
    costUsd = costUsd === null || c.usd === null ? null : costUsd + c.usd;
  }
  const stepMs = done.filter((r) => r.brainCalls > 0 && Number.isFinite(r.durationMs)).map((r) => r.durationMs / r.brainCalls);
  return {
    id: recipe.id,
    label: recipe.label,
    planner: `${recipe.planner.name}:${recipe.planner.model}`,
    step: recipe.step ? `${recipe.step.name}:${recipe.step.model}` : null,
    instant: recipe.instant,
    replay: recipe.replay,
    skipped: skip,
    runs: done.length,
    pass,
    needsTouch,
    fail: done.length - pass - needsTouch,
    successRate: done.length ? pass / done.length : null,
    successRateExTouch: done.length - needsTouch > 0 ? pass / (done.length - needsTouch) : null,
    p50TaskMs: percentile(done.map((r) => r.durationMs), 50),
    p90TaskMs: percentile(done.map((r) => r.durationMs), 90),
    p50StepMs: percentile(stepMs, 50),
    brainCalls,
    inputTokens: tok('inputTokens'),
    outputTokens: tok('outputTokens'),
    costUsd: done.length ? costUsd : null,
    freeTier: free,
    failures: done.filter((r) => r.outcome === 'fail').map((r) => `${r.task}#${r.attempt + 1}: ${r.reason ?? 'failed'}`).slice(0, 20),
  };
}

const pct = (x) => (x === null ? '–' : `${Math.round(x * 100)}%`);
const secs = (ms) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} s`);
const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

/**
 * The report as a Markdown table, one row per recipe, plus skips and failures.
 * @param {object} report
 * @returns {string}
 */
export function reportMarkdown(report) {
  const out = [
    `# Recipe bench, ${report.at.slice(0, 10)}`,
    '',
    `${report.tasks.length} tasks × ${report.repeat} runs per recipe. "Without touch stops" leaves out runs that stopped only because no one could tap.`,
    '',
    '| Recipe | Success | Without touch stops | Task p50 | Task p90 | Turn p50 | Brain calls | Tokens in / out | Cost |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of report.recipes) {
    if (r.skipped) {
      out.push(`| ${cell(r.label)} | skipped | | | | | | | |`);
      continue;
    }
    const cost = r.costUsd === null ? 'unknown' : `$${r.costUsd.toFixed(4)}${r.freeTier ? ' (free tier)' : ''}`;
    out.push(`| ${cell(r.label)} | ${pct(r.successRate)} (${r.pass}/${r.runs}) | ${pct(r.successRateExTouch)} | ${secs(r.p50TaskMs)} | ${secs(r.p90TaskMs)} `
      + `| ${secs(r.p50StepMs)} | ${r.brainCalls} | ${r.inputTokens} / ${r.outputTokens} | ${cost} |`);
  }
  const skipped = report.recipes.filter((r) => r.skipped);
  if (skipped.length) {
    out.push('', '## Skipped', '');
    for (const r of skipped) out.push(`- ${cell(r.label)}: ${cell(r.skipped)}`);
  }
  const failed = report.recipes.filter((r) => r.failures?.length);
  if (failed.length) {
    out.push('', '## Failures', '');
    for (const r of failed) out.push(`- ${cell(r.label)}: ${r.failures.map(cell).join('; ')}`);
  }
  return `${out.join('\n')}\n`;
}

// ------------------------------------------------------------------ helpers for the real driver

/** Failure codes that mean "nobody could tap", not "the brain got it wrong". */
export const NEEDS_TOUCH_CODES = Object.freeze(['ERP_NO_FRESH_TOUCH', 'TOUCH_ONLY']);

/**
 * One task's outcome from the eval judge and its run observations (eval/run.mjs RunObservation).
 * A failed task whose runs stopped at an unanswered card (`answered{by:'timeout'}`) or on a
 * touch-only code is `needsTouch`.
 * @param {{pass:boolean, failures?:string[]}} judged
 * @param {{events?:object[]}[]} observations
 * @returns {{outcome:'pass'|'fail'|'needsTouch', reason?:string}}
 */
export function classifyTask(judged, observations) {
  if (judged?.pass) return { outcome: 'pass' };
  const events = (observations ?? []).flatMap((o) => (Array.isArray(o?.events) ? o.events : []));
  const touch = events.some((e) => (e?.type === 'answered' && e.by === 'timeout')
    || ((e?.type === 'failed' || e?.type === 'blocked') && NEEDS_TOUCH_CODES.includes(e.code)));
  if (touch) return { outcome: 'needsTouch', reason: 'waited for a tap' };
  return { outcome: 'fail', reason: (judged?.failures ?? []).slice(0, 3).join('; ') || 'failed' };
}

/**
 * Token use per brain across the providers a run creates (a split run creates two).
 * `wrap(createProvider)` returns a factory that counts each provider's usage; `take(recipe)`
 * returns `usageBy` for the runs since the last take (with the recipe's freeTier marks) and resets.
 */
export function usageTally() {
  let by = new Map();
  return {
    wrap(create) {
      return (ps, d) => {
        const p = create(ps, d);
        const key = `${p.name}\u0000${p.model}`;
        return {
          ...p,
          async next(input) {
            const t = await p.next(input);
            const u = by.get(key) ?? { provider: p.name, model: p.model, usage: { inputTokens: 0, outputTokens: 0 } };
            const n = (x) => (Number.isFinite(x) && x >= 0 ? x : 0);
            u.usage.inputTokens += n(t?.usage?.inputTokens);
            u.usage.outputTokens += n(t?.usage?.outputTokens);
            by.set(key, u);
            return t;
          },
        };
      };
    },
    take(recipe) {
      const marks = [recipe?.planner, recipe?.step].filter(Boolean);
      const out = [...by.values()].map((u) => {
        const m = marks.find((b) => b.name === u.provider && b.model === u.model);
        return m?.freeTier ? { ...u, freeTier: true } : u;
      });
      by = new Map();
      return out;
    },
  };
}

/**
 * Eval settings for a recipe: the eval's own settings with the recipe's brains.
 * @param {object} recipe
 * @param {object} base  eval/run.mjs evalSettings(origin, 'provider')
 */
export function recipeSettings(recipe, base) {
  const brain = (b) => ({ name: b.name, model: b.model, dataTier: b.dataTier ?? 'unknown', ...(b.endpoint ? { endpoint: { ...b.endpoint } } : {}) });
  const s = { ...base, provider: brain(recipe.planner) };
  if (recipe.step) s.brainSplit = { enabled: true, step: brain(recipe.step) };
  return s;
}
