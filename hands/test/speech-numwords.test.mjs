// Hands Live design §7.2: numbers written out as words for speech, and read back from words.
// Pure functions; no I/O.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toWords, intToWords, digitsToWords, numbersOf, canonical, figuresOf } from '../lib/speech/numwords.mjs';

test('intToWords: American style, no "and" inside a number', () => {
  assert.equal(intToWords(0), 'zero');
  assert.equal(intToWords(7), 'seven');
  assert.equal(intToWords(19), 'nineteen');
  assert.equal(intToWords(40), 'forty');
  assert.equal(intToWords(78), 'seventy-eight');
  assert.equal(intToWords(105), 'one hundred five');
  assert.equal(intToWords(1078), 'one thousand seventy-eight');
  assert.equal(intToWords(2026), 'two thousand twenty-six');
  assert.equal(intToWords(1_000_000), 'one million');
  assert.equal(intToWords(3_400_012), 'three million four hundred thousand twelve');
  assert.equal(intToWords(-5), 'minus five');
  assert.throws(() => intToWords(1.5), RangeError);
});

test('toWords: money', () => {
  assert.equal(toWords('$1,078.97'), 'one thousand seventy-eight dollars and ninety-seven cents');
  assert.equal(toWords('$1'), 'one dollar');
  assert.equal(toWords('$1.00'), 'one dollar');
  assert.equal(toWords('$0.50'), 'fifty cents');
  assert.equal(toWords('$0.01'), 'one cent');
  assert.equal(toWords('$2.5'), 'two dollars and fifty cents');
  assert.equal(toWords('$9.999'), 'ten dollars');
});

test('toWords: decimals, percent, negatives and text around them', () => {
  assert.equal(toWords('12.5%'), 'twelve point five percent');
  assert.equal(toWords('3.14'), 'three point one four');
  assert.equal(toWords('-5 degrees'), 'minus five degrees');
  assert.equal(toWords('The total is $1,078.97 for 3 invoices.'), 'The total is one thousand seventy-eight dollars and ninety-seven cents for three invoices.');
});

test('toWords: numbers inside names, dates and versions stay as they are', () => {
  assert.equal(toWords('Q1 budget'), 'Q1 budget');
  assert.equal(toWords('song.mp3'), 'song.mp3');
  assert.equal(toWords('v1.2.3'), 'v1.2.3');
  assert.equal(toWords('2026-12-26'), '2026-12-26');
  assert.equal(toWords(''), '');
  assert.equal(toWords(null), '');
});

test('toWords: very long digit strings are read digit by digit', () => {
  assert.equal(toWords('1234567890123456'), 'one two three four five six seven eight nine zero one two three four five six');
  assert.equal(digitsToWords('0451'), 'zero four five one');
});

test('canonical forms', () => {
  assert.equal(canonical('1,078.970'), '1078.97');
  assert.equal(canonical('$5.00'), '5');
  assert.equal(canonical('007'), '7');
  assert.equal(canonical('-0.5'), '-0.5');
  assert.equal(canonical('12%'), '12');
});

test('numbersOf: digits and words give the same canonical numbers', () => {
  assert.deepEqual(numbersOf('$1,078.97'), ['1078.97']);
  assert.deepEqual(numbersOf('one thousand seventy-eight dollars and ninety-seven cents'), ['1078.97']);
  assert.deepEqual(numbersOf('one thousand seventy eight dollars and ninety seven cents'), ['1078.97']);
  assert.deepEqual(numbersOf('1,078 dollars and 97 cents'), ['1078.97']);
  assert.deepEqual(numbersOf('a hundred and five, twenty one, fifty cents, three point one four, minus two'), ['105', '21', '0.5', '3.14', '-2']);
  // "one two" is two numbers; numbers inside names are skipped
  assert.deepEqual(numbersOf('one two'), ['1', '2']);
  assert.deepEqual(numbersOf('open q1-budget.ods and song.mp3 from v1.2'), []);
});

test('round trip: toWords then numbersOf gives the source numbers', () => {
  for (const src of ['$1,078.97', '12.5%', '3 items at $0.50', '2026', '-5', '$1,000,000.01']) {
    assert.deepEqual(numbersOf(toWords(src)), numbersOf(src), src);
  }
});

// ---------------------------------------------------------------- review 2026-12-26 #12

test('review #12: numbersOf reads normal speech: "oh", a lone "one", years, money, halves, signs, scales after point', () => {
  assert.deepEqual(numbersOf('Oh, you have three emails, one is from Bob'), ['3']);
  assert.deepEqual(numbersOf('room one oh one'), ['101']);
  assert.deepEqual(numbersOf('twenty twenty-six'), ['2026']);
  assert.deepEqual(numbersOf('three fifty'), ['350']);
  assert.deepEqual(numbersOf('three dollars fifty'), ['3.5']);
  assert.deepEqual(numbersOf('twelve and a half percent'), ['12.5']);
  assert.deepEqual(numbersOf('one and a half million'), ['1500000']);
  assert.deepEqual(numbersOf('one point five million'), ['1500000']);
  assert.deepEqual(numbersOf('minus zero point five'), ['-0.5']);
  assert.deepEqual(numbersOf('negative zero point five'), ['-0.5']);
  assert.deepEqual(numbersOf('negative two'), ['-2']);
  assert.deepEqual(numbersOf('December twenty-sixth'), ['26']);
  assert.deepEqual(numbersOf('twenty first'), ['21']);
  assert.deepEqual(numbersOf('one thousand seventy-eight euros and ninety-seven cents'), ['1078.97']);
});

test('review #12: locale formats: 1.078,97 and 3,50 are decimals with a comma; 1.500.000 is thousands', () => {
  assert.deepEqual(numbersOf('Total 1.078,97 EUR'), ['1078.97']);
  assert.deepEqual(numbersOf('3,50 €'), ['3.5']);
  assert.deepEqual(numbersOf('1.500.000'), ['1500000']);
  assert.deepEqual(numbersOf('$1,078.97'), ['1078.97']);
});

test('re-review #5: figuresOf gives each number in a text as written and in words, in order, once each', () => {
  assert.deepEqual(figuresOf('The total is $1,078.97 for 14 invoices, 12.5% tax; $1,078.97 again, Q1 and v2 left alone.'), [
    { text: '$1,078.97', words: 'one thousand seventy-eight dollars and ninety-seven cents' },
    { text: '14', words: 'fourteen' },
    { text: '12.5%', words: 'twelve point five percent' },
  ]);
  assert.deepEqual(figuresOf('No numbers'), []);
  assert.deepEqual(figuresOf(null), []);
  assert.equal(figuresOf(Array.from({ length: 20 }, (_, i) => String(i + 100)).join(' ')).length, 8); // at most 8
});
