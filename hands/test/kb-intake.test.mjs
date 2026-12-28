// 2026-12-26 (owner: the knowledge base is core): HTML to Markdown, https-only fetch, PDF through
// pdftotext, the intake store and hands-kb add/list/remove, extra folders (an Obsidian vault) and
// wikilinks in the chunker.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { htmlToMarkdown, decodeEntities, fetchPage, httpsUrl, createIntake, pdfMarkdown, slugify, IntakeError, publicAddress, privateAddress, pinnedFetch, URL_KINDS } from '../lib/knowledge/intake.mjs';

/** A stand-in for dns.lookup: public addresses, except the names that point home (no network here). */
const LOCAL_NAMES = { '127.0.0.1.nip.io': ['127.0.0.1'], 'localtest.me': ['127.0.0.1', '::1'], 'mixed.example': ['93.184.216.34', '10.0.0.5'],
  'meta.example': ['169.254.169.254'], 'v6.example': ['::ffff:127.0.0.1'] };
const pub = (host, o, cb) => cb(null, (LOCAL_NAMES[host] ?? ['93.184.216.34']).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
import { indexKb, openKb, extraKbDirs, kbDirsFor, ensureKbIndex, KB_KINDS } from '../lib/knowledge/kb.mjs';
import { chunkFile, stripWikilinks } from '../lib/knowledge/chunk.mjs';
import { validate, wideSettings } from '../lib/settings.mjs';

const BIN = fileURLToPath(new URL('../bin/hands-kb', import.meta.url));
const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'hands-kb-intake-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const hasPdftotext = spawnSync('pdftotext', ['-v'], { stdio: 'ignore' }).error === undefined;

const PAGE = `<!doctype html><html><head><title>Card &amp; Invite Guide</title><style>.x{color:red}</style>
<script>document.write('<p>injected</p>')</script></head>
<body><nav><a href="/">Home</a> <a href="/about">About</a></nav><header>Site header</header>
<h1>Making a <em>card</em></h1>
<p>Open <a href="/polotno?x=1">Polotno</a> and pick a template.<br>Then add text &mdash; quickly &#x2713;.</p>
<ul><li>First <b>step</b></li><li>Second<ul><li>Nested</li></ul></li></ul>
<ol><li>One</li><li>Two</li></ol>
<pre><code>npm run build
echo ok</code></pre>
<table><tr><th>Name</th><th>Price</th></tr><tr><td>Card</td><td>$2</td></tr></table>
<blockquote><p>Quoted text</p></blockquote>
<a href="javascript:alert(1)">bad link</a>
<form><input name=q><button>Search</button></form>
<footer>Copyright footer</footer></body></html>`;

test('htmlToMarkdown: structure kept, scripts, styles, navigation and forms dropped', () => {
  const { title, markdown: md } = htmlToMarkdown(PAGE, { base: 'https://example.com/docs/x' });
  assert.equal(title, 'Card & Invite Guide');
  assert.match(md, /^# Making a _card_$/m);
  assert.match(md, /Open \[Polotno\]\(https:\/\/example\.com\/polotno\?x=1\) and pick a template\.\nThen add text — quickly ✓\./);
  assert.match(md, /^- First \*\*step\*\*\n- Second\n {2}- Nested$/m);
  assert.match(md, /^1\. One\n2\. Two$/m);
  assert.match(md, /```\nnpm run build\necho ok\n```/);
  assert.match(md, /^Name \| Price\nCard \| \$2$/m);
  assert.match(md, /^> Quoted text$/m);
  assert.match(md, /^bad link$/m, 'a javascript: link keeps its words, never its address');
  for (const gone of ['color:red', 'injected', 'Home', 'Site header', 'Search', 'Copyright', 'javascript']) assert.ok(!md.includes(gone), gone);
});

test('htmlToMarkdown: <main> or <article> is the content when the page has one; no title falls back to the first heading', () => {
  const body = 'Real content here. '.repeat(20);
  const html = `<body><div>Sidebar junk</div><article><header><h1>The article</h1></header><p>${body}</p></article><div>More junk</div></body>`;
  const { title, markdown } = htmlToMarkdown(html);
  assert.equal(title, 'The article');
  assert.match(markdown, /^# The article/);
  assert.ok(!markdown.includes('junk'));
  // a short <main> (a skip link) does not hide the page
  const r = htmlToMarkdown('<main>x</main><p>Everything else</p>');
  assert.match(r.markdown, /Everything else/);
  assert.equal(decodeEntities('&lt;b&gt; &#0; &bogus; &#128512;'), '<b>   &bogus; 😀');
});

function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    const r = routes[url];
    if (!r) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const headers = new Headers(r.headers ?? { 'content-type': 'text/html; charset=utf-8' });
    return new Response(r.status >= 300 && r.status < 400 ? null : r.body ?? '', { status: r.status ?? 200, headers });
  };
  f.calls = calls;
  return f;
}

test('fetchPage: https only, redirects only to https, size cap, private hosts refused', async () => {
  const code = async (p) => {
    try {
      await p;
      return 'ok';
    } catch (e) {
      assert.ok(e instanceof IntakeError, e?.message);
      return e.code;
    }
  };
  assert.equal(await code(fetchPage('http://example.com/')), 'NOT_HTTPS');
  assert.equal(await code(fetchPage('ftp://example.com/')), 'NOT_HTTPS');
  assert.equal(await code(fetchPage('https://user:pw@example.com/')), 'BAD_URL');
  for (const h of ['https://localhost/', 'https://127.0.0.1/', 'https://192.168.1.1/', 'https://10.0.0.5/', 'https://[::1]/', 'https://router.lan/']) {
    assert.equal(await code(fetchPage(h)), 'PRIVATE_HOST', h);
  }
  const f = fakeFetch({
    'https://a.example/': { status: 301, headers: { location: '/b' } },
    'https://a.example/b': { status: 302, headers: { location: 'https://c.example/page' } },
    'https://c.example/page': { body: '<title>C</title><p>hello</p>' },
    'https://d.example/': { status: 301, headers: { location: 'http://d.example/plain' } },
    'https://e.example/': { body: 'x'.repeat(2000) },
    'https://f.example/': { body: 'PNG', headers: { 'content-type': 'image/png' } },
    'https://g.example/': { status: 404, body: 'nope' },
    'https://loop.example/': { status: 301, headers: { location: 'https://loop.example/' } },
  });
  const page = await fetchPage('https://a.example/', { fetch: f, lookup: pub });
  assert.equal(page.url, 'https://c.example/page');
  assert.match(page.text, /hello/);
  assert.ok(f.calls.every((c) => c.init.redirect === 'manual'), 'redirects are never followed by fetch itself');
  assert.equal(await code(fetchPage('https://d.example/', { fetch: f, lookup: pub })), 'NOT_HTTPS');
  assert.equal(await code(fetchPage('https://e.example/', { fetch: f, lookup: pub, max: 1000 })), 'TOO_LARGE');
  assert.equal(await code(fetchPage('https://f.example/', { fetch: f, lookup: pub })), 'UNSUPPORTED_TYPE');
  assert.equal(await code(fetchPage('https://g.example/', { fetch: f, lookup: pub })), 'HTTP_ERROR');
  assert.equal(await code(fetchPage('https://loop.example/', { fetch: f, lookup: pub })), 'TOO_MANY_REDIRECTS');
  assert.equal(await code(fetchPage('https://nowhere.example/', { fetch: f, lookup: pub })), 'FETCH_FAILED');
  assert.equal(httpsUrl('https://Example.com/x').hostname, 'example.com');
});

test('intake: addUrl keeps Markdown with front matter; list and remove; slugs never collide', async (t) => {
  const root = join(tmp(t), 'kb');
  const clock = { now: () => Date.parse('2026-12-26T10:00:00Z') };
  const intake = createIntake({ root, clock });
  const f = fakeFetch({ 'https://example.com/guide': { body: PAGE } });
  const a = await intake.addUrl('https://example.com/guide', { fetch: f, lookup: pub, kind: 'reference' });
  assert.equal(a.slug, 'card-invite-guide');
  assert.equal(a.kind, 'reference');
  const text = readFileSync(join(root, 'references', 'card-invite-guide.md'), 'utf8');
  assert.match(text, /^---\ntitle: "Card & Invite Guide"\nsource: "https:\/\/example\.com\/guide"\nfetched: 2026-12-26T10:00:00\.000Z\n---\n\n# Making a _card_/);
  assert.equal((statSync(join(root, 'references', 'card-invite-guide.md')).mode & 0o777), 0o600);
  const b = await intake.addUrl('https://example.com/guide', { fetch: f, lookup: pub });
  assert.equal(b.slug, 'card-invite-guide-2');
  assert.equal(b.kind, 'note');
  assert.deepEqual(intake.list().map((x) => [x.slug, x.kind, x.source]), [
    ['card-invite-guide', 'reference', 'https://example.com/guide'], ['card-invite-guide-2', 'note', 'https://example.com/guide']]);
  // the chunker reads the JSON-quoted title back
  assert.equal(chunkFile(text, { ext: '.md' })[0].title, 'Card & Invite Guide');
  assert.equal(intake.remove('card-invite-guide').slug, 'card-invite-guide');
  assert.ok(!existsSync(join(root, 'references', 'card-invite-guide.md')));
  assert.deepEqual(intake.list().map((x) => x.slug), ['card-invite-guide-2']);
  assert.throws(() => intake.remove('card-invite-guide'), (e) => e.code === 'NOT_FOUND');
  assert.throws(() => intake.remove('../x'), (e) => e.code === 'BAD_SLUG');
  await assert.rejects(intake.addUrl('https://example.com/guide', { fetch: f, lookup: pub, kind: 'odoo' }), (e) => e.code === 'BAD_KIND');
  // review #7: a page is never a policy or procedure (a cited policy title labels Allow cards)
  for (const kind of ['policy', 'procedure']) {
    await assert.rejects(intake.addUrl('https://example.com/guide', { fetch: f, lookup: pub, kind }), (e) => e.code === 'BAD_KIND', kind);
  }
  assert.deepEqual([...URL_KINDS], ['note', 'reference']);
  assert.equal(slugify('  Ça va? Über / Straße!  '), 'ca-va-uber-stra-e');
  assert.equal(slugify('!!!'), 'item');
});

test('intake: addFile copies .md (front matter added when missing), .txt and .rst; refuses other types', async (t) => {
  const d = tmp(t);
  const root = join(d, 'kb');
  const intake = createIntake({ root });
  writeFileSync(join(d, 'plain.md'), '# Brand colours\n\nNavy and gold.\n');
  writeFileSync(join(d, 'own.md'), '---\ntitle: Own title\n---\n\nBody.\n');
  writeFileSync(join(d, 'list.txt'), 'Supplier list\n\nAcme, Widgets Ltd.\n');
  writeFileSync(join(d, 'doc.rst'), 'Release notes\n=============\n\nAll good.\n');
  writeFileSync(join(d, 'pic.png'), 'PNG');
  const md = await intake.addFile(join(d, 'plain.md'));
  assert.equal(md.title, 'Brand colours');
  assert.match(readFileSync(join(root, 'notes', 'brand-colours.md'), 'utf8'), /^---\ntitle: "Brand colours"\nsource: ".*plain\.md"\nadded: .*\n---\n\n# Brand colours/);
  const own = await intake.addFile(join(d, 'own.md'), { kind: 'procedure' });
  assert.equal(readFileSync(join(root, 'procedures', `${own.slug}.md`), 'utf8'), '---\ntitle: Own title\n---\n\nBody.\n');
  const txt = await intake.addFile(join(d, 'list.txt'));
  assert.ok(existsSync(join(root, 'notes', 'supplier-list.txt')));
  assert.equal(txt.title, 'Supplier list');
  const rst = await intake.addFile(join(d, 'doc.rst'));
  assert.ok(existsSync(join(root, 'notes', `${rst.slug}.rst`)));
  await assert.rejects(intake.addFile(join(d, 'pic.png')), (e) => e.code === 'UNSUPPORTED_TYPE');
  await assert.rejects(intake.addFile(join(d, 'none.md')), (e) => e.code === 'NOT_FOUND');
  await assert.rejects(intake.addFile(d), (e) => e.code === 'NOT_A_FILE');
  // they index
  const db = join(d, 'kb.sqlite');
  await indexKb({ dirs: [{ dir: join(root, 'notes'), kind: 'note' }, { dir: join(root, 'procedures'), kind: 'procedure' }], path: db });
  const kb = openKb({ path: db });
  t.after(() => kb.close());
  assert.equal(kb.search('navy gold')[0].kind, 'note');
  assert.equal(kb.search('acme widgets', { kind: 'note' })[0].title, 'Supplier list');
});

/** A one-page PDF with `lines` of text (Helvetica), valid enough for poppler. */
function tinyPdf(lines) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const stream = `BT /F1 14 Tf 72 720 Td ${lines.map((l, i) => `${i ? '0 -20 Td ' : ''}(${esc(l)}) Tj`).join(' ')} ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

test('intake: a PDF goes through pdftotext -layout; title from its first line', { skip: !hasPdftotext && 'pdftotext is not installed' }, async (t) => {
  const d = tmp(t);
  const pdf = join(d, 'staff-handbook.pdf');
  writeFileSync(pdf, tinyPdf(['Staff Handbook 2027', 'Holidays are booked two weeks ahead.', '# not a heading']));
  const intake = createIntake({ root: join(d, 'kb') });
  const it = await intake.addFile(pdf, { kind: 'reference' });
  assert.equal(it.title, 'Staff Handbook 2027');
  assert.equal(it.source, pdf);
  const text = readFileSync(join(d, 'kb', 'references', `${it.slug}.md`), 'utf8');
  assert.match(text, /^---\ntitle: "Staff Handbook 2027"\nsource: ".*staff-handbook\.pdf"\nadded: /);
  assert.match(text, /Holidays are booked two weeks ahead\./);
  assert.match(text, /\\# not a heading/, 'a line that looks like markup is escaped');
  // a file that is not a PDF fails cleanly
  writeFileSync(join(d, 'broken.pdf'), 'not a pdf');
  await assert.rejects(intake.addFile(join(d, 'broken.pdf')), (e) => e.code === 'PDF_FAILED' || e.code === 'EMPTY');
});

test('pdf: pdftotext missing is its own error; pdfMarkdown tidies page breaks', async (t) => {
  const d = tmp(t);
  writeFileSync(join(d, 'x.pdf'), '%PDF-1.4');
  const execFile = (cmd, args, o, cb) => cb(Object.assign(new Error('spawn pdftotext ENOENT'), { code: 'ENOENT' }));
  await assert.rejects(createIntake({ root: join(d, 'kb') }).addFile(join(d, 'x.pdf'), { execFile }), (e) => e.code === 'PDFTOTEXT_MISSING');
  assert.equal(pdfMarkdown('Title   \n\n\n\nBody\fPage two\n> quote'), 'Title\n\nBody\n\nPage two\n\\> quote');
});

test('hands-kb CLI: add-file, list, remove with --json, and the index follows', (t) => {
  const d = tmp(t);
  const env = { ...process.env, HOME: join(d, 'home'), XDG_DATA_HOME: join(d, 'data'), MASLOW_HANDS_STATE_DIR: join(d, 'state') };
  mkdirSync(env.HOME);
  writeFileSync(join(d, 'card.md'), '# Card guide\n\nUse [[Polotno|the Polotno editor]] for greeting cards.\n');
  const run = (...args) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8' });
    return { status: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout.trim().split('\n').pop()) : null };
  };
  const add = run('add-file', join(d, 'card.md'), '--json');
  assert.equal(add.status, 0);
  assert.equal(add.out.ok, true);
  assert.equal(add.out.items[0].slug, 'card-guide');
  assert.equal(add.out.index.ok, true);
  const q = run('query', 'polotno', '--json');
  assert.equal(q.out.hits[0].kind, 'note');
  assert.match(q.out.hits[0].snippet, /the Polotno editor/);
  assert.deepEqual(run('list', '--json').out.items.map((x) => x.slug), ['card-guide']);
  const http = run('add-url', 'http://example.com/', '--json');
  assert.equal(http.status, 1);
  assert.deepEqual(http.out.error.code, 'NOT_HTTPS');
  assert.equal(run('remove', 'card-guide', '--json').out.removed, 'card-guide');
  assert.equal(run('remove', 'card-guide', '--json').out.error.code, 'NOT_FOUND');
  assert.equal(run('query', 'polotno', '--json').out.hits.length, 0);
  assert.equal(run('add-file', '--json').status, 2);
  assert.equal(run('add-url', 'https://a.example/', '--kind', 'odoo').status, 2);
});

test('settings: knowledge.extraDirs is a list of absolute folders', () => {
  const base = { enabled: true, mode: 'guide', allowedSites: [], provider: { name: 'gemini' }, killSwitch: { engaged: false }, revision: 1 };
  const errs = (kb) => (validate({ ...base, knowledge: kb }, { dev: true }).errors ?? []).filter((e) => e.startsWith('knowledge'));
  assert.deepEqual(errs({ enabled: true, extraDirs: ['/home/u/Vault'] }), []);
  assert.ok(errs({ extraDirs: 'x' }).length);
  assert.ok(errs({ extraDirs: ['relative/dir'] }).length);
  assert.ok(errs({ extraDirs: ['/a', '/a'] }).length);
  assert.ok(errs({ extraDirs: Array.from({ length: 9 }, (_, i) => `/d${i}`) }).length);
  assert.ok(errs({ other: 1 }).length);
  assert.deepEqual(wideSettings({ knowledge: { extraDirs: ['/v'] } }).knowledge, { enabled: true, extraDirs: ['/v'] });
  assert.deepEqual(wideSettings({}).knowledge, { enabled: true, extraDirs: [] });
});

test('extra folders: a vault through a symlink is resolved once, .obsidian skipped, notes found; secret and home refused', async (t) => {
  const d = tmp(t);
  const home = join(d, 'home');
  const vault = join(d, 'real-vault');
  mkdirSync(join(vault, '.obsidian'), { recursive: true });
  mkdirSync(join(vault, 'Projects'), { recursive: true });
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(vault, '.obsidian', 'workspace.md'), '# Workspace\n\nzebra layout\n');
  writeFileSync(join(vault, 'Projects', 'Cards.md'), '# Cards\n\nFor a birthday card use [[Polotno]] and the [[Brand kit#Colours|brand colours]].\n');
  writeFileSync(join(home, '.ssh', 'notes.md'), '# secret\n\nzebra key\n');
  symlinkSync(vault, join(home, 'Vault'));
  const env = { HOME: home };
  const settings = { knowledge: { extraDirs: [join(home, 'Vault'), join(home, '.ssh'), home, '/', 'relative', join(d, 'missing'), join(home, 'Vault')] } };
  const extra = extraKbDirs(settings, { env });
  assert.deepEqual(extra, [{ dir: vault, kind: 'note', label: 'extra/real-vault' }]);
  const all = kbDirsFor({ env, settings });
  assert.equal(all.length, 7 + 1);
  const db = join(d, 'kb.sqlite');
  const r = await indexKb({ dirs: extra, path: db });
  assert.equal(r.files, 1);
  const kb = openKb({ path: db });
  t.after(() => kb.close());
  const hit = kb.search('birthday card')[0];
  assert.equal(hit.kind, 'note');
  assert.match(hit.snippet, /use Polotno and the brand colours/);
  assert.equal(kb.search('zebra').length, 0, '.obsidian and ~/.ssh are never indexed');
  assert.ok(KB_KINDS.includes('note') && KB_KINDS.includes('reference'));
});

test('chunker: wikilinks read as their text', () => {
  assert.equal(stripWikilinks('See [[Note]], [[Note|alias]], [[Page#Part]], [[#Local]] and ![[pic.png]] ![[Other note]].'),
    'See Note, alias, Page Part, Local and  Other note.');
  assert.equal(stripWikilinks('[[a#^block|]]'), 'a block');
  const c = chunkFile('# [[Home]] page\n\nGo to [[Projects/Cards|cards]].\n', { ext: '.md' });
  assert.equal(c[0].title, 'Home page');
  assert.equal(c[0].body, 'Go to cards.');
});

test('ensureKbIndex: one background build, only when the index is missing', (t) => {
  const d = tmp(t);
  const calls = [];
  const spawn = (cmd, args, o) => {
    calls.push({ cmd, args, o });
    return { on() {}, unref() {} };
  };
  const path = join(d, 'kb.sqlite');
  assert.equal(ensureKbIndex({ path, spawn, env: { HOME: d } }), true);
  assert.equal(ensureKbIndex({ path, spawn, env: { HOME: d } }), false, 'one at a time');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'nice');
  assert.deepEqual(calls[0].args.slice(0, 2), ['-n', '19']);
  assert.match(calls[0].args[3], /bin\/hands-kb$/);
  assert.deepEqual(calls[0].args.slice(4), ['index', '--db', path]);
  writeFileSync(join(d, 'built.sqlite'), '');
  assert.equal(ensureKbIndex({ path: join(d, 'built.sqlite'), spawn }), false);
});

test('fetchPage: a name that resolves to a private or loopback address is refused, before any fetch', async () => {
  const f = () => assert.fail('fetched');
  const code = (p) => p.then(() => 'ok', (e) => e.code);
  for (const h of ['127.0.0.1.nip.io', 'localtest.me', 'mixed.example', 'meta.example', 'v6.example']) {
    assert.equal(await code(fetchPage(`https://${h}/`, { fetch: f, lookup: pub })), 'PRIVATE_HOST', h);
  }
  // a redirect to such a name is refused at that hop
  const calls = [];
  const g = async (url) => {
    calls.push(url);
    return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1.nip.io/admin' } });
  };
  assert.equal(await code(fetchPage('https://ok.example/', { fetch: g, lookup: pub })), 'PRIVATE_HOST');
  assert.deepEqual(calls, ['https://ok.example/']);
  assert.equal(await code(publicAddress('nowhere.example', { lookup: (h, o, cb) => cb(Object.assign(new Error('x'), { code: 'ENOTFOUND' })) })), 'FETCH_FAILED');
  for (const a of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.16.0.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1', 'ff02::1', 'not-an-ip']) {
    assert.equal(privateAddress(a), true, a);
  }
  for (const a of ['93.184.216.34', '8.8.8.8', '2606:4700::1111']) assert.equal(privateAddress(a), false, a);
});

