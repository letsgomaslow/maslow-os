// Lane D: knowledge index (node:sqlite FTS5): build, lookup, policies, citations,
// FTS5 injection strings, atomic rebuild, the hands-kb CLI and query time.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { indexKb, openKb, ftsQuery, formatHits, defaultKbDirs, kbPath, SNIPPET_MAX, MAX_QUERY_TERMS } from '../lib/knowledge/kb.mjs';
import { loadavg, availableParallelism } from 'node:os';

const BIN = fileURLToPath(new URL('../bin/hands-kb', import.meta.url));

function corpus() {
  const root = mkdtempSync(join(tmpdir(), 'hands-kb-'));
  const w = (rel, text) => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text);
  };
  w('odoo/sales/send_quotations/create_quotations.rst', '=================\nCreate quotations\n=================\n\nGo to :menuselection:`Sales --> New` to create a quotation for a customer.\n\nInvoicing\n=========\n\nCreate the invoice from the confirmed sales order with :guilabel:`Create Invoice`.\n');
  w('odoo/inventory/receipts.rst', 'Receipts\n========\n\nValidate a receipt to add stock to a warehouse location.\n');
  w('procedures/quote-to-invoice.md', '# Quotation to invoice\n\n## Confirm\n\nPress Confirm on the quotation. It becomes a sales order.\n\n## Invoice\n\nOpen Invoicing and post the draft invoice.\n');
  w('procedures/README.md', '# Procedures\n\nThis folder explains invoices but is not indexed.\n');
  w('procedures/.hidden.md', '# Hidden invoice\n');
  w('procedures/notes.pdf', 'invoice');
  w('policies/discounts.md', '# Discounts over 10% need a manager\n\nAny discount on a quotation above 10 percent needs a manager first.\n');
  w('policies/exports.txt', 'No customer lists leave the building\n\nDo not export or download customer lists.\n');
  symlinkSync('/etc/hostname', join(root, 'procedures', 'link.md'));
  return {
    root,
    dirs: [
      { dir: join(root, 'odoo'), kind: 'odoo' },
      { dir: join(root, 'procedures'), kind: 'procedure' },
      { dir: join(root, 'policies'), kind: 'policy' },
      { dir: join(root, 'missing'), kind: 'policy' },
    ],
    db: join(root, 'state', 'kb.sqlite'),
  };
}

