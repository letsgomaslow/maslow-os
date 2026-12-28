// Guards on what the realtime voice says and does (Hands Live design §7). Pure functions; live.mjs
// decides what to do when one fires.
//
//   1. claimWithoutCall   the voice said it would do something but called no tool
//   2. numbersMismatch    the voice read a number differently from the text it was given (only
//                         recorded for review: no spoken correction, re-review #5)
//   3. extractNames / uncertainNames / needsReadback / spellName
//                         file and folder names the voice may have respelled (q1-budget.ods ->
//                         Q1Budget.ods) are read back, spelled out, before a task starts
//   4. staleStatus / afterFinish
//                         the voice gets the newest run status, and cannot steer or stop a run
//                         that has already finished

import { numbersOf, numberReadings, canonical, digitsToWords } from './numwords.mjs';

// ---------------------------------------------------------------- 1. claim after handoff

/**
 * Lines that promise action: "on it", "I'll open", "opening Firefox", "let me do", "will do".
 * Questions back to the user ("should I open it?") do not count.
 */
export const CLAIM_RE = new RegExp([
  "\\b(?:i'?m |i am )?on it\\b",
  "\\bi(?:'ll| will) (?:go ahead and |just )?(?:open|start|do|get|go|take|find|check|look|set|make|create|send|pull|grab|handle|fill|write|save|put|add|change|update|type|move|search|launch|run|close)\\b",
  "\\bi(?:'m| am) (?:now |just )?(?:starting|opening|doing|setting|making|creating|sending|pulling|grabbing|handling|filling|writing|saving|looking|checking|searching|launching|running|closing)\\b",
  // "opening Firefox", "launching it", "starting the download": a present participle with an object
  "(?:^|[.!,;:]\\s*|\\b(?:sure|okay|ok|alright|right|yes|sec|second|moment|now)\\s+)(?:starting|opening|launching|running|closing|saving|sending) (?:now|that|this|it|on it|the|your|a|an|up|\\p{Lu}[\\p{L}\\p{N}.-]*)\\b",
  "\\bi(?:'ve| have) (?:just )?(?:opened|started|done|saved|sent|created|launched|closed|changed|updated)\\b",
  "\\blet me (?:go ahead and |just )?(?:do|open|start|get|check|grab|pull|find|take|handle|set|look|make|create|send|fill|write|save|launch|run|close)\\b",
  '\\b(?:getting|working) on (?:it|that|this)\\b',
  '\\bgetting (?:that|it) (?:done|started|going)\\b',
  "(?:^|[.!,;:]\\s*)will do\\b",
].join('|'), 'iu');

/** Tools that hand work to Hands. */
export const HANDOFF_TOOLS = Object.freeze(['start_task', 'steer']);

/** A refusal or apology in the same reply: the voice is not promising anything. */
const REFUSAL_RE = /\b(?:can'?t|cannot|can not|unable|not able|won'?t|will not|sorry|i don'?t have)\b/i;

/**
 * True when `text` promises action, no tool at all was called in the same response and no run is
 * active (so nothing is actually being done). Prefers staying quiet: a reply that ends in a
 * question (asking permission or reading a name back) or that refuses or apologises never fires,
 * since a wrong nudge can start a task nobody asked for.
 * @param {unknown} text the response's output transcript
 * @param {Array<string|{name:string}>} tools the tool calls of the same response (or user turn)
 * @param {boolean} runActive
 * @returns {boolean}
 */
export function claimWithoutCall(text, tools, runActive) {
  if (runActive || typeof text !== 'string' || !text) return false;
  const names = (tools ?? []).map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
  if (names.length) return false;
  const norm = text.replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u2014\u2013]/g, ' - ').trim();
  if (REFUSAL_RE.test(norm)) return false;
  const sentences = norm.split(/(?<=[.!?])\s+/).filter((s) => s.trim());
  if (!sentences.length || sentences.at(-1).trim().endsWith('?')) return false;
  // only statements: drop sentences that end in a question mark
  const statements = sentences.filter((s) => !s.trim().endsWith('?')).join(' ');
  return CLAIM_RE.test(statements);
}

