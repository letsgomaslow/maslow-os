// Hands Live design §7: the guards on what the realtime voice says and does. Pure functions.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  claimWithoutCall, numbersIn, numbersMismatch, extractNames, uncertainNames, needsReadback,
  spellName, readbackResult, staleStatus, afterFinish, nameKey,
} from '../lib/speech/guards.mjs';
import { toWords } from '../lib/speech/numwords.mjs';

test('numbers: "$1,078.97" round trip through words matches, a misread does not', () => {
  const src = 'The total is $1,078.97.';
  const said = toWords(src);
  assert.equal(said, 'The total is one thousand seventy-eight dollars and ninety-seven cents.');
  assert.deepEqual(numbersIn(src), ['1078.97']);
  assert.deepEqual(numbersIn(said), ['1078.97']);
  assert.deepEqual(numbersMismatch(src, said), []);
  assert.deepEqual(numbersMismatch(src, 'It comes to one thousand eighty-seven dollars and ninety-seven cents'), [{ want: '1078.97', said: '1087.97' }]);
  assert.deepEqual(numbersMismatch(src, 'It comes to $1,087.97'), [{ want: '1078.97', said: '1087.97' }]);
});

test('numbers: small talk numbers are not misreads unless the source has small numbers', () => {
  assert.deepEqual(numbersMismatch('The total is $1,078.97', 'I found two things: $1,078.97'), []);
  assert.deepEqual(numbersMismatch('3 invoices, $1,078.97', 'two invoices, $1,078.97'), [{ want: '3', said: '2' }]);
  assert.deepEqual(numbersMismatch('No numbers here', 'It was 42'), []);
});

test('spellName: "q1-budget.ods" reads "q one dash budget dot o d s"', () => {
  assert.equal(spellName('q1-budget.ods'), 'q one dash budget dot o d s');
  assert.equal(spellName('Q1Budget'), 'capital q one capital budget'); // review #17: case is read back
  assert.equal(spellName('Invoice_2026.pdf'), 'capital invoice underscore two zero two six dot p d f');
  assert.equal(spellName('reports/Q1'), 'reports slash capital q one');
  assert.equal(spellName(''), '');
});

test('extractNames: files, hyphenated and mixed tokens; not ordinary words or times', () => {
  assert.deepEqual(extractNames('Open Q1Budget.ods in the q1-budget folder, e.g. at 10am on the 3rd, version 1.5, a follow-up, notes.txt.'),
    ['Q1Budget.ods', 'q1-budget', 'notes.txt']);
  assert.deepEqual(extractNames('save it as q1summary.txt', 'save it as Q1_summary.txt'), ['q1summary.txt', 'Q1_summary.txt']);
  assert.deepEqual(extractNames('open the budget please'), []);
  assert.equal(nameKey('Q1Budget.ods'), nameKey('q1-budget.ods'));
});

test('read-back: "Q1Budget" from the voice against the STT "q1-budget" triggers it', () => {
  const goal = 'Open Q1Budget.ods and read the total';
  const stt = 'open q1-budget.ods and read the total';
  const names = uncertainNames(goal, stt);
  assert.deepEqual(names, ['q1-budget.ods']); // the user's own spelling is read back
  assert.deepEqual(needsReadback(names, undefined), ['q1-budget.ods']);
  assert.deepEqual(needsReadback(names, ['Q1-Budget.ODS']), []);
  const r = readbackResult(needsReadback(names, []));
  assert.equal(r.ok, false);
  assert.equal(r.needs_readback, true);
  assert.equal(r.say, 'q one dash budget dot o d s');
  assert.match(r.note, /confirmed_names/);
});

test('read-back: agreeing spellings need none; no STT means every name is read back', () => {
  assert.deepEqual(uncertainNames('Open notes.txt', 'open Notes.txt please'), []);
  assert.deepEqual(uncertainNames('Open notes.txt', null), ['notes.txt']);
  // a name only the user said is in doubt too
  assert.deepEqual(uncertainNames('Open the summary', 'open q1summary.txt'), ['q1summary.txt']);
  assert.deepEqual(uncertainNames('Open the budget', 'open the budget'), []);
});

