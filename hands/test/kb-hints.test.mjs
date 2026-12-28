// Lane D: app hints (config/apps.json hints + config/desktop-apps.json).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { loadDesktopApps, validDesktopApps, hintsFor, HINTS_MAX, LABEL_MAX } from '../lib/knowledge/hints.mjs';
import { configPath } from '../lib/paths.mjs';

const apps = {
  'http://127.0.0.1:8765': { label: 'Hands test pages (mock ERP)', hints: 'Odoo-like. Lists open records on click.', erp: true },
  'https://erp.infinitegrp.com': { label: 'Infinite ERP', erp: true },
};

test('the shipped desktop-apps.json is valid and every entry survives validation', () => {
  const raw = JSON.parse(readFileSync(configPath('desktop-apps.json'), 'utf8'));
  const real = Object.keys(raw).filter((k) => !k.startsWith('_'));
  const loaded = loadDesktopApps();
  assert.deepEqual(Object.keys(loaded).sort(), real.sort());
  for (const [k, v] of Object.entries(loaded)) {
    assert.ok(v.label && v.label.length <= LABEL_MAX, k);
    assert.ok(v.hints && v.hints.length <= HINTS_MAX, k);
    assert.equal(v.hints, raw[k].hints, `${k} hints are not cut`);
  }
  for (const k of ['web:https://www.canva.com', 'web:https://miro.com', 'web:https://www.tldraw.com', 'web:https://excalidraw.com', 'libreoffice-writer']) {
    assert.ok(loaded[k], k);
  }
});

test('hintsFor: web origin from apps.json first, then desktop-apps web: keys, then the host', () => {
  const desktopApps = validDesktopApps({
    'web:https://www.canva.com': { label: 'Canva', hints: 'Use the side panel.' },
    'web:http://127.0.0.1:8765': { label: 'shadowed', hints: 'shadowed' },
  });
  assert.deepEqual(hintsFor({ origin: 'http://127.0.0.1:8765' }, { apps, desktopApps }), { label: 'Hands test pages (mock ERP)', hints: 'Odoo-like. Lists open records on click.' });
  assert.deepEqual(hintsFor({ origin: 'https://erp.infinitegrp.com' }, { apps, desktopApps }), { label: 'Infinite ERP', hints: '' });
  assert.deepEqual(hintsFor({ origin: 'https://www.canva.com', cls: 'google-chrome' }, { apps, desktopApps }), { label: 'Canva', hints: 'Use the side panel.' });
  assert.deepEqual(hintsFor({ origin: 'https://unknown.example:8443' }, { apps, desktopApps }), { label: 'unknown.example:8443', hints: '' });
});

test('hintsFor: native class exact, case-insensitive, prefix (longest wins), fallback to the class', () => {
  const desktopApps = validDesktopApps({
    'libreoffice-writer': { label: 'Writer', hints: 'Type in the page.' },
    'chrome-*': { label: 'Chrome app', hints: 'generic' },
    'chrome-excalidraw.com__*': { label: 'Excalidraw', hints: 'Whiteboard.' },
    Pinta: { label: 'Pinta', hints: 'Paint.' },
  });
  assert.equal(hintsFor({ cls: 'libreoffice-writer' }, { desktopApps }).label, 'Writer');
  assert.equal(hintsFor({ cls: 'pinta' }, { desktopApps }).label, 'Pinta');
  assert.equal(hintsFor({ cls: 'chrome-excalidraw.com__-Default' }, { desktopApps }).label, 'Excalidraw');
  assert.equal(hintsFor({ cls: 'chrome-claude.ai__x-Default' }, { desktopApps }).label, 'Chrome app');
  assert.deepEqual(hintsFor({ cls: 'org.example.Thing' }, { desktopApps }), { label: 'Thing', hints: '' });
  // a reverse-DNS class reads as its last part, so cards say "Click in Claude?"
  assert.equal(hintsFor({ cls: 'com.anthropic.Claude' }, { desktopApps }).label, 'Claude');
  assert.deepEqual(hintsFor({}, { desktopApps }), { label: '', hints: '' });
  assert.deepEqual(hintsFor({ cls: 'web:https://www.canva.com' }, { desktopApps: { 'web:https://www.canva.com': { label: 'C', hints: 'h' } } }),
    { label: 'web:www.canva.com', hints: '' }, 'a web: key never matches as a class (the label is the safeText\'d class)');
});

test('validation and caps: bad keys and shapes dropped; text cleaned and capped; broken files give {}', () => {
  const v = validDesktopApps({
    _about: { label: 'x' },
    'bad key with $': { label: 'x' },
    'web:javascript:alert(1)': { label: 'x' },
    arr: [],
    num: { label: 5 },
    ok: { label: `A‮${'b'.repeat(80)}`, hints: `line\nbreak ${'h'.repeat(900)} https://evil.example/path?q=1` },
  });
  assert.deepEqual(Object.keys(v), ['ok']);
  assert.ok(v.ok.label.length <= LABEL_MAX && !v.ok.label.includes('‮'));
  assert.ok(v.ok.hints.length <= HINTS_MAX && !v.ok.hints.includes('\n'));
  assert.deepEqual(validDesktopApps(null), {});
  assert.deepEqual(validDesktopApps([]), {});
  assert.deepEqual(loadDesktopApps({ fs: { readFileSync: () => '{broken' } }), {});
  assert.deepEqual(loadDesktopApps({ fs: { readFileSync: () => { throw new Error('ENOENT'); } } }), {});
  const long = hintsFor({ origin: 'https://a.example' }, { apps: { 'https://a.example': { label: 'A', hints: 'z'.repeat(5000) } } });
  assert.ok(long.hints.length <= HINTS_MAX);
});
