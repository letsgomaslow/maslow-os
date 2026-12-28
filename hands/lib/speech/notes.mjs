// Engine run events as notes for the realtime voice (Hands Live design §6).
//
// A note is a user-role text item that starts with "[Hands update]"; the voice's instructions say
// these come from Hands, not from the person. `noteFor` decides what an event says and whether the
// voice should answer it out loud (`respond`); steps are throttled. `statusLine` is the short
// status the `status` tool returns and the instructions carry on a reconnect.
//
// What may reach the voice: an event's own short `say`, a card's title and options, and a finished
// run's `answer` only when the event's `answerShare` is 'voice' (agent/answer.mjs: the run never
// touched the ERP). `ui.result.answer` is the orb caption's and is never used here. All of that
// can come from a web page, so it goes in as quoted data (asData) with any "[Hands update]" taken
// out: page text never gets the authority of a note (review finding 2).

import { safeText } from '../log.mjs';
import { figuresOf } from './numwords.mjs';

/** Steps are noted at most every STEP_EVERY steps or STEP_GAP_MS, whichever comes first. */
export const STEP_EVERY = 3;
export const STEP_GAP_MS = 20_000;
/** Longest answer text put in a note (characters). */
export const NOTE_ANSWER_MAX = 500;
/** The prefix every note starts with. */
export const NOTE_PREFIX = '[Hands update]';
/** Added to any note with digits in it. */
export const NUMBERS_LINE = 'Read every number exactly as written.';

const clip = (s, n) => safeText(s, n);
/**
 * "[Hands update]" and its look-alikes inside page text: any case, fullwidth (safeText's NFKC folds
 * it), dashes or underscores ("HANDS-UPDATE"), and other words a note might use ("[Hands status]",
 * "Hands note"). Matched on a skeleton of the text (re-review #6).
 */
const PREFIX_RE = /\[?\s*hands?[\s_.:\u00b7-]*(?:update|status|note|notice|message)s?\s*\]?\s*:?/gi;
/** Cyrillic, Greek and other letters that look like the Latin ones in those words, one for one. */
const CONFUSABLE = Object.freeze({
  '\u0430': 'a', '\u0410': 'A', '\u03b1': 'a', '\u0391': 'A', '\u0435': 'e', '\u0415': 'E', '\u03b5': 'e', '\u0395': 'E',
  '\u043e': 'o', '\u041e': 'O', '\u03bf': 'o', '\u039f': 'O', '\u0440': 'p', '\u0420': 'P', '\u03c1': 'p', '\u03a1': 'P',
  '\u0441': 'c', '\u0421': 'C', '\u0443': 'y', '\u0423': 'Y', '\u0445': 'x', '\u0425': 'X', '\u0456': 'i', '\u0406': 'I',
  '\u0131': 'i', '\u0455': 's', '\u0405': 'S', '\u0501': 'd', '\u0500': 'D', '\u04bb': 'h', '\u04ba': 'H', '\u041d': 'H',
  '\u0397': 'H', '\u03b7': 'n', '\u039d': 'N', '\u0578': 'n', '\u057c': 'n', '\u03c5': 'u', '\u057d': 'u', '\u0422': 'T',
  '\u03a4': 'T', '\u03c4': 't', '\u041a': 'K', '\u039a': 'K', '\u041c': 'M', '\u039c': 'M', '\u0412': 'B', '\u0392': 'B',
  '\u0261': 'g', '\u0251': 'a', '\u1d00': 'A',
});
/** Each UTF-16 unit mapped to one unit, so a match on the skeleton has the same span in the text. */
const skeleton = (t) => t.replace(/[^\x00-\x7f]/g, (c) => CONFUSABLE[c] ?? c);
/** The text with every look-alike prefix replaced by a space. */
function dropPrefixes(t) {
  const sk = skeleton(t);
  let out = '';
  let last = 0;
  for (const m of sk.matchAll(PREFIX_RE)) {
    out += `${t.slice(last, m.index)} `;
    last = m.index + m[0].length;
  }
  return out + t.slice(last);
}
/**
 * Text from a page or the screen (a step's say, a card, an option, an answer) as quoted data: it
 * can never start with or contain the note prefix the voice trusts, and its own double quotes
 * become single ones so the quote cannot be closed early. '' for nothing.
 * @param {unknown} s
 * @param {number} n the longest it may be (characters)
 */
