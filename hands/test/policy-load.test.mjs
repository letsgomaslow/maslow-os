// Wave 2 lane `policy`: loading the policy folders and reloading on change (design/WAVE2.md §3.2, §3.3).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as realFs from 'node:fs';

import { loadPolicies, policyDirs, needsReload } from '../lib/policy/load.mjs';
import { evaluate } from '../lib/policy/evaluate.mjs';
import { factsFor } from '../lib/policy/facts.mjs';
import { handsRoot } from '../lib/paths.mjs';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'policies');

/** A small in-memory fs: {dir: {name: {text, mtimeMs}}}; enough for statSync/readdirSync/readFileSync. */
function fakeFs(tree, { unreadable = [] } = {}) {
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const fileAt = (p) => {
    const d = dirname(p);
    const n = p.slice(d.length + 1);
    return tree[d]?.[n];
  };
  return {
    tree,
    reads: 0,
    statSync(p) {
      if (unreadable.includes(p)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      if (tree[p]) return { isDirectory: () => true, mtimeMs: tree[p]['.mtime'] ?? 1 };
      const f = fileAt(p);
      if (!f) throw enoent();
      return { isDirectory: () => false, mtimeMs: f.mtimeMs ?? 1, size: Buffer.byteLength(f.text ?? '') };
    },
    readdirSync(p) {
      if (!tree[p]) throw enoent();
      return Object.entries(tree[p]).filter(([n]) => n !== '.mtime').map(([name, v]) => ({
        name, isFile: () => !v.dir && !v.link, isDirectory: () => !!v.dir, isSymbolicLink: () => !!v.link,
      }));
    },
    readFileSync(p) {
      this.reads++;
      const f = fileAt(p);
      if (!f || f.unreadable) throw enoent();
      return f.text;
    },
  };
}

const rule = (id, then = 'confirm', kind = 'press') => `\`\`\`hands-rule\n${JSON.stringify({ id, then, when: { kind: { eq: kind } } })}\n\`\`\`\n`;
const md = (title, ...rules) => ({ text: `# ${title}\n\nProse.\n\n${rules.join('\n')}`, mtimeMs: 1 });

test('policyDirs: the device folder, then the repo folder', () => {
  const dirs = policyDirs({ HOME: '/home/k', XDG_DATA_HOME: '/data' });
  assert.deepEqual(dirs, ['/data/maslow-hands/kb/policies', join(handsRoot(), 'knowledge', 'policies')]);
});

test('the fixture folder: rules in path order, README and prose skipped, subfolders not walked', () => {
  const set = loadPolicies({ dirs: [FIX], fs: realFs });
  assert.deepEqual(set.broken, []);
  assert.deepEqual(set.rules.map((r) => r.id), ['after-hours-send', 'canva-publish-staff', 'discount-over-10', 'discount-over-50']);
  assert.equal(set.rules[1].title, 'Publishing in Canva needs staff');
  assert.equal(set.rules[1].path, join(FIX, 'canva-publish.md'));
  assert.equal(set.files, 4, 'after-hours, canva-publish, discounts, prose-only');
  assert.match(set.digest, /^[0-9a-f]{16}$/);
  assert.ok(set.mtime > 0);
  assert.equal(needsReload(set, { dirs: [FIX], fs: realFs }), false);
  // the discount rules work end to end
  const typed = factsFor({ kind: 'type_text', text: '25' }, { route: 'desktop', target: { cls: 'odoo' }, focusedLabel: 'Discount (%)' });
  assert.equal(evaluate(typed, set).rule.id, 'discount-over-10');
  assert.equal(evaluate({ ...typed, value: 60 }, set).level, 'block');
  // the broken fixture folder
  const b = loadPolicies({ dirs: [join(FIX, 'broken')], fs: realFs });
  assert.deepEqual(b.rules, []);
  assert.equal(b.broken.length, 1);
  assert.ok(b.broken[0].path.endsWith('bad-json.md'));
});

test('missing folders are fine; an unreadable one is broken (every write asks)', () => {
  const fs = fakeFs({ '/repo': { 'a.md': md('A', rule('a')) } }, { unreadable: ['/dev'] });
  const set = loadPolicies({ dirs: ['/nope', '/dev', '/repo'], fs });
  assert.deepEqual(set.rules.map((r) => r.id), ['a']);
  assert.deepEqual(set.broken, [{ path: '/dev', errors: ['the folder cannot be read'] }]);
  assert.equal(evaluate({ kind: 'drag' }, set).level, 'confirm');
  // {dir} entries (kb.defaultKbDirs shape) work too
  assert.equal(loadPolicies({ dirs: [{ dir: '/repo', kind: 'policy' }], fs }).rules.length, 1);
});

test('one bad rule drops its whole file; other files still load', () => {
  const fs = fakeFs({
    '/p': {
      'a.md': md('A', rule('good-a'), '```hands-rule\n{"id":"x","then":"never"}\n```\n'),
      'b.md': md('B', rule('good-b', 'block')),
      'notes.txt': { text: rule('txt') },
      '.hidden.md': md('H', rule('hidden')),
      'README.md': md('R', rule('readme')),
      'sub': { dir: true },
      'link.md': { link: true, text: md('L', rule('link')).text },
    },
  });
  const set = loadPolicies({ dirs: ['/p'], fs });
  assert.deepEqual(set.rules.map((r) => r.id), ['good-b']);
  assert.equal(set.broken.length, 1);
  assert.equal(set.broken[0].path, '/p/a.md');
  assert.ok(set.broken[0].errors.some((e) => e.includes('(x)')));
});

test('an id used in two files breaks the later file', () => {
  const fs = fakeFs({ '/dev': { 'z.md': md('Z', rule('same')) }, '/repo': { 'a.md': md('A', rule('same')) } });
  const set = loadPolicies({ dirs: ['/dev', '/repo'], fs });
  // sorted by path: /dev/z.md before /repo/a.md
  assert.deepEqual(set.rules.map((r) => r.path), ['/dev/z.md']);
  assert.equal(set.broken[0].path, '/repo/a.md');
  assert.match(set.broken[0].errors[0], /also used in z\.md/);
});

test('limits: 200 rules in all, 64 KB per file (not read), 500 files', () => {
  const block = (from, n) => `\`\`\`hands-rule\n${JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: `r${from + i}`, then: 'confirm', when: { kind: { eq: 'press' } } })))}\n\`\`\`\n`;
  const fs = fakeFs({ '/p': { 'a.md': md('A', block(0, 150)), 'b.md': md('B', block(150, 60)), 'c.md': md('C', block(300, 50)) } });
  const set = loadPolicies({ dirs: ['/p'], fs });
  assert.equal(set.rules.length, 200);
  assert.deepEqual(set.broken.map((b) => b.path), ['/p/b.md']);
  assert.ok(set.broken[0].errors[0].includes('more than 200 rules in all'));

  const big = fakeFs({ '/p': { 'big.md': { text: `# B\n${'x'.repeat(70 * 1024)}`, mtimeMs: 1 } } });
  const bs = loadPolicies({ dirs: ['/p'], fs: big });
  assert.equal(big.reads, 0, 'an oversized file is never read');
  assert.ok(bs.broken[0].errors[0].includes('over 64 KB'));

  const files = Object.fromEntries(Array.from({ length: 502 }, (_, i) => [`f${String(i).padStart(3, '0')}.md`, md(`F${i}`)]));
  const many = loadPolicies({ dirs: ['/p'], fs: fakeFs({ '/p': files }) });
  assert.equal(many.files, 500);
  assert.deepEqual(many.broken.map((b) => b.path), ['/p/f500.md', '/p/f501.md']);
});

test('needsReload: an edit in place, a new file, a removed file, a folder appearing', () => {
  const tree = { '/p': { '.mtime': 5, 'a.md': md('A', rule('a')) } };
  const fs = fakeFs(tree);
  const dirs = ['/p', '/later'];
  const set = loadPolicies({ dirs, fs });
  assert.equal(needsReload(set, { dirs, fs }), false);
  const reads = fs.reads;
  assert.equal(needsReload(set, { dirs, fs }), false);
  assert.equal(fs.reads, reads, 'needsReload reads no file');

  tree['/p']['a.md'] = { text: tree['/p']['a.md'].text, mtimeMs: 2 }; // written in place: the folder mtime does not move
  assert.equal(needsReload(set, { dirs, fs }), true);
  const s2 = loadPolicies({ dirs, fs });
  assert.equal(needsReload(s2, { dirs, fs }), false);

  tree['/p']['b.md'] = md('B', rule('b'));
  assert.equal(needsReload(s2, { dirs, fs }), true);
  const s3 = loadPolicies({ dirs, fs });
  assert.deepEqual(s3.rules.map((r) => r.id), ['a', 'b']);

  delete tree['/p']['b.md'];
  assert.equal(needsReload(s3, { dirs, fs }), true);

  const s4 = loadPolicies({ dirs, fs });
  tree['/later'] = { 'c.md': md('C', rule('c')) };
  assert.equal(needsReload(s4, { dirs, fs }), true);

  assert.equal(needsReload(null, { dirs, fs }), true);
  assert.equal(needsReload({}, { dirs, fs }), true);
});

test('the digest follows the loaded rules', () => {
  const tree = { '/p': { 'a.md': md('A', rule('a')) } };
  const fs = fakeFs(tree);
  const d1 = loadPolicies({ dirs: ['/p'], fs }).digest;
  assert.equal(loadPolicies({ dirs: ['/p'], fs }).digest, d1);
  tree['/p']['a.md'] = md('A', rule('a', 'block'));
  assert.notEqual(loadPolicies({ dirs: ['/p'], fs }).digest, d1);
});

test('the repo policy folder loads clean (README skipped)', () => {
  const set = loadPolicies({ dirs: [join(handsRoot(), 'knowledge', 'policies')], fs: realFs });
  assert.deepEqual(set.broken, []);
});
