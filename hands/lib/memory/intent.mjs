// Saved steps, lane `memory` (design/WAVE2.md §2): the request as a template with slots.
//
// A request becomes a template by replacing the values in it with numbered slots:
// quoted text, URLs, emails, record references (S00042, INV/2026/0001) and numbers.
// The template is lower-cased and its whitespace collapsed; the key of a saved
// procedure is sha256(appId + "\n" + template), and matching is exact only (a loose
// match could pick the wrong procedure, OSS-OPTIONS G5).
//
// The recorder may learn one more kind, `phrase`: a value the person typed that also
// appears word for word in the request ("create a quotation for Acme Corp" + typed
// "Acme Corp" → "create a quotation for {s1}"). matchIntent matches such a slot only
// against a short span (at most PHRASE_MAX_WORDS words, no clause words or commas), so
// "… for Beta Ltd and email it" never replays a procedure recorded for "… for {s1}".
//
// Pure module: no I/O, no clock.

import { createHash } from 'node:crypto';

/** Longest template a procedure may have (a longer request is never recorded). */
export const MAX_TEMPLATE_CHARS = 400;
/** Longest slot value kept. */
export const MAX_SLOT_VALUE_CHARS = 500;
/** A learned phrase slot: at most this many words and characters. */
export const PHRASE_MAX_WORDS = 6;
export const PHRASE_MAX_CHARS = 60;
/** With a learned phrase slot, at least this many words of the template stay literal. */
export const LITERAL_MIN_WORDS = 2;
/** Slot kinds intentOf finds, and the one the recorder learns. */
export const SLOT_KINDS = Object.freeze(['text', 'url', 'email', 'ref', 'number']);
export const LEARNED_KIND = 'phrase';
/** `{s1}` (an intent slot, filled from the request) or `{ask1}` (the brain fills it at replay). */
export const PLACEHOLDER_RE = /\{(s\d{1,2}|ask\d{1,2})\}/g;
export const SLOT_NAME_RE = /^s[1-9]\d?$/;
export const ASK_NAME_RE = /^ask[1-9]\d?$/;

const QUOTE_RE = /["“”«»]([^"“”«»\n]{1,200})["“”«»]|(?<![\p{L}\p{N}])'([^'\n]{1,200})'(?![\p{L}\p{N}])|‘([^’\n]{1,200})’/gu;
const URL_RE = /\bhttps?:\/\/[^\s<>"'{}]+/giu;
const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu;
const REF_RE = /(?<![\p{L}\p{N}])[A-Z]{1,6}(?:[/-]?\d{2,})(?:[/-]\d+)*(?![\p{L}\p{N}])/gu;
const NUMBER_RE = /(?<![\p{L}\p{N}])[-+]?\d+(?:[.,]\d+)*(?![\p{L}\p{N}])/gu;
const CLAUSE_RE = /(?:^|\s)(?:and|then|also|but|or|after|before|plus)(?:\s|$)|[,;:{}\n]/iu;
const TRAILING_URL_PUNCT = /[.,;:!?)\]]+$/u;

