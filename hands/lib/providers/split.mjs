// Optional split per run (design/WAVE3.md §3.5): a careful planner brain and a
// fast, cheap step brain behind the one Provider interface.
//
// The planner is the run's normal brain. It takes the turn when (plannerTurn):
//   - it is the first turn of the run, or every `every`th turn after it;
//   - the person steered, or answered a question, since the last turn;
//   - the last act failed or was refused;
//   - the page origin changed;
//   - the step brain's data tier is not `paid`/`local`, unless the loop says the
//     page is not the ERP (`turnInfo.erp === false`). Unknown counts as the ERP:
//     fail closed (judge P1-J3).
// Otherwise the step brain takes it. When the step brain returns `fail`, an
// invalid call, or the same call as the turn before, the planner re-takes that
// same turn once (both turns' usage is counted).
//
// `turnInfo` arrives in next()'s input from the loop (the integrator adds it,
// WAVE3.md §7, in the same change that makes settings.brainSplit valid). Without
// it, a free step brain never takes a turn; a paid or local one follows the turn
// count and the step checks. Whether a split may run at all for an audience and an
// ERP target is the router's decision (splitAllowed below, used by router.mjs); a
// missing `erpTarget` counts as the ERP there too.

import { ERP_DATA_TIERS } from '../protocol.mjs';

/** Data tiers allowed to see ERP pages (WAVE3.md §0: the floor accepts `paid` or `local`). */
export const ERP_TIERS = ERP_DATA_TIERS;
export const DEFAULT_EVERY = 6;

/**
 * Whether the planner takes this turn.
 * @param {{turn:number, steered?:boolean, lastActFailed?:boolean, answered?:boolean,
 *          originChanged?:boolean, stepFailed?:boolean, erp?:boolean, stepErpOk?:boolean}} info
 *   `turn` counts from 0. `erp`: the page is the ERP (only an explicit `false` counts as not the
 *   ERP); `stepErpOk`: the step brain may see it.
 * @param {number} [every]
 * @returns {boolean}
 */
export function plannerTurn(info, every = DEFAULT_EVERY) {
  const n = Number.isInteger(info?.turn) && info.turn >= 0 ? info.turn : 0;
  if (n === 0 || n % Math.max(1, every) === 0) return true;
  if (info.steered || info.lastActFailed || info.answered || info.originChanged || info.stepFailed) return true;
  if (info.stepErpOk !== true && info.erp !== false) return true;
  return false;
}

/**
 * Whether a split may run: both brains allowed for the audience, and on the ERP both
 * `paid` or `local`. Returns the reason when not (one log line; the run uses the planner alone).
 * @param {{planner:{name:string, dataTier?:string}, step:{name:string, dataTier?:string}|null|undefined,
 *          audience:'public'|'staff', erpTarget?:boolean,
 *          providerAllowed:(name:string, audience:string) => boolean}} o
 *   `erpTarget`: only an explicit `false` means the run does not start on the ERP.
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
export function splitAllowed({ planner, step, audience, erpTarget = true, providerAllowed }) {
  if (!step?.name || !step.model) return { ok: false, reason: 'no_step_brain' };
  if (!providerAllowed(planner?.name, audience)) return { ok: false, reason: 'planner_not_allowed' };
  if (!providerAllowed(step.name, audience)) return { ok: false, reason: 'step_not_allowed' };
  if (erpTarget !== false && !(ERP_TIERS.includes(planner?.dataTier) && ERP_TIERS.includes(step.dataTier))) {
    return { ok: false, reason: 'erp_tier' };
  }
  return { ok: true };
}

const sameCall = (a, b) => Boolean(a && b) && a.name === b.name && JSON.stringify(a.args ?? {}) === JSON.stringify(b.args ?? {});
const stepBad = (turn, prev) => !turn?.call || turn.finish === 'error' || turn.call.name === 'fail' || sameCall(turn.call, prev);
const addUsage = (a, b) => ({
  inputTokens: (a?.inputTokens ?? 0) + (b?.inputTokens ?? 0),
  outputTokens: (a?.outputTokens ?? 0) + (b?.outputTokens ?? 0),
});

/**
 * @param {{planner:import('./index.mjs').Provider, step:import('./index.mjs').Provider,
 *          every?:number, stepErpOk?:boolean}} o
 *   `stepErpOk`: the step brain's data tier is `paid` or `local`.
 * @returns {import('./index.mjs').Provider & {turnOf():'planner'|'step'|null, split:object, usageBy():object}}
 */
export function createSplitProvider({ planner, step, every = DEFAULT_EVERY, stepErpOk = false }) {
  let turn = 0;
  let lastCall = null;
  let last = null;
  const usage = { planner: { inputTokens: 0, outputTokens: 0 }, step: { inputTokens: 0, outputTokens: 0 } };
  const count = (who, u) => {
    usage[who] = addUsage(usage[who], u);
  };
  // Images reach whichever brain takes the turn, so both must take them.
  const caps = {
    get images() {
      const a = planner.caps?.images;
      const b = step.caps?.images;
      return a === undefined || b === undefined ? undefined : a === true && b === true;
    },
  };

  return {
    name: planner.name,
    model: planner.model,
    caps,
    split: Object.freeze({
      planner: Object.freeze({ name: planner.name, model: planner.model }),
      step: Object.freeze({ name: step.name, model: step.model }),
    }),
    check: () => planner.check(),
    async visionCaps() {
      const [a, b] = await Promise.all([
        typeof planner.visionCaps === 'function' ? planner.visionCaps() : planner.caps ?? { images: false },
        typeof step.visionCaps === 'function' ? step.visionCaps() : step.caps ?? { images: false },
      ]);
      return { images: a?.images === true && b?.images === true };
    },
    // The crop check is a careful look: always the planner.
    ...(typeof planner.vision === 'function' ? { vision: (...a) => planner.vision(...a) } : {}),

    /** Which brain took the last turn (null before the first). */
    turnOf: () => last,
    /** Tokens per brain so far (pricing needs them apart). */
    usageBy: () => ({ planner: { ...usage.planner }, step: { ...usage.step } }),

    async next(input = {}) {
      const info = { ...(input.turnInfo ?? {}), turn, stepErpOk };
      turn += 1;
      if (plannerTurn(info, every)) {
        const t = await planner.next(input);
        count('planner', t?.usage);
        last = 'planner';
        lastCall = t?.call ?? null;
        return t;
      }
      const s = await step.next(input);
      count('step', s?.usage);
      if (!stepBad(s, lastCall)) {
        last = 'step';
        lastCall = s.call;
        return s;
      }
      // The step brain gave up, misfired or repeated itself: the planner takes this turn once.
      const p = await planner.next(input);
      count('planner', p?.usage);
      last = 'planner';
      lastCall = p?.call ?? null;
      return { ...p, usage: addUsage(s?.usage, p?.usage) };
    },

    async close() {
      await Promise.allSettled([planner.close(), step.close()]);
    },
  };
}
