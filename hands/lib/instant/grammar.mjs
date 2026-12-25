// H13 instant grammar: the few spoken commands Hands handles without a model
// (DESIGN.md §2 Lane 5). Pure text parsing; nothing here looks at the page.
//
// Deliberately absent: yes / no / allow / ok / approve / confirm. Confirm cards
// are answered only by the `answer` op on the overlay connection (§3.1, §8.3),
// so a goal of "allow" must never resolve anything here.

/** Control words. `cancel` stops the run (which also cancels any card); it never answers one. */
const CONTROLS = Object.freeze([
  ['stop', /^(?:stop|cancel|never ?mind)$/],
  ['pause', /^pause$/],
  ['resume', /^(?:keep going|resume)$/],
  ['back', /^go back$/], // match() turns this into navigate{link:'back'}
]);

const SCROLL_RE = /^scroll (up|down)$/;
const TAP_RE = /^(tap|press|open) (.+)$/i;
const TYPE_RE = /^type (.+)$/i;
// Separator between the text and the field in "type <text> in|into <label>".
// A lookahead, so overlapping separators ("check in into In") are all found.
const INTO_RE = /(?= (in|into) )/gi;

/** Trailing role words a speaker may add ("tap the Save button"). */
export const ROLE_WORDS = Object.freeze({
  button: ['button'],
  link: ['link'],
  tab: ['tab'],
  menu: ['menuitem', 'menuitemcheckbox', 'menuitemradio'],
  option: ['option'],
  checkbox: ['checkbox', 'switch'],
  field: ['textbox', 'searchbox', 'combobox', 'spinbutton'],
  box: ['textbox', 'searchbox', 'combobox', 'checkbox'],
});

// Controls, bidi marks/overrides/isolates, zero-width and line/paragraph separators, BOM.
// Built from escapes so no invisible character sits in the source.
const INVISIBLE_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

const POLITE_HEAD = /^(?:please|ok(?:ay)?|now|and|then|hey maslow|maslow)[,\s]+/i;
const POLITE_TAIL = /[,\s]+(?:please|now|for me|thanks|thank you)$/i;

/**
 * Speech-transcript clean-up: NFKC, whitespace collapsed, trailing sentence
 * punctuation and polite fillers removed. Case is kept (typed text needs it).
 * @param {unknown} text
 * @returns {string}
 */
export function clean(text) {
  let t = String(text ?? '').normalize('NFKC').replace(INVISIBLE_RE, ' ');
  t = t.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').trim();
  for (let prev = ''; prev !== t;) {
    prev = t;
    t = t.replace(POLITE_HEAD, '').replace(POLITE_TAIL, '').replace(/[.!?,]+$/, '').trim();
  }
  return t;
}

/**
 * A label phrase as spoken: leading "the"/"on" dropped, quotes stripped and a
 * trailing role word split off as a role filter.
 * @param {string} phrase
 * @returns {{label:string, roles:string[]|null}}
 */
export function labelPhrase(phrase) {
  let t = String(phrase).trim().replace(/^(?:on|in|into)\s+/i, '').replace(/^the\s+/i, '');
  t = t.replace(/^["'“‘](.*)["'”’]$/u, '$1').trim();
  const words = t.split(' ');
  const last = words.at(-1)?.toLowerCase();
  if (words.length > 1 && Object.hasOwn(ROLE_WORDS, last)) {
    return { label: words.slice(0, -1).join(' ').replace(/^["'“‘](.*)["'”’]$/u, '$1').trim(), roles: ROLE_WORDS[last] };
  }
  return { label: t, roles: null };
}

/**
 * Parse an utterance into one instant command, or null when it is not one
 * (the model handles it then).
 * @param {unknown} text
 * @returns {null
 *   | {type:'control', control:'stop'|'pause'|'resume'|'back'}
 *   | {type:'scroll', dir:'up'|'down'}
 *   | {type:'tap', verb:string, label:string, roles:string[]|null}
 *   | {type:'type', candidates:{text:string, label:string, roles:string[]|null}[]}}
 */
export function parse(text) {
  const t = clean(text);
  if (!t || t.length > 300) return null;
  const lower = t.toLowerCase();

  for (const [control, re] of CONTROLS) if (re.test(lower)) return { type: 'control', control };

  const sc = SCROLL_RE.exec(lower);
  if (sc) return { type: 'scroll', dir: /** @type {'up'|'down'} */ (sc[1]) };

  const tap = TAP_RE.exec(t);
  if (tap) {
    const { label, roles } = labelPhrase(tap[2]);
    return label ? { type: 'tap', verb: tap[1].toLowerCase(), label, roles } : null;
  }

  const ty = TYPE_RE.exec(t);
  if (ty) {
    // "type in into in" style ambiguity: offer every split, rightmost first; the
    // matcher takes the first one whose field resolves to exactly one element.
    const body = ty[1];
    const candidates = [];
    const cuts = [...body.matchAll(INTO_RE)].map((m) => [m.index, m.index + m[1].length + 2]).reverse();
    for (const [a, b] of cuts) {
      const txt = body.slice(0, a).trim().replace(/^["'“‘](.*)["'”’]$/u, '$1');
      const { label, roles } = labelPhrase(body.slice(b));
      if (txt && label) candidates.push({ text: txt, label, roles });
    }
    return candidates.length ? { type: 'type', candidates } : null;
  }
  return null;
}