/** Comparable form of a value: NFKC, whitespace collapsed, trimmed, lower-case. */
export function normalizeValue(v) {
  return String(v ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Literal text of a template: NFKC, braces neutralised (no placeholder can be forged). */
function literal(s) {
  return String(s).normalize('NFKC').replace(/[{]/g, '(').replace(/[}]/g, ')').replace(/[\u0000-\u001f\u007f]/g, ' ');
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Split every literal part by `re`; each match becomes a slot of `kind`. */
function splitBy(parts, re, kind, valueOf) {
  const out = [];
  for (const p of parts) {
    if (p.slot) {
      out.push(p);
      continue;
    }
    let last = 0;
    re.lastIndex = 0;
    for (const m of p.lit.matchAll(re)) {
      let whole = m[0];
      let value = valueOf ? valueOf(m) : whole;
      if (kind === 'url') {
        const trimmed = whole.replace(TRAILING_URL_PUNCT, '');
        value = trimmed;
        whole = trimmed;
      }
      if (!whole) continue;
      if (m.index > last) out.push({ lit: p.lit.slice(last, m.index) });
      out.push({ slot: { kind, value: String(value).trim().slice(0, MAX_SLOT_VALUE_CHARS) } });
      last = m.index + whole.length;
    }
    if (last < p.lit.length) out.push({ lit: p.lit.slice(last) });
  }
  return out;
}

/** The request as parts: `{lit}` text and `{slot:{kind, value}}`, in order. */
function parse(request) {
  let parts = [{ lit: literal(request ?? '') }];
  parts = splitBy(parts, QUOTE_RE, 'text', (m) => m[1] ?? m[2] ?? m[3] ?? '');
  parts = splitBy(parts, URL_RE, 'url');
  parts = splitBy(parts, EMAIL_RE, 'email');
  parts = splitBy(parts, REF_RE, 'ref');
  parts = splitBy(parts, NUMBER_RE, 'number');
  return parts;
}

/** Number the slots s1… in order and render the template (case kept in `raw`). */
function render(parts) {
  const slots = [];
  let raw = '';
  for (const p of parts) {
    if (p.slot) {
      const name = `s${slots.length + 1}`;
      slots.push({ name, value: p.slot.value, kind: p.slot.kind });
      raw += `{${name}}`;
    } else raw += p.lit;
  }
  raw = raw.replace(/\s+/g, ' ').trim().replace(/[\s.!?…]+$/u, '');
  return { raw, template: raw.toLowerCase(), slots };
}

/**
 * The request as a template with slots (WAVE2 §2.3).
 * @param {string} request
 * @returns {{template:string, slots:{name:string, value:string, kind:'text'|'number'|'ref'|'email'|'url'}[], raw:string}}
 *   `raw` is the template with its literal text in the request's case (matchIntent uses it)
 */
export function intentOf(request) {
  return render(parse(request));
}

/** Procedure key: sha256 hex of `appId + "\n" + template`. */
export function keyOf(appId, template) {
  return createHash('sha256').update(`${appId}\n${template}`).digest('hex');
}

/** May `value` be a learned phrase slot (short, one clause, has a letter)? */
export function phraseOk(value) {
  const v = String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (v.length < 2 || v.length > PHRASE_MAX_CHARS) return false;
  if (!/\p{L}/u.test(v)) return false;
  if (v.split(' ').length > PHRASE_MAX_WORDS) return false;
  return !CLAUSE_RE.test(v);
}

/** Word-bounded, case-insensitive pattern for a value (whitespace matches any run of it). */
function valuePattern(v) {
  const body = escapeRe(String(v).normalize('NFKC').trim()).replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'iu');
}

/**
 * The request's template with learned phrase slots for typed values that appear in it
 * word for word (WAVE2 §2.1: "a value that appears in the request becomes an intent slot").
 * @param {string} request
 * @param {string[]} typed  values the run typed (never stored by this function)
 * @returns {{template:string, raw:string, slots:{name:string, value:string, kind:string}[],
 *            unlearnable:string[]}}
 *   `unlearnable`: typed values found in the request's literal text that cannot be a phrase
 *   slot (too long, several clauses). The recorder refuses such a run: the template would
 *   carry typed text.
 */
export function templateWith(request, typed = []) {
  let parts = parse(request);
  const unlearnable = [];
  const known = () => parts.filter((p) => p.slot).map((p) => normalizeValue(p.slot.value));
  // Longest first, so "Acme Corp" is learned before "Acme".
  const values = [...new Set(typed.map((t) => String(t ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim()).filter((t) => t.length >= 2))]
    .sort((a, b) => b.length - a.length);
  for (const v of values) {
    if (known().includes(normalizeValue(v))) continue;
    const re = valuePattern(v);
    const at = parts.findIndex((p) => !p.slot && re.test(p.lit));
    if (at < 0) continue;
    if (!phraseOk(v)) {
      unlearnable.push(v);
      continue;
    }
    const p = parts[at];
    const m = re.exec(p.lit);
    // A phrase never opens the request: "save the quote" with "save" typed would make the
    // verb a slot, and "close the quote" would then match.
    if (parts.slice(0, at).every((q) => !q.slot && !q.lit.trim()) && !p.lit.slice(0, m.index).trim()) {
      unlearnable.push(v);
      continue;
    }
    parts = [
      ...parts.slice(0, at),
      ...(m.index > 0 ? [{ lit: p.lit.slice(0, m.index) }] : []),
      { slot: { kind: LEARNED_KIND, value: m[0].replace(/\s+/g, ' ') } },
      ...(m.index + m[0].length < p.lit.length ? [{ lit: p.lit.slice(m.index + m[0].length) }] : []),
      ...parts.slice(at + 1),
    ];
  }
  const out = render(parts);
  // With a learned phrase, at least LITERAL_MIN_WORDS words of the request stay literal.
  if (out.slots.some((x) => x.kind === LEARNED_KIND)) {
    const words = out.template.replace(PLACEHOLDER_RE, ' ').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
    if (words.length < LITERAL_MIN_WORDS) unlearnable.push(...out.slots.filter((x) => x.kind === LEARNED_KIND).map((x) => x.value));
  }
  return { ...out, unlearnable };
}

/**
 * Does `request` match a procedure's intent? Exact on the template's literal text and on
 * each slot's kind; a learned phrase slot takes a short single-clause span.
 * @param {{template:string, slots:string[], kinds?:Record<string,string>}} intent  a procedure's
 * @param {string} request
 * @returns {Record<string,string>|null} params by slot name, or null
 */
export function matchIntent(intent, request) {
  if (!intent || typeof intent.template !== 'string') return null;
  const kinds = intent.kinds ?? {};
  const r = intentOf(request);
  const reqSlots = new Map(r.slots.map((s) => [s.name, s]));
  const names = [];
  let src = '';
  let last = 0;
  PLACEHOLDER_RE.lastIndex = 0;
  for (const m of intent.template.matchAll(PLACEHOLDER_RE)) {
    const lit = intent.template.slice(last, m.index);
    src += escapeRe(lit).replace(/\s+/g, '\\s+');
    names.push(m[1]);
    src += kinds[m[1]] === LEARNED_KIND ? '(.+?)' : '\\{(s\\d{1,2})\\}';
    last = m.index + m[0].length;
  }
  src += escapeRe(intent.template.slice(last)).replace(/\s+/g, '\\s+');
  const m = new RegExp(`^${src}$`, 'iu').exec(r.raw);
  if (!m) return null;
  const params = {};
  for (let j = 0; j < names.length; j++) {
    const name = names[j];
    const got = m[j + 1];
    if (!SLOT_NAME_RE.test(name)) return null; // an ask slot never sits in a template
    if (kinds[name] === LEARNED_KIND) {
      if (!phraseOk(got) || /\{/.test(got)) return null;
      params[name] = got.replace(/\s+/g, ' ').trim();
    } else {
      const s = reqSlots.get(got);
      if (!s || (kinds[name] && kinds[name] !== s.kind)) return null;
      params[name] = s.value;
    }
  }
  return params;
}

/**
 * Fill `{sN}` placeholders from params. Null when a placeholder has no value or is an
 * `{askN}` slot (the brain fills those: the step heals).
 * @param {string} s @param {Record<string,string>} params
 * @returns {string|null}
 */
export function fill(s, params = {}) {
  let missing = false;
  const out = String(s).replace(PLACEHOLDER_RE, (_, name) => {
    if (!SLOT_NAME_RE.test(name) || typeof params[name] !== 'string') {
      missing = true;
      return '';
    }
    return params[name];
  });
  return missing ? null : out;
}

/** Does a string carry an `{askN}` slot? */
export const hasAsk = (s) => typeof s === 'string' && /\{ask\d{1,2}\}/.test(s);

/**
 * Text with the given values and anything value-like (quoted text, URLs, emails,
 * references, numbers) replaced by "…" (step intents and titles; never typed text).
 * @param {string} text @param {string[]} values
 */
export function scrub(text, values = []) {
  let t = String(text ?? '').normalize('NFKC');
  const vs = [...new Set(values.map((v) => String(v ?? '').trim()).filter((v) => v.length >= 2))].sort((a, b) => b.length - a.length);
  for (const v of vs) t = t.replace(new RegExp(valuePattern(v).source, 'giu'), '…');
  return parse(t).map((p) => (p.slot ? '…' : p.lit)).join('').replace(/\s+/g, ' ').trim();
}

/** Does `text` contain `value` as a word-bounded, case-insensitive match? */
export function containsValue(text, value) {
  const v = String(value ?? '').trim();
  return v.length > 0 && valuePattern(v).test(String(text ?? '').normalize('NFKC'));
}

/** Replace every word-bounded occurrence of `value` in `text` with `to`. */
export function replaceValue(text, value, to) {
  return String(text ?? '').normalize('NFKC').replace(new RegExp(valuePattern(value).source, 'giu'), to);
}
