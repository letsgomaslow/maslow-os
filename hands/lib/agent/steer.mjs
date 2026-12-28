// Steering a running task (WAVE3.md §1.6): the person adds an instruction
// while Hands works ("also add the email", "no, the other customer").
//
// The engine keeps one queue per run. `steer {run, text, by}` pushes; at most
// STEER_MAX_PENDING wait (else STEER_FULL). An open confirm card or question
// is answered deny (by:'steer'; a deny never needs a touch) and a paused run
// resumes (steerEffects). At the next decide the loop drains the queue and
// adds one history item per instruction (steerNote), rendered by renderSteer.
// Budgets are not reset, and a steered run is never recorded as saved steps
// (`steered()`).

import * as P from '../protocol.mjs';
import { safeText } from '../log.mjs';

// Phase 0 constants (lib/protocol.mjs, WAVE3.md §0)
export const STEER_MAX_CHARS = P.STEER_MAX_CHARS;
export const STEER_MAX_PENDING = P.STEER_MAX_PENDING;
export const STEER_BY = P.STEER_BY;
/** Characters of the instruction carried by the `steered` event and captions. */
export const STEER_EVENT_CHARS = 120;

/**
 * @param {{max?: number}} [o]
 * @returns {{push(s:{text:unknown, by:unknown}):({ok:true, n:number}|{ok:false, code:string}),
 *            drain():{text:string, by:string, n:number}[], pending():number, steered():boolean}}
 */
export function createSteerQueue({ max = STEER_MAX_PENDING } = {}) {
  const queue = [];
  let n = 0;
  return {
    push({ text, by } = {}) {
      if (!STEER_BY.includes(by)) return { ok: false, code: 'INVALID_REQUEST' };
      // Longer than STEER_MAX_CHARS is refused, never cut short without notice (R1-F8):
      // every surface (SteerBox, CLI, Voice) then hears INVALID_REQUEST and can say so.
      if (typeof text !== 'string' || [...text.trim()].length > STEER_MAX_CHARS) return { ok: false, code: 'INVALID_REQUEST' };
      const t = safeText(text, STEER_MAX_CHARS);
      if (!t) return { ok: false, code: 'INVALID_REQUEST' };
      if (queue.length >= max) return { ok: false, code: 'STEER_FULL' };
      n += 1;
      queue.push({ text: t, by, n });
      return { ok: true, n };
    },
    drain() {
      return queue.splice(0);
    },
    pending: () => queue.length,
    /** True once any instruction was accepted: the run is not recorded as saved steps. */
    steered: () => n > 0,
  };
}

/**
 * What a steer does to a run at once: an open card or question is answered
 * deny, a paused run resumes.
 * @param {{card?: boolean, question?: boolean, paused?: boolean}} state
 * @returns {{answer: {by:'steer', allow:false}|null, resume: boolean}}
 */
export function steerEffects({ card = false, question = false, paused = false } = {}) {
  return { answer: card || question ? { by: 'steer', allow: false } : null, resume: paused === true };
}

/** The run event for an accepted instruction (text capped for captions and logs-free UI). */
export function steeredEvent(run, { by, n, text }) {
  return { type: 'steered', run, by, n, text: safeText(text, STEER_EVENT_CHARS) };
}

/** History item for one instruction. */
export function steerNote(text) {
  return { role: 'user', kind: 'steer', text: safeText(text, STEER_MAX_CHARS) };
}

/**
 * The instruction as the brain reads it. Angle brackets are neutralised as in
 * prompt.mjs fence(), so it cannot open or close a data block.
 * @param {{text:string}} item
 */
export function renderSteer(item) {
  const t = safeText(item?.text, STEER_MAX_CHARS).replace(/</g, '‹').replace(/>/g, '›');
  return `The person added an instruction. It overrides the earlier request where they conflict: ${t}`;
}
