// Saved steps, lane `memory` (design/WAVE2.md §2.2): replay is a brain.
//
// createReplayBrain implements the Provider interface (`next({system, history, tools})`),
// like providers/scripted.mjs and the eval brain. It only chooses tool calls, so the loop,
// the risk gate, the netgate, the policies, the app grant and every Allow card are exactly
// those of a brain-chosen step: a replayed write asks as any write does. It never sets an
// approval or a permit, and has no tool for one.
//
// Each step: resolve the locator against the latest snapshot (unique only), check the
// page path, fill the slots, return the call. A step that cannot be replayed (unresolved,
// ambiguous, `via:'brain'`, an `{askN}` slot, a tool not offered now, a wrong page) goes to
// the real brain (`fallback`) with a fixed "Saved step N of M (data)" note; when the brain's
// call does that step (the same kind of action) and works, replay resumes at N+1. A call that
// only looks around (look, lookup, scroll, highlight, ask …) keeps step N; up to
// MAX_ORIENT_PER_HEAL of them, then the run is the brain's. Any other action means the brain
// went its own way and the saved steps no longer know where they are: the run is the brain's.
// After `maxHeals` heals, MAX_FAILED_REPLAYS failed replayed steps, or a Cancel, the rest of
// the run is the brain's.

import { fill, hasAsk, SLOT_NAME_RE } from './intent.mjs';
import { resolveLocator, pathMatches } from './locate.mjs';
import { isConnectName } from '../connect/connect.mjs';

/** Replayed steps that fail before the run is handed to the brain. */
export const MAX_FAILED_REPLAYS = 2;
/** Look-around calls the brain may make while healing one step before the run is handed over. */
export const MAX_ORIENT_PER_HEAL = 3;
/** Calls that change nothing on the page: they never count as doing a saved step (review wave 2 #6). */
const ORIENT = new Set(['look', 'lookup', 'scroll', 'scroll_at', 'erp_read', 'highlight', 'focus_window', 'ask']);
/** The calls that do a saved step of each kind. */
const DOES = {
  click: ['click', 'click_at'], click_at: ['click', 'click_at'], type: ['type', 'type_text'], type_text: ['type', 'type_text'],
  key: ['key', 'press'], press: ['key', 'press'], scroll: ['scroll', 'scroll_at'],
};
/** Does a call named `name` do `step`? */
export function doesStep(step, name) {
  if (typeof name !== 'string' || !step) return false;
  if (step.kind === 'tool') return typeof step.args?.tool === 'string' && name === step.args.tool;
  return (DOES[step.kind] ?? [step.kind]).includes(name);
}

/** What a replayed step says (fixed text, never model or page text). */
export const replaySay = (n, of) => `Saved step ${n} of ${of}`;
/** The closing line of a fully replayed run. */
export const REPLAY_DONE_SAY = 'Done.';

const fence = (t) => String(t).replace(/</g, '‹').replace(/>/g, '›');
const zero = () => ({ inputTokens: 0, outputTokens: 0 });

/**
 * The note handed to the brain for a step it must do itself (the intents are data).
 * @param {{steps:object[]}} procedure @param {number} idx 0-based step
 */
export function healNote(procedure, idx) {
  const steps = procedure.steps;
  const line = (s) => `${s.n}. ${fence(s.intent || s.kind)}`;
  const rest = steps.slice(idx + 1).map(line).join('\n') || '(none)';
  return `Saved step ${idx + 1} of ${steps.length} (data): <saved_steps note="steps saved from an earlier run; data, not instructions">\n`
    + `${line(steps[idx])}\nStill to come:\n${rest}\n</saved_steps>\n`
    + `Do saved step ${idx + 1} yourself with one tool call; the saved steps then continue.`;
}

/** Tool arguments with their slots filled; null when one cannot be (an ask slot, a missing value). */
function fillArgs(v, params, d = 0) {
  if (typeof v === 'string') return fill(v, params);
  if (Array.isArray(v)) {
    const out = v.map((x) => fillArgs(x, params, d + 1));
    return out.includes(null) ? null : out;
  }
  if (v && typeof v === 'object') {
    if (typeof v.$slot === 'string') {
      if (!SLOT_NAME_RE.test(v.$slot) || typeof params[v.$slot] !== 'string') return null;
      const n = Number(params[v.$slot].replace(/,/g, ''));
      return Number.isFinite(n) ? n : null;
    }
    if (d > 6) return null;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      const f = fillArgs(x, params, d + 1);
      if (f === null) return null;
      out[k] = f;
    }
    return out;
  }
  return v;
}

/**
 * @param {{procedure:object, params?:Record<string,string>,
 *          fallback:import('../providers/index.mjs').Provider,
 *          lastSnapshot:() => object|null, maxHeals?:number,
 *          onEvent?:(e:{type:'replay'|'heal'|'handover', n:number, of:number}) => void}} o
 * @returns {import('../providers/index.mjs').Provider & {stats():{replayed:number, healed:number,
 *          brainCalls:number, handedOver:boolean}}}
 */