/** The note sent when claimWithoutCall fires (once per user turn). */
export const CLAIM_NOTE = '[Hands update] You said you would do it but did not call start_task. Call it now, or tell the user you have not started.';

// ---------------------------------------------------------------- 2. numbers verbatim

/**
 * The numbers in `text`, in digits or in words, canonical ("$1,078.97" and "one thousand
 * seventy-eight dollars and ninety-seven cents" both give "1078.97").
 * @param {unknown} text
 * @returns {string[]}
 */
export function numbersIn(text) {
  return numbersOf(text);
}

const isSmallInt = (n) => /^-?\d+$/.test(n) && Math.abs(Number(n)) <= 10;

/** Edit distance of two short strings (digits of two numbers). */
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

/** Whether `said` is `want` rounded ("three point one four" for 3.14159, 1079 for 1078.97). */
function roundsTo(want, said) {
  const dw = (want.split('.')[1] ?? '').length;
  const dn = (said.split('.')[1] ?? '').length;
  if (dn >= dw) return false;
  return Number(Number(want).toFixed(dn)) === Number(said);
}

/**
 * Whether `said` looks like a misreading of `want`: close in size (within half), the same digits
 * with one or two slips (1078.97 -> 1087.97, 10078.97), or the sign dropped. A number far from
 * every source number ("twelve" against $1,078.97) is talk about something else.
 */
function misreadOf(want, said) {
  const w = Number(want);
  const n = Number(said);
  if (!Number.isFinite(w) || !Number.isFinite(n)) return false;
  if (w !== 0 && n === -w) return true;
  if (Math.abs(w - n) / Math.max(1, Math.abs(w)) <= 0.5) return true;
  const dw = want.replace(/[^\d]/g, '');
  const dn = said.replace(/[^\d]/g, '');
  return Math.min(dw.length, dn.length) >= 3 && editDistance(dw, dn) <= 2;
}

/**
 * Numbers the voice said that are not in the source text and look like a misreading of one that
 * is. Each comes with the source number it most likely stands for (`want`). Readings count both
 * ways ("three fifty" matches $3.50, "1.500" matches 1500). Small whole numbers (0 to 10) are
 * ignored unless the source has one too: "two things" is talk, not a misread. Nothing is reported
 * when the source has no numbers. The guard would rather miss a misread than invent one.
 * @param {unknown} src the text the voice was given (a run's answer)
 * @param {unknown} said the voice's output transcript
 * @returns {Array<{want:string, said:string}>}
 */
export function numbersMismatch(src, said) {
  const srcR = numberReadings(src);
  if (!srcR.length) return [];
  const want = srcR.map((r) => r.value);
  const have = new Set(srcR.flatMap((r) => [r.value, ...r.alts]));
  const srcSmall = want.some(isSmallInt);
  const out = [];
  for (const r of numberReadings(said)) {
    if (have.has(r.value) || r.alts.some((a) => have.has(a))) continue;
    const n = r.value;
    if (want.some((w) => roundsTo(w, n))) continue;
    if (isSmallInt(n) && !srcSmall) continue;
    let best = null;
    let bestD = Infinity;
    for (const w of want) {
      if (!misreadOf(w, n)) continue;
      const d = Math.abs(Number(w) - Number(n)) / Math.max(1, Math.abs(Number(w)));
      if (d < bestD) {
        bestD = d;
        best = w;
      }
    }
    if (best !== null) out.push({ want: best, said: n });
  }
  return out;
}

// ---------------------------------------------------------------- 3. name read-back