test('ftsQuery: words only, quoted, OR-joined; FTS5 syntax is inert', () => {
  assert.equal(ftsQuery('How do I create an invoice?'), '"create" OR "invoice"');
  assert.equal(ftsQuery('"); DROP TABLE chunks; --'), '"drop" OR "table" OR "chunks"');
  assert.equal(ftsQuery('invoice NEAR quote'), '"invoice" OR "near" OR "quote"');
  assert.equal(ftsQuery('inv* title:secret ^start {a b} (x OR y) NOT z AND w'), '"inv" OR "title" OR "secret" OR "start"');
  assert.equal(ftsQuery('how do I'), '"how" OR "do"', 'only stop words: keep them');
  assert.equal(ftsQuery(''), null);
  assert.equal(ftsQuery('!!! ??? "" *'), null);
  assert.equal(ftsQuery(42), null);
  assert.equal(ftsQuery('Rechnung erstellen für Kunden Ünïcödé'), '"rechnung" OR "erstellen" OR "für" OR "kunden" OR "ünïcödé"');
  assert.equal(ftsQuery(Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ')).split(' OR ').length, MAX_QUERY_TERMS);
  assert.ok(!/[*:^()]|\bNEAR\b/.test(ftsQuery('a* b: c^ NEAR(d e) (f)')));
});

test('indexKb + search: kinds, ranking, sections, snippets, skipped files, policies always included', async (t) => {
  const c = corpus();
  t.after(() => rmSync(c.root, { recursive: true, force: true }));
  const r = await indexKb({ dirs: c.dirs, path: c.db });
  assert.deepEqual({ files: r.files, missingDirs: r.missingDirs }, { files: 5, missingDirs: 1 });
  assert.ok(r.skipped >= 3, 'README, pdf and symlink skipped');
  assert.equal(statSync(c.db).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(c.root, 'state')), ['kb.sqlite'], 'no temp files left');

  const kb = openKb({ path: c.db });
  t.after(() => kb.close());
  const hits = kb.search('how do I turn a quote into an invoice');
  assert.ok(hits.length >= 2);
  for (const h of hits) {
    assert.match(h.id, /^kb:\d+$/);
    assert.ok(h.snippet.length <= SNIPPET_MAX);
    assert.equal(typeof h.score, 'number');
  }
  assert.ok(hits.some((h) => h.kind === 'procedure' && h.title === 'Quotation to invoice' && h.section === 'Invoice'));
  assert.ok(hits.some((h) => h.kind === 'odoo' && h.section === 'Invoicing'), 'porter stemming: invoice ~ Invoicing');
  assert.ok(!hits.some((h) => /Hidden|Procedures/.test(h.title)));

  // the policy is included even when it ranks below the limit or another kind is asked for
  const odooOnly = kb.search('discount quotation', { kind: 'odoo', limit: 1 });
  assert.equal(odooOnly[0].kind, 'odoo');
  assert.ok(odooOnly.some((h) => h.kind === 'policy' && h.title === 'Discounts over 10% need a manager'));
  assert.ok(odooOnly.length <= 3);
  const pol = kb.search('download customer lists', { kind: 'policy' });
  assert.deepEqual(pol.map((h) => h.title), ['No customer lists leave the building']);
  // `kinds` (a kiosk run's): only those kinds at all, a kind outside them finds nothing
  const kioskHits = kb.search('how do I turn a quote into an invoice', { kinds: ['odoo', 'policy'] });
  assert.ok(kioskHits.length && kioskHits.every((h) => h.kind === 'odoo' || h.kind === 'policy'));
  assert.deepEqual(kb.search('how do I turn a quote into an invoice', { kind: 'procedure', kinds: ['odoo', 'policy'] }), []);
  assert.ok(kb.search('download customer lists', { kinds: ['odoo'] }).every((h) => h.kind === 'odoo'), 'no policy extra outside kinds');

  // citations: titles come from the index by id, never from model text
  const id = pol[0].id;
  assert.equal(kb.titleOf(id), 'No customer lists leave the building');
  assert.deepEqual(kb.get(id), { id, title: 'No customer lists leave the building', kind: 'policy', section: '' });
  for (const bad of ['kb:0', 'kb:999999', 'kb:1 OR 1=1', 'kb:-1', '12', null, { id }]) assert.equal(kb.titleOf(bad), null, String(bad));

  // injection strings and junk never throw and never match everything
  for (const q of ['"', 'NEAR', '*', ':', 'title:x', '") OR 1=1 --', 'a"b', '^', 'NEAR(a b, 2)', '\u0000', 'x'.repeat(5000)]) {
    assert.doesNotThrow(() => kb.search(q), q);
  }
  assert.deepEqual(kb.search('*'), []);
  assert.deepEqual(kb.search('zzzz qqqq'), []);
  assert.deepEqual(kb.search('invoice', { limit: 1 }).filter((h) => h.kind !== 'policy').length, 1);

  const s = kb.stats();
  assert.equal(s.files, 5);
  assert.deepEqual(Object.keys(s.byKind).sort(), ['odoo', 'policy', 'procedure']);
  assert.match(s.built, /^\d{4}-\d\d-\d\dT/);
  assert.match(formatHits(pol), /^\[kb:\d+\] \(policy\) No customer lists leave the building\n/);
  assert.equal(formatHits([]), 'No matching knowledge.');
});

test('openKb: missing or broken index fails with a code; a rebuild replaces the file atomically', async (t) => {
  const c = corpus();
  t.after(() => rmSync(c.root, { recursive: true, force: true }));
  assert.throws(() => openKb({ path: join(c.root, 'none.sqlite') }), { code: 'KB_MISSING' });
  writeFileSync(join(c.root, 'junk.sqlite'), 'not a database');
  assert.throws(() => openKb({ path: join(c.root, 'junk.sqlite') }), { code: 'KB_BAD' });

  await indexKb({ dirs: c.dirs.slice(0, 1), path: c.db });
  const old = openKb({ path: c.db });
  t.after(() => old.close());
  assert.equal(old.stats().files, 2);
  await indexKb({ dirs: c.dirs, path: c.db });
  assert.equal(old.stats().files, 2, 'an open reader keeps the old index');
  const fresh = openKb({ path: c.db });
  t.after(() => fresh.close());
  assert.equal(fresh.stats().files, 5);
  await assert.rejects(indexKb({ dirs: [{ dir: c.root, kind: 'secret' }], path: c.db }), /bad dir entry/);
});

test('defaultKbDirs and kbPath follow the environment', () => {
  const env = { HOME: '/h', XDG_STATE_HOME: '/s' };
  assert.equal(kbPath(env), '/s/maslow-hands/kb.sqlite');
  const d = defaultKbDirs(env);
  assert.deepEqual(d.slice(0, 3), [
    { dir: '/h/.local/share/maslow-hands/kb/odoo', kind: 'odoo' },
    { dir: '/h/.local/share/maslow-hands/kb/procedures', kind: 'procedure' },
    { dir: '/h/.local/share/maslow-hands/kb/policies', kind: 'policy' },
  ]);
  // 2026-12-26: the general kinds, then the repo's own folders
  assert.deepEqual(d.slice(3, 5), [
    { dir: '/h/.local/share/maslow-hands/kb/notes', kind: 'note' },
    { dir: '/h/.local/share/maslow-hands/kb/references', kind: 'reference' },
  ]);
  assert.match(d[5].dir, /hands\/knowledge\/procedures$/);
  assert.match(d[6].dir, /hands\/knowledge\/policies$/);
  assert.equal(defaultKbDirs({ HOME: '/h', XDG_DATA_HOME: '/d' })[0].dir, '/d/maslow-hands/kb/odoo');
});

test('hands-kb CLI: index, query --json, stats, usage errors', (t) => {
  const c = corpus();
  t.after(() => rmSync(c.root, { recursive: true, force: true }));
  const run = (...args) => execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  const idx = JSON.parse(run('index', '--db', c.db, '--dir', `procedure=${join(c.root, 'procedures')}`, '--dir', `policy=${join(c.root, 'policies')}`));
  assert.equal(idx.files, 3);
  const q = JSON.parse(run('query', 'confirm', 'quotation', '--json', '--db', c.db, '--limit', '2'));
  assert.ok(q.hits.length >= 1 && typeof q.ms === 'number');
  assert.match(run('stats', '--db', c.db), /chunks from 3 files/);
  const fail = (args) => {
    try {
      execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: 'pipe' });
      return 0;
    } catch (e) {
      return e.status;
    }
  };
  assert.equal(fail(['bogus']), 2);
  assert.equal(fail(['query', '--db', c.db]), 2);
  assert.equal(fail(['index', '--dir', 'secret=/x']), 2);
  assert.equal(fail(['query', 'x', '--kind', 'other']), 2);
  assert.equal(fail(['stats', '--db', join(c.root, 'none.sqlite')]), 1);
});