test('claim guard: "I\'m on it" with no call and no run fires', () => {
  assert.equal(claimWithoutCall("I'm on it!", [], false), true);
  assert.equal(claimWithoutCall("Sure, I'll open the invoice now.", [], false), true);
  assert.equal(claimWithoutCall('Let me do that for you.', [{ name: 'ask_brain' }], false), false); // review #3: any tool counts
  assert.equal(claimWithoutCall('Starting now.', [], false), true);
  // a handoff tool in the same response, or a run already going: fine
  assert.equal(claimWithoutCall("I'm on it!", ['start_task'], false), false);
  assert.equal(claimWithoutCall("I'm on it!", [{ name: 'steer' }], false), false);
  assert.equal(claimWithoutCall("I'm on it!", [], true), false);
  // questions and plain talk do not count
  assert.equal(claimWithoutCall('Should I open it?', [], false), false);
  assert.equal(claimWithoutCall('Hello! How can I help?', [], false), false);
  assert.equal(claimWithoutCall('', [], false), false);
});

test('fresh status: a status is stale after done moves ui.seq on', () => {
  assert.equal(staleStatus(null, 0), true);
  assert.equal(staleStatus(5, 5), false);
  assert.equal(staleStatus(5, 6), true); // the done event bumped runs.ui.seq
  assert.equal(staleStatus(5, undefined), false);
});

test('after finish: steer and stop refuse once the run finished', () => {
  assert.match(afterFinish('steer', { finished: true }), /already finished; use start_task/);
  assert.match(afterFinish('stop_task', { finished: true }), /already finished/);
  assert.match(afterFinish('steer', null), /no task is running/);
  assert.equal(afterFinish('steer', { finished: false }), null);
  assert.equal(afterFinish('start_task', { finished: true }), null);
  assert.equal(afterFinish('status', null), null);
});

// ---------------------------------------------------------------- review 2026-12-26 (voice-review.md)

test('review #3: the claim guard stays quiet when any tool was called in the response', () => {
  assert.equal(claimWithoutCall('Let me check the screen for you.', ['ask_brain'], false), false);
  assert.equal(claimWithoutCall("I'll check on that.", ['status'], false), false);
  assert.equal(claimWithoutCall('Let me do that for you.', [{ name: 'ask_brain' }], false), false);
  assert.equal(claimWithoutCall("I'm on it!", [], false), true);
});

test('review #11: claim phrasings caught (curly apostrophe, opening/launching, will do) and misfires avoided', () => {
  for (const t of ['I’ll open it.', 'Opening Firefox.', 'Sure thing, opening Firefox for you', 'One sec, launching it', 'Will do!', 'Starting the download now']) {
    assert.equal(claimWithoutCall(t, [], false), true, t);
  }
  for (const t of ["I'm getting that you want a file", "I'm working on a reply", 'Let me check the weather—sorry, I can\'t see that.',
    "I'll open it. Is that okay?", "Sure, I'll open that once you confirm. Is it q one dash budget dot o d s?", 'I will not open that.',
    'Let me know if you want me to open it.']) {
    assert.equal(claimWithoutCall(t, [], false), false, t);
  }
});

test('review #11: a claim that it is already done, with no call, fires too', () => {
  assert.equal(claimWithoutCall("Done! I've opened it.", [], false), true);
  assert.equal(claimWithoutCall("I've opened it.", ['start_task'], false), false);
});

test('review #5: a name confirmed in another spelling is accepted by its loose key (no read-back loop)', () => {
  const turn1 = needsReadback(uncertainNames('open Q1Budget.ods', 'open q1-budget.ods'), undefined);
  assert.deepEqual(turn1, ['q1-budget.ods']);
  // turn 2: speech-to-text heard only "yes"; the goal still says Q1Budget.ods
  assert.deepEqual(needsReadback(uncertainNames('open Q1Budget.ods', 'yes'), turn1), []);
  assert.deepEqual(needsReadback(['Q1Budget.ods'], ['q1budget.ods ']), []);
  assert.deepEqual(needsReadback(['Q1Budget.ods'], ['q2budget.ods']), ['Q1Budget.ods']);
});

