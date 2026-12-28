// Wave 2 lane `policy`: hands-rule blocks are left out of the knowledge index (design/WAVE2.md §3.4).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chunkFile } from '../lib/knowledge/chunk.mjs';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'policies');
const text = (chunks) => chunks.map((c) => `${c.title}\n${c.section}\n${c.body}`).join('\n');

test('the rule block is not indexed; the prose and the title are', () => {
  const chunks = chunkFile(readFileSync(join(FIX, 'canva-publish.md'), 'utf8'), { ext: '.md' });
  const all = text(chunks);
  assert.equal(chunks[0].title, 'Publishing in Canva needs staff');
  assert.ok(all.includes('Visitors may draft in Canva but never share, export or publish.'));
  assert.ok(!all.includes('canva-publish-staff'));
  assert.ok(!all.includes('hands-rule'));
  assert.ok(!all.includes('audience'));
});

test('other code blocks are still indexed as before', () => {
  const all = text(chunkFile(readFileSync(join(FIX, 'discounts.md'), 'utf8'), { ext: '.md' }));
  assert.ok(all.includes('ordinary code block'));
  assert.ok(!all.includes('discount-over-10'));
  assert.ok(all.includes("Anything more needs a manager's tap."));
});

test('a heading after a rule block still starts a section; tildes and long fences', () => {
  const src = '# T\n\nIntro.\n\n~~~~ hands-rule\n{"id":"a",\n~~~\n"then":"block"}\n~~~~\n\n## After\n\nMore text.\n\n```hands-rule\n# not a heading\n```\n\nEnd.\n';
  const chunks = chunkFile(src, { ext: '.md' });
  const all = text(chunks);
  assert.ok(!all.includes('"id"') && !all.includes('"then"') && !all.includes('not a heading'));
  assert.ok(chunks.some((c) => c.section === 'After' && c.body.includes('More text.') && c.body.includes('End.')));
  assert.ok(all.includes('Intro.'));
});

test('an unclosed rule block hides the rest of the file, as an unclosed code block would', () => {
  const all = text(chunkFile('# T\n\nBefore.\n\n```hands-rule\n{"id":"a"}\n\n## Lost\n', { ext: '.md' }));
  assert.ok(all.includes('Before.'));
  assert.ok(!all.includes('"id"'));
});
