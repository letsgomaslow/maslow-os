// A release tree drops the dev-only files (UPSTREAM.md §4; HUB-PLAN Phase 2 item 1):
// lib/engine.mjs must still import, and HANDS_DEV=1 in that tree must do nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, cpSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEV_ONLY = ['lib/providers/dev-script.mjs', 'lib/eval-driver.mjs'];

/** A copy of lib/ (and config/, package.json) without the dev-only files. */
function releaseTree() {
  const dir = mkdtempSync(join(tmpdir(), 'hands-release-'));
  const skip = new Set(DEV_ONLY.map((f) => join(ROOT, f)));
  cpSync(join(ROOT, 'lib'), join(dir, 'lib'), { recursive: true, filter: (src) => !skip.has(src) });
  if (existsSync(join(ROOT, 'config'))) cpSync(join(ROOT, 'config'), join(dir, 'config'), { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
  return dir;
}

test('release tree: engine.mjs imports without dev-script.mjs and eval-driver.mjs', async () => {
  const dir = releaseTree();
  try {
    for (const f of DEV_ONLY) assert.equal(existsSync(join(dir, f)), false, f);
    const m = await import(pathToFileURL(join(dir, 'lib', 'engine.mjs')).href);
    assert.equal(typeof m.createEngine, 'function');
    assert.equal('createEvalDriver' in m, false, 'the eval driver is not re-exported');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release tree: HANDS_DEV=1 without dev-script.mjs gives no scripted brain', async () => {
  const dir = releaseTree();
  const state = mkdtempSync(join(tmpdir(), 'hands-release-state-'));
  try {
    const { createEngine } = await import(pathToFileURL(join(dir, 'lib', 'engine.mjs')).href);
    const lines = [];
    const env = { MASLOW_HANDS_STATE_DIR: state, MASLOW_HANDS_RUNTIME_DIR: state, HANDS_DEV: '1' };
    const status = { update() {}, view() { return {}; }, close() {} };
    const e = createEngine({ env, deps: { status, log: { info: (msg) => lines.push(msg) } } });
    await new Promise((r) => setTimeout(r, 20)); // let the failed import() settle
    assert.ok(lines.includes('dev script unavailable'), lines.join('; '));
    const p = await e.router.providerForRun().catch(() => null);
    assert.notEqual(p?.model, 'scripted');
    await p?.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

/** `Key=value` lines of a unit file, as key → [values]. */
function unitKeys(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z]+)=(.*)$/.exec(line.trim());
    if (m) (out[m[1]] ??= []).push(m[2]);
  }
  return out;
}

test('package unit: system node, no mise, dev and code-loading env unset, kiosk limits', () => {
  // maslow-os hands/: the packaged unit is systemd/maslow-hands.service. The kiosk unit stays in
  // img-kiosk-nyc-config, so its shared keys are pinned here as they are there.
  const pkg = unitKeys(readFileSync(join(ROOT, 'systemd', 'maslow-hands.service'), 'utf8'));
  assert.deepEqual(pkg.ExecStart, ['/usr/bin/node --max-old-space-size=128 /usr/lib/maslow-hands/bin/hands.mjs serve']);
  assert.equal(pkg.ExecCondition, undefined);
  assert.deepEqual(pkg.UnsetEnvironment, ['NODE_OPTIONS NODE_PATH HANDS_DEV HANDS_DEV_SHOTS']);
  const kiosk = {
    ConditionEnvironment: ['WAYLAND_DISPLAY'], ConditionPathExists: ['%h/.local/state/maslow-hands/enabled'],
    PartOf: ['graphical-session.target'], After: ['graphical-session.target'], Restart: ['on-failure'],
    RestartSec: ['5'], Nice: ['5'], MemoryHigh: ['192M'], MemoryMax: ['384M'], WantedBy: ['graphical-session.target'],
  };
  for (const [k, v] of Object.entries(kiosk)) assert.deepEqual(pkg[k], v, k);
  // nothing enables the package unit: no .wants link ships with it
  assert.deepEqual(readdirSync(join(ROOT, 'systemd')), ['maslow-hands.service']);
});