export function asData(s, n) {
  const t = safeText(dropPrefixes(safeText(s, n * 2)).replace(/["\u201c\u201d]/g, "'"), n);
  return t ? `"${t}"` : '';
}
/** Page text with the note prefix taken out, unquoted (for a line that is already all data). */
export const stripPrefix = (s, n) => safeText(dropPrefixes(safeText(s, n * 2)), n);
const withNumbers = (t) => (/\d/.test(t) ? `${t} ${NUMBERS_LINE}` : t);

/** Whether a finished run's answer may be spoken: only an event that says answerShare 'voice'. */
export const shareOf = (msg) => msg?.answerShare === 'voice';

/**
 * The note for one engine event, or null when the event is not noted (or is throttled).
 * @param {{type:string, [k:string]:unknown}} msg a run event (runs.mjs #event)
 * @param {{stepEvery?:number, minGapMs?:number, share?:(msg:object) => boolean,
 *          last?:{step:number, at:number}|null, now?:number}} [o]
 *   `last`: the last step noted (its number and time), for the throttle; `now`: the clock
 * @returns {{text:string, respond:boolean, kind:string, answer?:string}|null}
 */
export function noteFor(msg, { stepEvery = STEP_EVERY, minGapMs = STEP_GAP_MS, share = shareOf, last = null, now = Date.now() } = {}) {
  if (!msg || typeof msg.type !== 'string') return null;
  const say = asData(msg.say, 160);
  switch (msg.type) {
    case 'accepted':
      return { kind: 'accepted', respond: false, text: `${NOTE_PREFIX} Hands has started the task.` };
    case 'step': {
      const n = Number(msg.n);
      if (last && Number.isFinite(n) && n - last.step < stepEvery && now - last.at < minGapMs) return null;
      if (!say) return null;
      return { kind: 'step', respond: false, text: withNumbers(`${NOTE_PREFIX} step ${Number.isFinite(n) ? n : '?'}: ${say}`) };
    }
    case 'confirm': {
      const title = asData(msg.title, 120);
      const detail = asData(msg.detail, 160);
      const voice = msg.confirmBy === 'touch_or_voice';
      return {
        kind: 'confirm',
        respond: true,
        text: withNumbers(`${NOTE_PREFIX} Hands needs a yes or no: ${title}${detail ? ` (${detail})` : ''}. `
          + (voice ? 'Ask the user; they may say yes or no, or tap the card.' : 'Tell the user to tap Allow or Deny on the screen; a spoken answer does not count here.')),
      };
    }
    case 'question': {
      const title = asData(msg.title ?? msg.say, 160);
      const opts = Array.isArray(msg.options) ? msg.options.map((o) => asData(o?.label ?? o?.id, 40)).filter(Boolean) : [];
      return {
        kind: 'question',
        respond: true,
        text: withNumbers(`${NOTE_PREFIX} Hands asks: ${title}${opts.length ? ` Options: ${opts.join('; ')}.` : ''} Ask the user and pass the answer with the answer tool.`),
      };
    }
    case 'answered':
      return { kind: 'answered', respond: false, text: `${NOTE_PREFIX} The ${msg.option ? 'question' : 'card'} was answered${['touch', 'voice', 'cli'].includes(msg.by) ? ` by ${msg.by}` : ''}.` };
    case 'steered':
      return { kind: 'steered', respond: false, text: `${NOTE_PREFIX} Hands got the change and is working on it.` };
    case 'blocked':
      return { kind: 'blocked', respond: true, text: withNumbers(`${NOTE_PREFIX} Hands is blocked${say ? `: ${say}` : ''}. Tell the user briefly.`) };
    case 'done':
    case 'failed':
    case 'stopped': {
      const answer = msg.type === 'done' && share(msg) && typeof msg.answer === 'string' ? stripPrefix(msg.answer, NOTE_ANSWER_MAX) : '';
      const head = { done: 'Hands finished', failed: 'Hands could not finish', stopped: 'Hands stopped' }[msg.type];
      const body = `${head}${say ? `: ${say}` : '.'}${answer ? ` The answer: ${asData(answer, NOTE_ANSWER_MAX)}` : ''}`;
      // re-review #5: the voice gets every figure ready to say, digits and words, and reads those
      // words out; nothing checks or corrects it afterwards (a wrong correction is worse)
      const figs = answer ? figuresOf(answer) : [];
      const figLine = figs.length ? ` Figures: ${figs.map((f) => `"${f.text}" is said "${f.words}"`).join('; ')}.` : '';
      const tail = !answer ? 'Tell the user briefly.'
        : figs.length ? 'Tell the user the answer. Read each figure out in exactly those words; do not round, add up, work out or change any number.'
          : 'Tell the user the answer.';
      return { kind: msg.type, respond: true, text: withNumbers(`${NOTE_PREFIX} ${body.replace(/\.?$/, '.')}${figLine} ${tail}`), ...(answer ? { answer } : {}) };
    }
    default:
      return null;
  }
}

/**
 * The run status in one line, from runs.ui (never its result answer).
 * @param {{phase?:string, step?:{n:number, say?:string}|null, card?:{kind:string, title?:string}|null,
 *          result?:{ok?:boolean, say?:string, outcome?:string}|null}|null|undefined} ui
 * @returns {string}
 */
export function statusLine(ui) {
  if (!ui || typeof ui !== 'object') return 'No task is running.';
  const step = ui.step && Number.isFinite(ui.step.n) ? `step ${ui.step.n}${ui.step.say ? `: ${asData(ui.step.say, 80)}` : ''}` : '';
  switch (ui.phase) {
    case 'working':
    case 'reaching':
      return withNumbers(`Hands is working${step ? `, ${step}` : ''}.`);
    case 'waiting':
      if (ui.card?.kind === 'question') return withNumbers(`Hands is waiting for an answer: ${asData(ui.card.title, 120)}.`);
      return withNumbers(`Hands is waiting for a yes or no on the screen${step ? ` (${step})` : ''}.`);
    case 'paused':
      return 'Hands is paused.';
    case 'done':
    case 'stopped': {
      const r = ui.result ?? {};
      const what = r.outcome === 'stopped' ? 'stopped' : r.ok ? 'finished' : 'could not finish';
      return withNumbers(`The last task ${what}${r.say ? `: ${asData(r.say, 80)}` : ''}. Nothing is running now.`);
    }
    default:
      return 'No task is running.';
  }
}

/** Notes that are never replaced by a later note: the voice still needs them (review #13). */
export const KEPT_KINDS = Object.freeze(['confirm', 'question', 'blocked', 'done', 'failed', 'stopped']);

/**
 * Note state for one live session: the step throttle, the id of the current status note (so the
 * one before it can be deleted), and the last shared answer. A note replaces the status note sent
 * last; it becomes the one a later note replaces only once `sent()` says it went out, and a kept
 * note (KEPT_KINDS: an answer, a question, a card) is never replaced.
 * @param {{stepEvery?:number, minGapMs?:number, clock?:{now:() => number}}} [o]
 */
export function createNotes({ stepEvery = STEP_EVERY, minGapMs = STEP_GAP_MS, clock = { now: Date.now } } = {}) {
  let last = null;
  let n = 0;
  let current = null;
  let answer = null;
  return {
    /**
     * The note for `msg` with a fresh item id, and the id of the note it replaces (to delete).
     * @param {object} msg
     * @returns {{id:string, text:string, respond:boolean, kind:string, keep:boolean, replaces:string|null, answer?:string}|null}
     */
    take(msg) {
      const now = clock.now();
      if (msg?.type === 'accepted') last = null;
      const note = noteFor(msg, { stepEvery, minGapMs, last, now });
      if (!note) return null;
      if (note.kind === 'step') last = { step: Number(msg.n) || 0, at: now };
      if (note.answer) answer = note.answer;
      n += 1;
      return { id: `hands_note_${n}`, replaces: current, keep: KEPT_KINDS.includes(note.kind), ...note };
    },
    /** A status note's id (not a run event), replacing the current status note. */
    nextId() {
      n += 1;
      return { id: `hands_note_${n}`, replaces: current, keep: false };
    },
    /**
     * The note went out: a status note becomes the one the next note replaces; a kept note
     * replaced the status note before it and is itself never replaced.
     * @param {{id:string, keep?:boolean}} note
     */
    sent(note) {
      current = note?.keep ? null : note?.id ?? null;
    },
    /** The last shared answer (for the status tool), or null. */
    answer: () => answer,
    /** Forget the item ids (a new socket has a new conversation). */
    reset() {
      current = null;
    },
  };
}