// a file name (word.ext), a hyphenated or underscored token, or a token mixing letters and digits
const NAME_RE = /(?<![\p{L}\p{N}_./\\-])(?:[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.[a-z0-9]{1,5}|[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)+|[\p{L}]+\p{N}[\p{L}\p{N}]*|\p{N}+\p{L}[\p{L}\p{N}]*)(?![\p{L}\p{N}_])/giu;
/** Tokens NAME_RE catches that are ordinary words, not names. */
const NOT_NAMES = new Set(['e.g', 'i.e', 'etc', 'a.m', 'p.m', 'mr.', 'mrs.', 'dr.', 'vs.', 'co-worker', 'e-mail', 'email', 'follow-up', 'set-up',
  'log-in', 'sign-in', 'to-do', 'check-in', 'up-to-date', 'well-known', 'self-service', 'wi-fi', 'usb-c', 'covid-19', 'node.js']);
/** Numbers with a unit or ordinal (3rd, 10am, 5pm, 2x, 3.5x, 30s, 1080p, 4K) are not names either. */
const NUMBER_WORD_RE = /^\d+(?:\.\d+)?(?:st|nd|rd|th|am|pm|x|s|ms|k|m|h|p|i|d|w|y|min|mins|hr|hrs|kb|mb|gb|tb|px|pt|fps|hz|khz|mhz|ghz|mp|kg|g|lb|lbs|cm|mm|km|mi|ft|%)$/i;
/** Codes and abbreviations that mix letters and digits but are not files or folders. */
const CODE_RE = /^(?:[hx]26[45]|mp[34]|m4[av]|av1|vp[89]|utf-?(?:8|16)|ipv[46]|[2-6]g|2fa|b2[bc]|p2p|v\d+(?:\.\d+)*)$/i;
/** Words between "file"/"named"/"called" and a file name that are not part of it. */
const NAME_STOP = new Set(['the', 'a', 'an', 'and', 'or', 'to', 'in', 'into', 'on', 'from', 'with', 'for', 'of', 'my', 'your', 'our', 'then', 'open',
  'send', 'save', 'saved', 'as', 'at', 'it', 'this', 'that', 'is', 'was', 'please', 'called', 'named', 'file', 'document', 'folder']);
const SPACED_NAME_RE = /\b(?:file|document|spreadsheet|named|called|titled)\s+((?:[\p{L}\p{N}_-]+\s+){1,3})([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.[a-z0-9]{1,5})(?![\p{L}\p{N}_])/giu;
/** E-mail addresses and links: never read back as names. */
const ADDRESS_RE = /[^\s@]+@[^\s@]+|\b(?:https?|ftp):\/\/\S+|\bwww\.\S+/giu;

/** Whether a token NAME_RE caught is an ordinary word, number or code rather than a name. */
function notAName(name) {
  const low = name.toLowerCase();
  if (!name || NOT_NAMES.has(low) || NUMBER_WORD_RE.test(name) || CODE_RE.test(name) || /^[\d.,:-]+$/.test(name)) return true;
  // a dotted token with only a number before the dot (1.5x, 3.mp3?) is not a name
  if (/^\d+\.[a-z0-9]+$/i.test(name) && !/^\d+\.(?:txt|pdf|ods|odt|csv|xlsx?|docx?|png|jpe?g|md|json)$/i.test(name)) return true;
  if (!name.includes('.')) {
    // short codes (B2B, A4, Q1, v2) are talk, not names
    if (name.length <= 3) return true;
    // an all-caps word with a number (COVID-19) or a one-letter part (T-shirt, x-ray)
    if (/^\p{Lu}{2,}-\d+$/u.test(name) || /(?:^|-)\p{L}-|-\p{L}$/u.test(name)) return true;
  }
  return false;
}

/**
 * Tokens in `texts` that look like file or folder names, in order, each spelling once. A file
 * name with spaces is caught after "file", "named" or "called" ("the file report final.docx").
 * E-mail addresses, links, versions, units and codes (v2, 1080p, COVID-19, B2B) are left out.
 * @param {...unknown} texts
 * @returns {string[]}
 */
export function extractNames(...texts) {
  const out = [];
  const seen = new Set();
  for (const raw of texts) {
    if (typeof raw !== 'string') continue;
    const t = raw.replace(ADDRESS_RE, (m) => ' '.repeat(m.length));
    const found = [];
    const spans = [];
    for (const m of t.matchAll(SPACED_NAME_RE)) {
      const words = m[1].trim().split(/\s+/);
      let k = words.length;
      while (k > 0 && !NAME_STOP.has(words[k - 1].toLowerCase())) k -= 1;
      const kept = words.slice(k);
      if (!kept.length) continue;
      const name = `${kept.join(' ')} ${m[2]}`;
      const end = m.index + m[0].length;
      found.push({ at: end - name.length, name });
      spans.push([end - name.length, end]);
    }
    for (const m of t.matchAll(NAME_RE)) {
      if (spans.some(([a, b]) => m.index >= a && m.index < b)) continue;
      const name = m[0].replace(/[.]+$/, '');
      if (notAName(name)) continue;
      found.push({ at: m.index, name });
    }
    found.sort((x, y) => x.at - y.at);
    for (const { name } of found) {
      if (seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/** A loose key for a name: lower case, letters and digits only ("Q1Budget.ods" ~ "q1-budget.ods"). */
export const nameKey = (n) => String(n).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Speech-to-text writes a spoken extension as words: "budget dot ods" -> "budget.ods". */
const spokenDots = (t) => t.replace(/\s+dot\s+([a-z0-9]{1,5})\b/gi, '.$1');

/**
 * The names whose spelling is in doubt, preferring the user's own words (speech-to-text) when the
 * voice's goal spells a name differently. With no speech-to-text every name in the goal is in doubt.
 * A name both spell the same way (ignoring case) is not. A speech-to-text fragment that is part of a
 * name in the goal ("q1" of "Q1Budget.ods") is not a name of its own.
 * @param {unknown} goal the voice's goal text
 * @param {unknown} stt Hands' own speech-to-text of the user's words, or null
 * @returns {string[]} the spelling to read back for each doubtful name
 */
export function uncertainNames(goal, stt) {
  const g = extractNames(goal);
  if (typeof stt !== 'string' || !stt.trim()) return g;
  const s = extractNames(spokenDots(stt));
  const sByKey = new Map(s.map((n) => [nameKey(n), n]));
  const sLow = new Set(s.map((n) => n.toLowerCase()));
  const out = [];
  for (const n of g) {
    if (sLow.has(n.toLowerCase())) continue; // both agree
    const heard = sByKey.get(nameKey(n));
    out.push(heard ?? n);
  }
  // a name only the user said (the voice dropped or reworded it) is in doubt too
  const gKeys = g.map(nameKey);
  for (const n of s) {
    const k = nameKey(n);
    if (gKeys.some((gk) => gk.includes(k)) || out.includes(n)) continue;
    out.push(n);
  }
  return out;
}

/**
 * The names not yet confirmed. A confirmed name covers a name with the same loose key
 * (nameKey: case and separators ignored), so a name confirmed as "q1-budget.ods" also covers the
 * goal's "Q1Budget.ods" on the next turn: the confirmed spelling goes to Hands with the goal.
 * @param {string[]} names
 * @param {unknown} confirmed the tool's `confirmed_names`
 * @returns {string[]}
 */
export function needsReadback(names, confirmed) {
  const ok = new Set((Array.isArray(confirmed) ? confirmed : []).filter((c) => typeof c === 'string' && c.trim()).map((c) => nameKey(c.trim())));
  return (names ?? []).filter((n) => !ok.has(nameKey(n)));
}

const SEPARATORS = Object.freeze({ '-': 'dash', '.': 'dot', _: 'underscore', '/': 'slash', '\\': 'backslash', ' ': 'space', '+': 'plus', '&': 'and', '@': 'at', '#': 'hash' });

/**
 * A name spelled out for reading back: words stay words, short letter groups and the extension
 * are spelled letter by letter, digits are read one by one, separators are named, and case is
 * said ("capital", "all caps") because file names on Linux are case sensitive. The word after a
 * leading dot (a dotfile: .bashrc) is spelled out.
 * "q1-budget.ods" -> "q one dash budget dot o d s"; "Q1Budget" -> "capital q one capital budget".
 * @param {unknown} name
 * @returns {string}
 */
export function spellName(name) {
  const s = String(name ?? '').trim();
  if (!s) return '';
  const lastDot = s.lastIndexOf('.');
  const ext = lastDot > 0 && /^[a-z0-9]{1,5}$/i.test(s.slice(lastDot + 1)) ? lastDot : -1;
  const out = [];
  // pieces: letter runs (split at lower->Upper), digit runs, single other characters
  const re = /\p{Lu}?\p{Ll}+|\p{Lu}+(?!\p{Ll})|\p{L}+|\p{N}+|./gu;
  for (const m of s.matchAll(re)) {
    const p = m[0];
    const inExt = ext >= 0 && m.index > ext;
    if (/^\p{N}+$/u.test(p)) out.push(digitsToWords(p));
    else if (/^\p{L}+$/u.test(p)) {
      const low = p.toLowerCase();
      const dotfile = m.index === 1 && s[0] === '.';
      // an extension, a dotfile, a short group (q, ab) or a group with no vowel (pdf, xls) is spelled
      const spelled = inExt || dotfile || low.length <= 2 || !/[aeiouy]/.test(low) || (p === p.toUpperCase() && p.length <= 4);
      const word = spelled ? [...low].join(' ') : low;
      const upper = p !== low && p === p.toUpperCase();
      if (upper && p.length > 1) out.push(`all caps ${word}`);
      else if (p[0] !== low[0]) out.push(`capital ${word}`);
      else out.push(word);
    } else out.push(SEPARATORS[p] ?? p);
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * The tool result that asks the voice to read names back.
 * @param {string[]} names
 * @returns {{ok:false, needs_readback:true, names:string[], say:string, note:string}}
 */
export function readbackResult(names) {
  return {
    ok: false,
    needs_readback: true,
    names,
    say: names.map(spellName).join(', and '),
    note: 'Nothing has started. Read the name back to the user as spelled in "say" and ask if it is right. '
      + 'After a yes, call start_task again with confirmed_names set to the names. If they correct it, use their spelling.',
  };
}

// ---------------------------------------------------------------- 4. fresh status

/**
 * True when the run status changed since the voice was last told (runs.ui.seq moved on).
 * @param {number|null} lastNoteSeq the ui seq of the last status the voice got, null for never
 * @param {number} seq runs.ui.seq now
 * @returns {boolean}
 */
export function staleStatus(lastNoteSeq, seq) {
  if (!Number.isFinite(seq)) return false;
  return lastNoteSeq === null || lastNoteSeq === undefined || seq !== lastNoteSeq;
}

/** Tools that act on a running task. */
export const RUN_TOOLS = Object.freeze(['steer', 'stop_task', 'pause_task', 'resume_task', 'answer']);

/**
 * The error a run tool returns when there is no run, or the run has finished; null when it may go on.
 * @param {string} tool
 * @param {{finished?:boolean}|null|undefined} run runs.run
 * @returns {string|null}
 */
export function afterFinish(tool, run) {
  if (!RUN_TOOLS.includes(tool)) return null;
  if (!run) return tool === 'steer' ? 'no task is running; use start_task' : 'nothing is running';
  if (run.finished) return tool === 'steer' ? 'the task has already finished; use start_task for something new' : 'the task has already finished';
  return null;
}

export { canonical };