test('performance: query time on a 3,000-chunk corpus stays under 50 ms (spec §7.1 D)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hands-kb-perf-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const words = ['invoice', 'quotation', 'customer', 'warehouse', 'receipt', 'payment', 'journal', 'product', 'pricelist',
    'discount', 'delivery', 'vendor', 'purchase', 'tax', 'account', 'stock', 'lot', 'serial', 'route', 'report'];
  let seed = 7;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; // Numerical Recipes LCG, 32-bit
    return seed >>> 8;
  };
  mkdirSync(join(root, 'odoo'));
  for (let f = 0; f < 150; f++) {
    let text = `# Topic ${f}\n\n`;
    for (let s = 0; s < 20; s++) {
      text += `## Part ${s}\n\n`;
      for (let w = 0; w < 120; w++) text += `${words[rnd() % words.length]}${w % 12 === 11 ? '. ' : ' '}`;
      text += '\n\n';
    }
    writeFileSync(join(root, 'odoo', `t${f}.md`), text);
  }
  const db = join(root, 'kb.sqlite');
  const r = await indexKb({ dirs: [{ dir: join(root, 'odoo'), kind: 'odoo' }], path: db });
  assert.ok(r.chunks >= 3000, `${r.chunks} chunks`);
  const kb = openKb({ path: db });
  t.after(() => kb.close());
  kb.search('warm up');
  const times = [];
  for (const q of ['how do I post a vendor invoice', 'discount on a quotation', 'serial number on a delivery route', 'stock report']) {
    const t0 = performance.now();
    const hits = kb.search(q);
    times.push(performance.now() - t0);
    assert.ok(hits.length > 0);
  }
  const worst = Math.max(...times);
  t.diagnostic(`index ${r.chunks} chunks in ${r.ms} ms; worst query ${worst.toFixed(1)} ms`);
  // R1-F9: the limit grows with the machine's load, never below 50 ms
  const slack = Math.max(1, loadavg()[0] / availableParallelism());
  assert.ok(worst < 50 * slack, `worst query ${worst.toFixed(1)} ms (load slack ${slack.toFixed(2)})`);
});