test('pinnedFetch: the connection goes through the checked lookup (a name that turns private fails at connect)', async () => {
  // the lookup answers public for the check and loopback afterwards: the connect-time check refuses it
  let n = 0;
  const rebinding = (host, o, cb) => cb(null, [{ address: n++ === 0 ? '93.184.216.34' : '127.0.0.1', family: 4 }]);
  await assert.rejects(fetchPage('https://rebind.example/', { lookup: rebinding, timeoutMs: 5000 }), (e) => e.code === 'PRIVATE_HOST');
  await assert.rejects(pinnedFetch('https://localtest.me/', { lookup: pub }), (e) => e.code === 'PRIVATE_HOST');
});

test('intake: addFile refuses a symlink and anything in a secret folder or the Hands state', async (t) => {
  const d = mkdtempSync(join(tmpdir(), 'hands-intake-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const env = { HOME: d, MASLOW_HANDS_STATE_DIR: join(d, 'state') };
  const intake = createIntake({ env, root: join(d, 'kb') });
  writeFileSync(join(d, 'real.md'), '# Real\n\nText.');
  symlinkSync(join(d, 'real.md'), join(d, 'link.md'));
  await assert.rejects(intake.addFile(join(d, 'link.md')), (e) => e.code === 'SYMLINK');
  mkdirSync(join(d, '.ssh'));
  writeFileSync(join(d, '.ssh', 'notes.md'), '# not for the index');
  await assert.rejects(intake.addFile(join(d, '.ssh', 'notes.md')), (e) => e.code === 'SECRET_PATH');
  // a folder link into a secret place: the file itself is no link, its real path is the secret one
  symlinkSync(join(d, '.ssh'), join(d, 'innocent'));
  await assert.rejects(intake.addFile(join(d, 'innocent', 'notes.md')), (e) => e.code === 'SECRET_PATH');
  mkdirSync(join(d, 'state'));
  writeFileSync(join(d, 'state', 'prefs.md'), '# x');
  await assert.rejects(intake.addFile(join(d, 'state', 'prefs.md')), (e) => e.code === 'SECRET_PATH');
  assert.equal((await intake.addFile(join(d, 'real.md'))).title, 'Real');
});
