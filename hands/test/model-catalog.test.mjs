// Owner 2026-12-26: config/model-catalog.json, per connected platform, tagged from the evals.
// hub/hands.py load_model_catalog reads the same file (test_hands.py test_catalog_*): rows keep
// {id, label, tags[], tested}; recommended and eval are additions it ignores.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { validate, defaults, defaultBrains } from '../lib/settings.mjs';
import { CLAUDE_CODE_MODELS, CODEX_MODELS } from '../lib/protocol.mjs';

const read = (name) => JSON.parse(readFileSync(new URL(`../config/${name}`, import.meta.url), 'utf8'));
const CATALOG = read('model-catalog.json');
// config/evals-summary.json is development data: maslow-hands does not ship it (Hub carries its own
// copy for "Why these models", maslow-hub config/), so the eval check runs only where the file is.
const EVALS_URL = new URL('../config/evals-summary.json', import.meta.url);
const EVALS = existsSync(EVALS_URL) ? read('evals-summary.json') : null;
const HUB_TAGS = ['fast', 'cheap', 'smart', 'vision']; // hub/hands.py CATALOG_TAGS
const PASS_RE = /^\d{1,2}\/\d{1,2}$/;

test('catalog: the existing shape, plus claude-code and codex with no key account', () => {
  assert.equal(CATALOG.version, 1);
  assert.deepEqual(Object.keys(CATALOG.platforms), ['openrouter', 'claude-code', 'codex']);
  assert.equal(CATALOG.platforms.openrouter.account, 'openrouter');
  assert.equal(CATALOG.platforms.openrouter.default, 'anthropic/claude-haiku-5.5', "a kiosk's default is unchanged");
  for (const name of ['claude-code', 'codex']) assert.equal(CATALOG.platforms[name].account, null, name);
  for (const [name, p] of Object.entries(CATALOG.platforms)) {
    assert.ok(Array.isArray(p.models) && p.models.length, name);
    const ids = p.models.map((m) => m.id);
    assert.equal(new Set(ids).size, ids.length, `${name}: no duplicate rows`);
    assert.ok(ids.includes(p.default), `${name}: default is a row`);
    for (const m of p.models) {
      assert.equal(typeof m.label, 'string', m.id);
      assert.ok(Array.isArray(m.tags) && m.tags.every((t) => HUB_TAGS.includes(t)), `${m.id}: tags Hub knows`);
      assert.equal(typeof m.tested, 'boolean', m.id);
      if (m.recommended !== undefined) assert.ok(['default', 'backup'].includes(m.recommended), m.id);
      if (m.eval !== undefined) {
        assert.ok(m.tested, `${m.id}: an evaluated row is tested`);
        assert.match(m.eval.desktop, PASS_RE, m.id);
        if (m.eval.web !== undefined) assert.match(m.eval.web, PASS_RE, m.id);
        assert.ok(Number.isFinite(m.eval.s_per_action) && m.eval.s_per_action > 0, m.id);
        assert.equal(typeof m.eval.note, 'string', m.id);
      }
    }
  }
});

test('catalog: every row is a model id settings accept for that brain', () => {
  const base = defaults({ packaged: false, profile: 'desktop' });
  for (const [name, p] of Object.entries(CATALOG.platforms)) {
    for (const m of [...p.models.map((r) => r.id), ...(p.aliases ?? [])]) {
      const provider = name === 'openrouter' ? { name, model: m, dataTier: 'paid' } : { name, model: m };
      const v = validate({ ...base, provider });
      assert.equal(v.ok, true, `${name} ${m}: ${v.errors?.join('; ')}`);
    }
  }
  const cc = CATALOG.platforms['claude-code'];
  assert.deepEqual([...cc.models.map((m) => m.id), ...cc.aliases].sort(), [...CLAUDE_CODE_MODELS].sort());
  assert.deepEqual(CATALOG.platforms.codex.models.map((m) => m.id).sort(), [...CODEX_MODELS].sort());
});

test('catalog: recommended rows are the desktop defaults (Sonnet 5.6 on the plan, Terra as backup)', () => {
  const rec = (name, r) => CATALOG.platforms[name].models.filter((m) => m.recommended === r).map((m) => m.id);
  const brains = defaultBrains('desktop');
  assert.deepEqual(rec('claude-code', 'default'), [brains.provider.model]);
  assert.equal(CATALOG.platforms['claude-code'].default, brains.provider.model);
  assert.deepEqual(rec('openrouter', 'backup'), [brains.backupProvider.model]);
  assert.equal(CATALOG.platforms.openrouter.backup, brains.backupProvider.model);
  assert.deepEqual(rec('codex', 'default'), []);
  const haiku = CATALOG.platforms.openrouter.models.find((m) => m.id === 'anthropic/claude-haiku-5.5');
  assert.equal(haiku.eval.note, 'chat only, 2/12 driving the screen');
  assert.equal(haiku.eval.desktop, '2/12');
});

test('catalog eval numbers match config/evals-summary.json', { skip: EVALS ? false : 'no config/evals-summary.json in this tree' }, () => {
  assert.equal(CATALOG.evalsAsOf, EVALS.as_of);
  const rows = Object.entries(CATALOG.platforms).flatMap(([name, p]) => p.models.map((m) => ({ name, ...m })));
  // evals-summary ids: claude:<id or alias>, codex:<id>, or an OpenRouter id
  const byModel = { 'claude:sonnet': 'claude-sonnet-5-5' };
  for (const b of EVALS.brains) {
    const id = byModel[b.model] ?? b.model.replace(/^(claude|codex):/, '');
    const row = rows.find((r) => r.id === id);
    assert.ok(row, `${b.model} has a catalog row`);
    assert.equal(row.eval.desktop, `${b.reg_pass}/${b.reg_n}`, id);
    assert.equal(row.eval.web, `${b.web_pass}/${b.web_n}`, id);
    assert.equal(row.eval.s_per_action, b.spa, id);
  }
  assert.equal(EVALS.recommended.brain_backup, `openrouter:${defaultBrains('desktop').backupProvider.model}`);
});
