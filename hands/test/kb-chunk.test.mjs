// Lane D: knowledge chunking (Markdown, reStructuredText, plain text).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { chunkFile, CHUNK_MAX } from '../lib/knowledge/chunk.mjs';

test('markdown: title from H1, sections as heading paths, markup reduced, code fences not headings', () => {
  const md = `# Create a quotation

Intro text with a [link](https://example.com/x) and **bold** and \`code\`.

## Open a new quotation

1. Open **Sales**.
2. Press **New**.

\`\`\`
# not a heading
\`\`\`

### Details

![screenshot](a.png) More text.

## Save

Press Save.
`;
  const c = chunkFile(md, { ext: '.md' });
  assert.deepEqual(c.map((x) => [x.title, x.section]), [
    ['Create a quotation', ''],
    ['Create a quotation', 'Open a new quotation'],
    ['Create a quotation', 'Open a new quotation › Details'],
    ['Create a quotation', 'Save'],
  ]);
  assert.equal(c[0].body, 'Intro text with a link and bold and code.');
  assert.equal(c[1].body, '1. Open Sales.\n2. Press New.\n\n# not a heading');
  assert.equal(c[2].body, 'screenshot More text.');
});

test('markdown: front matter title wins; no H1 falls back to the name; setext headings', () => {
  assert.equal(chunkFile('---\ntitle: "Discounts over 10%"\nkind: policy\n---\n## Rule\n\nAsk a manager.', { ext: 'md' })[0].title, 'Discounts over 10%');
  const c = chunkFile('## One\n\na\n\n## Two\n\nb', { ext: '.md', name: 'my file' });
  assert.deepEqual(c.map((x) => [x.title, x.section, x.body]), [['my file', 'One', 'a'], ['my file', 'Two', 'b']]);
  const s = chunkFile('Title\n=====\n\nBody\n\nPart\n----\n\nMore', { ext: '.md' });
  assert.deepEqual(s.map((x) => [x.title, x.section, x.body]), [['Title', '', 'Body'], ['Title', 'Part', 'More']]);
  assert.equal(chunkFile('', { ext: '.md' }).length, 0);
});

test('rst: over/underlined title, section levels by first use, roles and directives (Odoo docs style)', () => {
  const rst = `:show-content:

.. _sales/quotation:

=================
Create quotations
=================

Go to :menuselection:\`Sales app --> Orders --> Quotations\` and click :guilabel:\`New\`.
See :ref:\`the pricelists page <sales/pricelists>\` and :doc:\`invoicing\`.

.. image:: quotation/new.png
   :align: center
   :alt: The new quotation form.

Customer
========

Pick the **customer**.

.. note::
   A customer can have several addresses.

Lines
-----

Add products with \`\`Add a product\`\`.

Totals
======

Taxes apply.
`;
  const c = chunkFile(rst, { ext: '.rst' });
  assert.deepEqual(c.map((x) => [x.title, x.section]), [
    ['Create quotations', ''],
    ['Create quotations', 'Customer'],
    ['Create quotations', 'Customer › Lines'],
    ['Create quotations', 'Totals'],
  ]);
  assert.equal(c[0].body, 'Go to Sales app › Orders › Quotations and click New. See the pricelists page and invoicing.');
  assert.ok(!/image|align|show-content|_sales/.test(c.map((x) => x.body).join(' ')));
  assert.equal(c[1].body, 'Pick the customer.\n\nA customer can have several addresses.');
  assert.equal(c[2].body, 'Add products with Add a product.');
});

test('plain text: first short line is the title; paragraphs kept', () => {
  const c = chunkFile('Leave policy\n\nAsk two weeks ahead.\nUse the form.\n\nSick days: call in.', { ext: '.txt' });
  assert.deepEqual(c, [{ title: 'Leave policy', section: '', body: 'Ask two weeks ahead. Use the form.\n\nSick days: call in.' }]);
});

test('size: chunks never exceed max; long paragraphs cut at sentences', () => {
  const para = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} says something useful.`).join(' ');
  const c = chunkFile(`# T\n\n${para}\n\n${para}`, { ext: '.md' });
  assert.ok(c.length > 3);
  for (const x of c) {
    assert.ok(x.body.length <= CHUNK_MAX, `${x.body.length}`);
    assert.match(x.body, /\.$/, 'cut after a sentence');
  }
  const small = chunkFile(`# T\n\n${'word '.repeat(400)}`, { ext: '.md', max: 300 });
  for (const x of small) assert.ok(x.body.length <= 300);
  assert.throws(() => chunkFile('x', { ext: '.pdf' }), /unsupported/);
});