test('review #17: ordinary tokens are not names; spaced and spoken file names; stray STT fragments', () => {
  assert.deepEqual(extractNames('Look at 2026-12-26 and 10:30am, 3.5x, 1.5, v2, COVID-19, B2B, mp3, 4K, 1080p, H264'), []);
  assert.deepEqual(extractNames('Email john.smith@example.com about https://example.com/foo-bar.html'), []);
  assert.deepEqual(extractNames('Open the file report final.docx'), ['report final.docx']);
  assert.deepEqual(extractNames('Open q1-budget.ods and Report_2026.xlsx'), ['q1-budget.ods', 'Report_2026.xlsx']);
  assert.deepEqual(uncertainNames('open Q1Budget.ods', 'open q1 budget dot ods'), ['Q1Budget.ods']);
  assert.deepEqual(uncertainNames('Use COVID-19 data and e-mail Mr. Smith at 9am about follow-up', null), []);
});

test('review #17: spellName keeps case and spells a dotfile', () => {
  assert.notEqual(spellName('Report.ods'), spellName('report.ods'));
  assert.equal(spellName('Report.ods'), 'capital report dot o d s');
  assert.equal(spellName('.bashrc'), 'dot b a s h r c');
  assert.equal(spellName('README.md'), 'all caps readme dot m d');
});

test('review #12: the numbers guard prefers missing a mismatch over inventing one', () => {
  const none = [
    ['You have 3 emails', 'Oh, you have three emails, one is from Bob'],
    ['Total $3.50', 'three fifty'],
    ['Total $3.50', 'three dollars fifty'],
    ['Due December 26, 2026', 'due December twenty-sixth, twenty twenty-six'],
    ['Up 12.5%', 'twelve and a half percent'],
    ['Temp -0.5', 'minus zero point five'],
    ['Temp -0.5', 'negative zero point five'],
    ['Revenue 1,500,000', 'one point five million'],
    ['Revenue 1,500,000', 'one and a half million'],
    ['2 items cost $40', 'two items for forty dollars, a hundred percent sure'],
    ['Total 1.078,97 EUR', 'one thousand seventy-eight euros and ninety-seven cents'],
    ['Total $1,078.97', 'ten seventy-eight ninety-seven'],
    ['Room 101', 'room one oh one'],
    ['The total is $1,078.97.', 'Five plus seven is twelve.'],
    ['The total is $1,078.97.', 'The screen shows 42 unread emails.'],
  ];
  for (const [src, said] of none) assert.deepEqual(numbersMismatch(src, said), [], `${src} | ${said}`);
  // real misreads are still caught
  assert.deepEqual(numbersMismatch('Total $1,078.97', 'one thousand eighty-seven dollars and ninety-seven cents'), [{ want: '1078.97', said: '1087.97' }]);
  assert.deepEqual(numbersMismatch('Total $1,078.97', 'ten thousand seventy-eight dollars and ninety-seven cents'), [{ want: '1078.97', said: '10078.97' }]);
  assert.deepEqual(numbersMismatch('Temp -5', 'five degrees'), [{ want: '-5', said: '5' }]);
});

test('review #12: a rounded reading and a digit-plus-scale source are not misreads', () => {
  assert.deepEqual(numbersMismatch('pi is 3.14159', 'three point one four'), []);
  assert.deepEqual(numbersMismatch('Total $1,078.97', 'about one thousand seventy-nine dollars'), []);
  assert.deepEqual(numbersMismatch('Revenue 1.5 million', 'one point five million'), []);
});

test('final review: fromUserWords is gone; authority after page text is a confirmation (live.mjs)', async () => {
  const g = await import('../lib/speech/guards.mjs');
  assert.equal(g.fromUserWords, undefined);
});

test('re-review #5: there is no spoken correction note any more', async () => {
  const g = await import('../lib/speech/guards.mjs');
  assert.equal(g.numbersNote, undefined);
});