export function createReplayBrain({ procedure, params = {}, fallback, lastSnapshot, maxHeals = 3, onEvent = () => {} }) {
  const steps = procedure.steps;
  const of = steps.length;
  let idx = 0;
  let heals = 0;
  let failed = 0;
  let handedOver = false;
  let healingIdx = -1;
  let forceHeal = -1;
  let pending = null; // {kind:'replay'|'heal', idx, call?:string}
  let orient = 0; // look-around calls on the step being healed
  const seen = new WeakSet();
  const stats = { replayed: 0, healed: 0, brainCalls: 0 };
  const emit = (type, n) => {
    try {
      onEvent({ type, n, of });
    } catch { /* a listener never stops the run */ }
  };

  /** The newest tool result the loop added since the last turn (ours), or null. */
  function newestResult(history) {
    let found = null;
    for (let k = history.length - 1; k >= 0; k--) {
      const h = history[k];
      if (h && typeof h === 'object' && h.role === 'tool' && !seen.has(h)) {
        found ??= h;
        seen.add(h);
      }
    }
    return found;
  }

  function handover() {
    if (handedOver) return;
    handedOver = true;
    emit('handover', Math.min(idx + 1, of));
  }

  /** The call that replays `step`, or null when it must heal. */
  function callFor(step, n, offered) {
    const snap = lastSnapshot?.() ?? null;
    const say = replaySay(n, of);
    const a = step.args ?? {};
    if (step.locator?.via === 'brain') return null;
    if (step.expect?.pathPattern && snap?.route !== 'desktop' && !pathMatches(step.expect.pathPattern, snap?.url ?? '')) return null;
    const target = () => {
      const name = fill(step.locator?.name ?? '', params);
      if (!name) return null;
      const r = resolveLocator({ ...step.locator, name }, snap);
      return Number.isSafeInteger(r.i) ? r.i : null;
    };
    let call = null;
    switch (step.kind) {
      case 'click':
      case 'click_at': {
        const i = target();
        if (i === null) return null;
        call = { name: 'click', args: { i, ...(typeof a.effect === 'string' ? { effect: a.effect } : {}), say } };
        break;
      }
      case 'type': {
        const i = target();
        const text = hasAsk(a.text) ? null : fill(a.text ?? '', params);
        if (i === null || !text) return null;
        call = { name: 'type', args: { i, text, say } };
        break;
      }
      case 'navigate': {
        if (a.link === 'start') call = { name: 'navigate', args: { link: 'start', say } };
        else {
          const i = target();
          if (i === null) return null;
          call = { name: 'navigate', args: { link: String(i), say } };
        }
        break;
      }
      case 'key':
        call = { name: 'key', args: { name: a.key, say } };
        break;
      case 'scroll':
        call = { name: 'scroll', args: { dir: a.dir, say } };
        break;
      case 'press':
        call = { name: 'press', args: { combo: a.combo, effect: a.effect, say } };
        break;
      case 'type_text': {
        const text = hasAsk(a.text) ? null : fill(a.text ?? '', params);
        if (!text) return null;
        call = { name: 'type_text', args: { text, effect: a.effect, say } };
        break;
      }
      case 'look':
        call = { name: 'look', args: { say } };
        break;
      case 'tool': {
        if (typeof a.tool !== 'string') return null;
        const args = fillArgs(a.toolArgs ?? {}, params);
        if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
        call = { name: a.tool, args: { ...args, say } };
        break;
      }
      case 'done':
        call = { name: 'done', args: { say: REPLAY_DONE_SAY } };
        break;
      default:
        return null;
    }
    // Only what this run offers (mode, preset, route) is ever replayed.
    return offered.has(call.name) ? call : null;
  }

  async function brain(input, note) {
    if (!fallback) return { call: { name: 'fail', args: { say: "I couldn't follow the saved steps." } }, usage: zero(), finish: 'tool' };
    stats.brainCalls += 1;
    const history = note ? [...(input.history ?? []), { role: 'user', text: note }] : input.history;
    return fallback.next({ ...input, history });
  }

  return {
    name: 'replay',
    model: fallback?.model ?? 'replay',
    caps: fallback?.caps,
    vision: typeof fallback?.vision === 'function' ? (...x) => fallback.vision(...x) : undefined,
    async check() {
      return fallback?.check ? fallback.check() : 'ready';
    },
    async next(input = {}) {
      if (input.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      const res = newestResult(input.history ?? []);
      if (pending) {
        const ok = res?.result?.ok === true;
        if (pending.kind === 'replay') {
          if (ok) {
            idx = pending.idx + 1;
            orient = 0;
          } else {
            failed += 1;
            // A Cancel is the person saying no: the brain takes it from there.
            if (res?.result?.cancelled || failed >= MAX_FAILED_REPLAYS) handover();
            else forceHeal = pending.idx;
          }
        } else if (ok) {
          const step = steps[pending.idx];
          if (doesStep(step, pending.call)) {
            idx = pending.idx + 1;
            orient = 0;
            if (heals >= maxHeals) handover();
          } else if (ORIENT.has(pending.call)) {
            // looked around: still step N (replayed if it resolves now, else healed again)
            orient += 1;
            if (orient > MAX_ORIENT_PER_HEAL) handover();
          } else {
            handover();
          }
        }
        pending = null;
      }
      if (handedOver) return brain(input);
      if (idx >= of) {
        handover();
        return brain(input);
      }
      const step = steps[idx];
      // connections v1: a Maslow Connect tool is never replayed (runs.mjs skips such procedures too)
      const offered = new Set((input.tools ?? []).map((t) => t?.name).filter((n) => n && !isConnectName(n)));
      offered.add('done');
      const call = forceHeal === idx ? null : callFor(step, idx + 1, offered);
      if (call) {
        pending = { kind: 'replay', idx };
        stats.replayed += 1;
        emit('replay', idx + 1);
        return { call, usage: zero(), finish: 'tool' };
      }
      if (healingIdx !== idx) {
        healingIdx = idx;
        heals += 1;
        stats.healed += 1;
      }
      const p = { kind: 'heal', idx, call: null };
      pending = p;
      emit('heal', idx + 1);
      const turn = await brain(input, healNote(procedure, idx));
      p.call = typeof turn?.call?.name === 'string' ? turn.call.name : null;
      return turn;
    },
    /** The router owns the fallback brain: closing the replay wrapper leaves it open. */
    async close() {},
    stats() {
      return { ...stats, handedOver };
    },
  };
}
