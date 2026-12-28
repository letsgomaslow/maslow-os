import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  REACH_DECLS, REACH_PROMPT_LINES, MAX_TYPE_CHARS_MULTI, WAIT_MAX_S, WAIT_RUN_MAX_S, SITE_NOT_ALLOWED, WAITED_TOO_LONG,
  parseOpenSite, parseWait, parseTypeText, typeAllowsNewlines, createWaitBudget, siteNamesLine,
} from '../lib/agent/reach-tools.mjs';

const SITES = [
  { origin: 'http://127.0.0.1:8765', label: 'Hands test pages (mock ERP)' },
  { origin: 'https://www.canva.com', label: 'Canva' },
  { origin: 'https://mail.google.com', label: 'Gmail' },
];

test('declarations: plain JSON Schema, no unions; type allows the multi-line length', () => {
  assert.deepEqual(REACH_DECLS.map((d) => d.name), ['open_site', 'wait', 'type']);
  for (const d of REACH_DECLS) {
    assert.equal(d.parameters.type, 'object');
    assert.ok(d.parameters.required.includes('say'));
    assert.ok(!JSON.stringify(d).includes('anyOf'));
  }
  assert.equal(MAX_TYPE_CHARS_MULTI, 4000);
  assert.equal(WAIT_MAX_S, 30);
  assert.equal(WAIT_RUN_MAX_S, 120);
  assert.ok(REACH_PROMPT_LINES[0].includes('open_site'));
  assert.ok(!REACH_PROMPT_LINES.join(' ').includes('cannot type web addresses'));
  // R1-F6: the page text marker reaches the brain fenced (‹page_text›), so the prompt never names it as a tag.
  assert.ok(!REACH_PROMPT_LINES.join(' ').includes('<page_text>'));
  assert.ok(REACH_PROMPT_LINES.some((l) => l.includes('marked page_text') && l.includes('<page_content>')));
  assert.equal(siteNamesLine(SITES), '- Allowed sites for open_site: "Hands test pages (mock ERP)", "Canva", "Gmail".');
  assert.equal(siteNamesLine([]), '');
});

test('open_site: by label (any case) or by a URL on the list', () => {
  assert.deepEqual(parseOpenSite({ site: 'canva' }, { allowedSites: SITES }), { kind: 'open_site', url: 'https://www.canva.com/', label: 'Canva' });
  assert.deepEqual(parseOpenSite({ site: '  GMAIL ' }, { allowedSites: SITES }), { kind: 'open_site', url: 'https://mail.google.com/', label: 'Gmail' });
  assert.deepEqual(parseOpenSite({ site: 'https://www.canva.com/design/abc#frag' }, { allowedSites: SITES }),
    { kind: 'open_site', url: 'https://www.canva.com/design/abc', label: 'Canva' });
  assert.equal(parseOpenSite({ site: 'http://127.0.0.1:8765/odoo' }, { allowedSites: SITES }).url, 'http://127.0.0.1:8765/odoo');
});

test('open_site: anything off the list is refused in code (SITE_NOT_ALLOWED)', () => {
  for (const site of ['https://evil.example/', 'https://canva.com/', 'http://www.canva.com/', 'https://user:pw@www.canva.com/',
    'javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings', 'Evil', 'www.canva.com']) {
    const r = parseOpenSite({ site }, { allowedSites: SITES });
    assert.equal(r.code, SITE_NOT_ALLOWED, site);
    assert.equal(r.url, undefined);
  }
  assert.equal(parseOpenSite({}, { allowedSites: SITES }).code, 'INVALID_REQUEST');
  assert.equal(parseOpenSite({ site: 'Canva' }, {}).code, SITE_NOT_ALLOWED, 'no list, no site');
  // a list entry that breaks the floor is never used, whatever its label
  const bad = [{ origin: 'http://example.com', label: 'Plain http' }, { origin: 'http://127.0.0.1:9222', label: 'CDP' }];
  assert.equal(parseOpenSite({ site: 'Plain http' }, { allowedSites: bad }).code, SITE_NOT_ALLOWED);
  assert.equal(parseOpenSite({ site: 'CDP' }, { allowedSites: bad, cdpPort: 9222 }).code, SITE_NOT_ALLOWED);
});

test('wait: seconds 1..30, until idle or text, text alone means text', () => {
  assert.deepEqual(parseWait({ seconds: 5 }), { kind: 'wait', seconds: 5, until: null, text: null });
  assert.deepEqual(parseWait({ seconds: '10', until: 'idle' }), { kind: 'wait', seconds: 10, until: 'idle', text: null });
  assert.deepEqual(parseWait({ seconds: 30, text: 'Export ready' }), { kind: 'wait', seconds: 30, until: 'text', text: 'Export ready' });
  assert.deepEqual(parseWait({ seconds: 3, until: 'idle', text: 'ignored' }), { kind: 'wait', seconds: 3, until: 'idle', text: null });
  for (const bad of [{}, { seconds: 0 }, { seconds: 31 }, { seconds: 2.5 }, { seconds: 2, until: 'forever' }, { seconds: 2, until: 'text' }]) {
    assert.ok(parseWait(bad).refuse, JSON.stringify(bad));
  }
  assert.ok(parseWait(null).refuse);
});

test('wait budget: 120 s per run in total, then "Waited too long"', () => {
  const b = createWaitBudget();
  assert.equal(b.take(30), 30);
  assert.equal(b.take(30), 30);
  assert.equal(b.take(30), 30);
  assert.equal(b.take(25), 25);
  assert.equal(b.take(30), 5, 'only what is left');
  assert.equal(b.take(1), 0);
  assert.equal(b.used(), 120);
  assert.equal(b.left(), 0);
  assert.match(WAITED_TOO_LONG, /^Waited too long/);
});

test('multi-line typing: only into a multi-line field; one-line fields refuse line breaks', () => {
  assert.equal(typeAllowsNewlines([5, 'textbox', 'Body', { multiline: true }]), true);
  assert.equal(typeAllowsNewlines([5, 'textbox', 'Name', {}], { attrs: { tag: 'input' } }), false);
  assert.equal(typeAllowsNewlines([5, 'textbox', 'Note', {}], { attrs: { tag: 'textarea' } }), true);
  assert.equal(typeAllowsNewlines({ state: {}, attrs: { tag: 'div', editable: true } }), true);
  assert.equal(typeAllowsNewlines({ state: { multiline: true, disabled: true } }), false);
  assert.equal(typeAllowsNewlines(null), false);

  assert.deepEqual(parseTypeText('Hi,\r\nthanks\rBest', { multiline: true }), { text: 'Hi,\nthanks\nBest' });
  assert.deepEqual(parseTypeText('a\nb', { multiline: false }), { refuse: 'That field takes one line.', code: 'INVALID_REQUEST' });
  assert.deepEqual(parseTypeText('tab\there\u0000', {}), { text: 'tab here' });
  assert.deepEqual(parseTypeText('x'.repeat(4000) + '\n', { multiline: true }).refuse, 'text must be at most 4000 characters');
  assert.ok(parseTypeText('x'.repeat(501), {}).refuse);
  assert.ok(parseTypeText('\n\n', { multiline: true }).refuse);
  assert.ok(parseTypeText('', {}).refuse);
  assert.deepEqual(parseTypeText('line sep', { multiline: true }), { text: 'line\nsep' });
});
