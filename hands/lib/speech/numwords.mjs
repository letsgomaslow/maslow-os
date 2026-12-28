// Numbers as words, and words back to numbers (Hands Live design §7.2 "Numbers verbatim").
//
// `toWords` writes the numbers in a line out as words before it is spoken, so a TTS voice never
// guesses ("$1,078.97" -> "one thousand seventy-eight dollars and ninety-seven cents"). The
// push-to-talk TTS path (tts.mjs synthesize) uses it, and guards.mjs uses `numbersOf` to compare
// what a realtime voice said (often in words) with the digits it was given.
//
// American style: no "and" inside a number ("one hundred five"), "and" only between dollars and
// cents. Numbers inside words (Q1, v2, mp3) are left alone. Pure functions, no I/O.

const ONES = Object.freeze(['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']);
const TENS = Object.freeze(['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']);
const SCALES = Object.freeze([[1e12, 'trillion'], [1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']]);
/** Largest whole number written as words; longer digit strings are read digit by digit. */
export const MAX_WORDS_INT = 999_999_999_999_999;

/** 0..999 as words. */
function under1000(n) {
  const out = [];
  const h = Math.floor(n / 100);
  const r = n % 100;
  if (h) out.push(ONES[h], 'hundred');
  if (r || !h) {
    if (r < 20) out.push(ONES[r]);
    else out.push(TENS[Math.floor(r / 10)] + (r % 10 ? `-${ONES[r % 10]}` : ''));
  }
  return out.join(' ');
}

/**
 * A whole number as words: 1078 -> "one thousand seventy-eight".
 * @param {number} n a safe integer, at most MAX_WORDS_INT in size
 * @returns {string}
 */
export function intToWords(n) {
  if (!Number.isSafeInteger(n) || Math.abs(n) > MAX_WORDS_INT) throw new RangeError('not a whole number in range');
  if (n < 0) return `minus ${intToWords(-n)}`;
  if (n < 1000) return under1000(n);
  const out = [];
  let rest = n;
  for (const [v, name] of SCALES) {
    if (rest >= v) {
      out.push(`${under1000(Math.floor(rest / v))} ${name}`);
      rest %= v;
    }
  }
  if (rest) out.push(under1000(rest));
  return out.join(' ');
}

/** "0451" -> "zero four five one". */
export const digitsToWords = (s) => [...String(s)].filter((c) => c >= '0' && c <= '9').map((c) => ONES[Number(c)]).join(' ');

/** Whole digits (commas allowed) as words, or digit by digit when too long. */
function wholeToWords(digits) {
  const d = digits.replace(/,/g, '');
  if (d.length > 15) return digitsToWords(d);
  return intToWords(Number(d));
}

// [-][$]digits[,ddd...][.frac][%]  not inside a word, not part of a dotted or dashed token (1.2.3, 2026-12-26)
const NUMBER_RE = /(?<![\p{L}\p{N}_.,$-])(-)?(\$)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(%)?(?![\p{L}\p{N}_]|[.-]\d)/gu;

/**
 * One matched number as words.
 * @param {{neg:boolean, dollar:boolean, whole:string, frac?:string, pct:boolean}} m
 */
function numberToWords({ neg, dollar, whole, frac, pct }) {
  const sign = neg ? 'minus ' : '';
  if (dollar) {
    const w = whole.replace(/,/g, '');
    const cents = frac === undefined ? 0 : Math.round(Number(`0.${frac}`) * 100);
    const dollars = Number(w) + (cents === 100 ? 1 : 0);
    const c = cents % 100;
    const dWords = w.length > 15 ? `${digitsToWords(w)} dollars` : `${intToWords(dollars)} ${dollars === 1 ? 'dollar' : 'dollars'}`;
    if (!c) return sign + dWords;
    const cWords = `${intToWords(c)} ${c === 1 ? 'cent' : 'cents'}`;
    return sign + (dollars === 0 ? cWords : `${dWords} and ${cWords}`);
  }
  let out = wholeToWords(whole);
  if (frac !== undefined) out += ` point ${digitsToWords(frac)}`;
  if (pct) out += ' percent';
  return sign + out;
}

/**
 * The numbers in `text` written out as words; everything else unchanged.
 * "$1,078.97" -> "one thousand seventy-eight dollars and ninety-seven cents",
 * "12.5%" -> "twelve point five percent", "Q1" stays "Q1".
 * @param {unknown} text
 * @returns {string}
 */
export function toWords(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(NUMBER_RE, (_m, neg, dollar, whole, frac, pct) => numberToWords({ neg: !!neg, dollar: !!dollar, whole, frac, pct: !!pct }));
}

/** Most figures a note lists (figuresOf). */
export const MAX_FIGURES = 8;

/**
 * Each number in `text` as written and as words, in order, each spelling once (re-review #5): the
 * done note gives the voice these to read out verbatim, so it never has to say a number its own way.
 * "$1,078.97 for 14" -> [{text:'$1,078.97', words:'one thousand seventy-eight dollars and ninety-seven cents'},
 * {text:'14', words:'fourteen'}]. Numbers inside words (Q1, v2) are not figures.
 * @param {unknown} text
 * @returns {Array<{text:string, words:string}>}
 */
export function figuresOf(text) {
  if (typeof text !== 'string' || !text) return [];
  const out = [];
  const seen = new Set();
  for (const m of text.matchAll(NUMBER_RE)) {
    if (seen.has(m[0])) continue;
    seen.add(m[0]);
    const [, neg, dollar, whole, frac, pct] = m;
    out.push({ text: m[0], words: numberToWords({ neg: !!neg, dollar: !!dollar, whole, frac, pct: !!pct }) });
    if (out.length >= MAX_FIGURES) break;
  }
  return out;
}

// ---------------------------------------------------------------- words back to numbers
//
// Reading numbers back out of speech is ambiguous ("three fifty" is 350 or $3.50, "twenty
// twenty-six" a year, "one" often a pronoun). Each number found carries its other readings
// (`alts`), and guards.mjs counts a spoken number as right when any reading matches: the numbers
// guard would rather miss a misread than tell the voice to say a wrong number.

const WORD_VALUE = new Map([...ONES.map((w, i) => [w, i]), ...TENS.slice(2).map((w, i) => [w, (i + 2) * 10]), ['a', 1]]);
const SCALE_VALUE = new Map([['hundred', 100], ['thousand', 1e3], ['million', 1e6], ['billion', 1e9], ['trillion', 1e12]]);
/** Ordinals that end a spoken number ("twenty first", "twenty-sixth"); "second" is left out (a unit of time). */
const ORDINAL_VALUE = new Map([['first', 1], ['third', 3], ['fourth', 4], ['fifth', 5], ['sixth', 6], ['seventh', 7], ['eighth', 8], ['ninth', 9],
  ['tenth', 10], ['eleventh', 11], ['twelfth', 12], ['thirteenth', 13], ['fourteenth', 14], ['fifteenth', 15], ['sixteenth', 16],
  ['seventeenth', 17], ['eighteenth', 18], ['nineteenth', 19], ['twentieth', 20], ['thirtieth', 30], ['fortieth', 40], ['fiftieth', 50],
  ['sixtieth', 60], ['seventieth', 70], ['eightieth', 80], ['ninetieth', 90]]);
const FRACTION_WORDS = new Map([['half', 0.5], ['quarter', 0.25]]);
const SIGN_WORDS = new Set(['minus', 'negative']);

/**
 * Canonical form of a number: no sign of formatting, no leading zeros, no trailing fraction zeros.
 * "1,078.970" -> "1078.97", "$5.00" -> "5", "-0.5" -> "-0.5", "-0" -> "0".
 * @param {string|number} v
 * @returns {string}
 */
export function canonical(v) {
  let s = String(v).trim().replace(/[$€£,%\s]/g, '');
  let neg = '';
  if (s.startsWith('-')) {
    neg = '-';
    s = s.slice(1);
  }
  let [w, f = ''] = s.split('.');
  w = w.replace(/^0+(?=\d)/, '') || '0';
  f = f.replace(/0+$/, '');
  const out = f ? `${w}.${f}` : w;
  return out === '0' ? '0' : neg + out;
}

/** A float as a canonical string, without binary noise (1.5 * 1e6, 0.1 + 0.2). */
const num = (x) => canonical(String(Math.round(x * 1e6) / 1e6));

/**
 * Tokens: words (any run with a letter in it, so Q1 and mp3 are words), digit numbers in US or
 * European style (1,078.97 / 1.078,97 / 3,50 / 1.500.000), or single characters.
 */
const TOKEN_RE = /[\p{L}\p{N}_']*\p{L}[\p{L}\p{N}_']*(?:-[\p{L}\p{N}_']+)*|[$€£]?\d{1,3}(?:\.\d{3})+,\d+%?|[$€£]?\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|[$€£]?\d{1,3}(?:\.\d{3}){2,}%?|[$€£]?\d+,\d{1,2}(?!\d)%?|[$€£]?\d+(?:\.\d+)?%?|\S/gu;

/** A digit token's value and other readings. "1.500" is 1.5 (US) or 1500 (European). */
function digitReading(t) {
  const d = t.replace(/^[$€£]/, '').replace(/%$/, '');
  if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(d)) return { value: canonical(d.replace(/\./g, '').replace(',', '.')), alts: [] };
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(d)) return { value: canonical(d), alts: [] };
  if (/^\d{1,3}(?:\.\d{3}){2,}$/.test(d)) return { value: canonical(d.replace(/\./g, '')), alts: [] };
  const comma = /^(\d+),(\d{1,2})$/.exec(d);
  if (comma) return { value: canonical(`${comma[1]}.${comma[2]}`), alts: [canonical(comma[1]), canonical(comma[2])] };
  const three = /^(\d{1,3})\.(\d{3})$/.exec(d);
  if (three) return { value: canonical(d), alts: [canonical(`${three[1]}${three[2]}`)] };
  return { value: canonical(d), alts: [] };
}

/** A spoken number word's value, or undefined. "seventy-eight" -> 78, "twenty-sixth" -> 26. */
function wordValue(w) {
  if (WORD_VALUE.has(w)) return WORD_VALUE.get(w);
  const m = /^([a-z]+)-([a-z]+)$/.exec(w);
  if (m && TENS.includes(m[1]) && WORD_VALUE.has(m[2]) && WORD_VALUE.get(m[2]) < 10 && WORD_VALUE.get(m[2]) > 0) return WORD_VALUE.get(m[1]) + WORD_VALUE.get(m[2]);
  if (m && TENS.includes(m[1]) && ORDINAL_VALUE.has(m[2]) && ORDINAL_VALUE.get(m[2]) < 10) return WORD_VALUE.get(m[1]) + ORDINAL_VALUE.get(m[2]);
  if (ORDINAL_VALUE.has(w)) return ORDINAL_VALUE.get(w);
  return undefined;
}
const isOrdinal = (w) => ORDINAL_VALUE.has(w) || /-(?:first|third|fourth|fifth|sixth|seventh|eighth|ninth)$/.test(w);
const low = (t) => String(t ?? '').toLowerCase();
const isDigitWord = (w) => ONES.indexOf(w) >= 0 && ONES.indexOf(w) <= 9;

/**
 * Read a run of number words starting at tokens[i]: "one thousand seventy eight".
 * @returns {{value:number, end:number, simple:boolean}|null} end is the index after the last
 *   token used; simple: one word or a tens-unit pair, no scale word ("twenty", "seventy-eight")
 */
function readSpoken(tokens, i) {
  let total = 0;
  let group = 0;
  let any = false;
  let scaled = false;
  let words = 0;
  let j = i;
  let last = null; // 'unit' | 'tens' | 'scale'
  while (j < tokens.length) {
    const t = low(tokens[j]);
    // "a" counts only before a scale word ("a hundred"); "and" only between parts of a number
    if (t === 'a' && !SCALE_VALUE.has(low(tokens[j + 1]))) break;
    if (t === 'and' && any && last === 'scale' && wordValue(low(tokens[j + 1])) !== undefined && low(tokens[j + 1]) !== 'a') {
      j += 1;
      continue;
    }
    const v = wordValue(t);
    if (v !== undefined) {
      // "seventy eight" joins; "one two" is two numbers
      if (last === 'unit' || (last === 'tens' && (v >= 10 || v === 0))) break;
      group += v;
      last = isOrdinal(t) ? 'unit' : v >= 20 && v % 10 === 0 ? 'tens' : 'unit';
      any = true;
      words += 1;
      j += 1;
      continue;
    }
    if (SCALE_VALUE.has(t) && any) {
      const s = SCALE_VALUE.get(t);
      if (s === 100) group = (group || 1) * 100;
      else {
        total += (group || 1) * s;
        group = 0;
      }
      scaled = true;
      last = 'scale';
      j += 1;
      continue;
    }
    break;
  }
  if (!any) return null;
  return { value: total + group, end: j, simple: !scaled && words <= 2 };
}

/** Digits after "point": "point five seven" -> "57". */
function readPointDigits(tokens, i) {
  let d = '';
  let j = i;
  while (j < tokens.length) {
    const w = low(tokens[j]);
    if (!isDigitWord(w) && w !== 'oh') break;
    d += w === 'oh' ? '0' : String(ONES.indexOf(w));
    j += 1;
  }
  return { digits: d, end: j };
}

const isDollar = (t) => /^(?:dollars?|bucks?|euros?|pounds?|quid)$/i.test(t ?? '');
const isCent = (t) => /^(?:cents?|pence)$/i.test(t ?? '');
/** A scale word that multiplies a decimal ("one point five million"). */
const bigScale = (t) => (SCALE_VALUE.has(low(t)) && low(t) !== 'hundred' ? SCALE_VALUE.get(low(t)) : 0);

/**
 * Every number in `text`, written in digits or in words, with its other readings.
 * @param {unknown} text
 * @returns {Array<{value:string, alts:string[]}>}
 */
export function numberReadings(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = [...text.matchAll(TOKEN_RE)];
  const tokens = found.map((m) => m[0]);
  const out = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    const w = low(t);
    let reading = null;
    let end = i + 1;
    if (/^[$€£]?\d/.test(t)) {
      // a number glued to a word or a dotted token (v1.2, 1.2.3) is part of a name, not a number
      const at = found[i].index;
      const before = text.slice(Math.max(0, at - 2), at);
      const glued = /[\p{L}\p{N}_]\.$|[\p{L}\p{N}_]-$/u.test(before);
      if (!glued) {
        reading = digitReading(t);
        const neg = (before.endsWith('-') && !/[\p{L}\p{N}_]-$/u.test(before)) || SIGN_WORDS.has(low(tokens[i - 1]));
        if (neg) reading = { value: canonical(`-${reading.value}`), alts: reading.alts };
      }
      // "1.5 million": the scaled value is another reading
      if (reading && bigScale(tokens[i + 1])) {
        reading = { value: reading.value, alts: [...reading.alts, num(Number(reading.value) * bigScale(tokens[i + 1]))] };
      }
      // "1,078 dollars and 97 cents"
      if (reading && isDollar(tokens[i + 1])) {
        end = i + 2;
        if (low(tokens[i + 2]) === 'and' && /^\d+$/.test(tokens[i + 3] ?? '') && isCent(tokens[i + 4])) {
          reading = { value: canonical(`${reading.value}.${String(tokens[i + 3]).padStart(2, '0')}`), alts: [] };
          end = i + 5;
        }
      } else if (reading && isCent(tokens[i + 1]) && /^\d+$/.test(t)) {
        reading = { value: canonical(`0.${t.padStart(2, '0')}`), alts: [] };
        end = i + 2;
      }
    } else if (w === 'oh') {
      // "oh" is a number only inside a run of digits ("one oh one")
    } else if (isDigitWord(w) && low(tokens[i + 1]) === 'oh') {
      let d = '';
      let j = i;
      while (j < tokens.length && (isDigitWord(low(tokens[j])) || low(tokens[j]) === 'oh')) {
        d += low(tokens[j]) === 'oh' ? '0' : String(ONES.indexOf(low(tokens[j])));
        j += 1;
      }
      reading = { value: canonical(d), alts: [] };
      end = j;
    } else {
      const s = readSpoken(tokens, i);
      if (s) {
        end = s.end;
        let value = s.value;
        let extra = false; // a point, fraction, currency or pairing was read after the words
        const alts = [];
        if (low(tokens[end]) === 'point') {
          const p = readPointDigits(tokens, end + 1);
          if (p.digits) {
            value = Number(`${s.value}.${p.digits}`);
            end = p.end;
            extra = true;
          }
        } else if (low(tokens[end]) === 'and' && low(tokens[end + 1]) === 'a' && FRACTION_WORDS.has(low(tokens[end + 2]))) {
          value = s.value + FRACTION_WORDS.get(low(tokens[end + 2]));
          end += 3;
          extra = true;
        }
        const big = extra ? bigScale(tokens[end]) : 0;
        if (big) {
          value *= big;
          end += 1;
        }
        let money = false;
        if (isDollar(tokens[end])) {
          end += 1;
          extra = true;
          money = true;
          const and = low(tokens[end]) === 'and';
          const c = readSpoken(tokens, end + (and ? 1 : 0));
          if (c && c.value < 100 && Number.isInteger(value)) {
            if (isCent(tokens[c.end])) {
              value += c.value / 100;
              end = c.end + 1;
            } else if (!and && c.simple && c.value >= 10) {
              // "three dollars fifty"
              alts.push(num(value), num(c.value));
              value += c.value / 100;
              end = c.end;
            }
          }
        } else if (isCent(tokens[end]) && !extra && s.value < 100) {
          value = s.value / 100;
          end += 1;
          extra = true;
        }
        if (!extra && !money && s.simple && s.value >= 1 && s.value <= 99) {
          // "twenty twenty-six" (a year), "three fifty" ($3.50 or 350), "ten seventy-eight ninety-seven"
          const g = [s.value];
          let k = s.end;
          while (g.length < 3) {
            const n = readSpoken(tokens, k);
            if (!n || !n.simple || n.value < 10 || n.value > 99 || low(tokens[k]) === 'a') break;
            g.push(n.value);
            k = n.end;
          }
          if (g.length >= 2 && !isDollar(tokens[k]) && !isCent(tokens[k]) && low(tokens[k]) !== 'point' && !SCALE_VALUE.has(low(tokens[k]))) {
            const hundreds = g[0] * 100 + g[1];
            if (g.length === 2) {
              value = hundreds;
              alts.push(num(g[0] + g[1] / 100), num(g[0]), num(g[1]));
            } else {
              value = hundreds + g[2] / 100;
              alts.push(num(hundreds), num(g[0] * 10000 + g[1] * 100 + g[2]), num(g[2]));
            }
            end = k;
            extra = true;
          }
        }
        // a lone "one" is a pronoun ("one is from Bob"), not a number
        const lone = w === 'one' && !extra && end === i + 1 && wordValue(low(tokens[i - 1])) === undefined && wordValue(low(tokens[i + 1])) === undefined;
        if (!lone) {
          const neg = SIGN_WORDS.has(low(tokens[i - 1]));
          const v = num(value);
          reading = { value: neg && v !== '0' ? `-${v}` : v, alts };
        }
      }
    }
    if (reading) out.push(reading);
    i = end;
  }
  return out;
}

/**
 * Every number in `text`, written in digits or in words, in canonical form (see `canonical`).
 * "$1,078.97" and "one thousand seventy-eight dollars and ninety-seven cents" both give ["1078.97"].
 * Numbers inside words (Q1, mp3) are skipped.
 * @param {unknown} text
 * @returns {string[]}
 */
export function numbersOf(text) {
  return numberReadings(text).map((r) => r.value);
}
