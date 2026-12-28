// Real answers for the caption and Voice (WAVE3.md §2.2, lane R2).
//
// `done` and `fail` gain an optional `answer`: the full reply to a question,
// at most ANSWER_MAX_WORDS words and ANSWER_MAX_CHARS characters, made safe by
// log.safeText (control characters out, web addresses cut to their host; this
// module also cuts addresses written without https://, R2-3). `say`
// stays short for the bar. `answerShare` says whether Voice may hear it:
// 'voice' only when the run never touched the ERP, otherwise 'local' (the
// orb caption only). Activity and audit logs never store the answer.

import * as P from '../protocol.mjs';
import { safeText } from '../log.mjs';

// Phase 0 constants (lib/protocol.mjs, WAVE3.md §0)
export const ANSWER_MAX_WORDS = P.ANSWER_MAX_WORDS;
export const ANSWER_MAX_CHARS = P.ANSWER_MAX_CHARS;

/** JSON-schema property for the `answer` parameter of done and fail. Optional there. */
export const ANSWER_PARAM = Object.freeze({
  type: 'string',
  description: `Only when the person asked a question: the full answer, at most ${ANSWER_MAX_WORDS} words, plain words, `
    + 'no web addresses. Leave it out otherwise.',
});

/** The system-prompt line that goes with ANSWER_PARAM. */
export const ANSWER_PROMPT_LINE = `- When the person asked a question, put the full answer, at most ${ANSWER_MAX_WORDS} words, `
  + 'in answer; keep say short.';

// safeText cuts only addresses with a scheme (https://...). An address written
// without one keeps its path and query, so it is cut here too (review R2-3):
// [user[:pw]@]host[:port] followed by / ? or #, where host is a dotted name
// ending in letters, an IPv4 address or localhost. Only the host and port stay;
// sentence punctuation at the end of the match is kept.
const BARE_ADDRESS = /(?<![\w@.:/-])(?:[^\s/@"'<>]+@)?((?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|(?:\d{1,3}\.){3}\d{1,3}|localhost)(?::\d{1,5})?)[/?#][^\s"'<>]*/giu;

/** `www.foo.com/x?y` -> `www.foo.com`; text without such an address is unchanged. */
function bareAddressesToHosts(t) {
  return t.replace(BARE_ADDRESS, (m, host) => {
    const tail = /[.,;:!?)\]]+$/u.exec(m);
    const end = tail && m.length - tail[0].length > m.indexOf(host) + host.length ? tail[0] : '';
    return host.toLowerCase() + end;
  });
}

/**
 * The answer as it may be shown or spoken: safeText'd (addresses become hosts),
 * at most ANSWER_MAX_WORDS words and ANSWER_MAX_CHARS characters, ending in an
 * ellipsis when cut. '' for anything empty or not a string.
 * @param {unknown} text
 * @returns {string}
 */
export function capAnswer(text) {
  if (typeof text !== 'string') return '';
  // A generous first cut keeps safeText's work bounded on a huge input.
  let t = safeText(text.slice(0, ANSWER_MAX_CHARS * 8), ANSWER_MAX_CHARS * 4);
  if (!t) return '';
  t = bareAddressesToHosts(t);
  const words = t.split(' ');
  let cut = false;
  if (words.length > ANSWER_MAX_WORDS) {
    t = words.slice(0, ANSWER_MAX_WORDS).join(' ');
    cut = true;
  }
  const chars = Array.from(t);
  if (chars.length > ANSWER_MAX_CHARS || (cut && chars.length >= ANSWER_MAX_CHARS)) {
    let s = chars.slice(0, ANSWER_MAX_CHARS - 1).join('');
    const sp = s.lastIndexOf(' ');
    if (sp > ANSWER_MAX_CHARS / 2) s = s.slice(0, sp);
    return `${s.trimEnd().replace(/[\s.,;:…]+$/u, '')}…`;
  }
  return cut ? `${t.replace(/[\s.,;:…]+$/u, '')}…` : t;
}

/**
 * Who may hear the answer. 'voice' only when the run is known never to have
 * touched an ERP origin; anything unknown is 'local'.
 * @param {{erpTouched?:boolean, erpSeen?:boolean|string[]|Set<string>|null}} run
 *   `erpTouched`: the run's flag; `erpSeen`: true, or the ERP origins in the run's history.
 * @returns {'voice'|'local'}
 */
export function answerShare({ erpTouched, erpSeen } = {}) {
  if (erpTouched !== false) return 'local';
  if (erpSeen === true) return 'local';
  if (erpSeen !== undefined && erpSeen !== null && erpSeen !== false) {
    const n = Array.isArray(erpSeen) ? erpSeen.length : erpSeen instanceof Set ? erpSeen.size : NaN;
    if (n !== 0) return 'local';
  }
  return 'voice';
}
