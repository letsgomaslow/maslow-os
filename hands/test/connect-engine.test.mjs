// Connections v1, engine side (critique H6): only a start whose socket peer is Hub's helper, and
// that the helper marked `owner` (Hub's own shell ran it), gets the owner's Maslow Connect servers;
// the CLI, `hands mcp`, an agent running the helper itself and anything that only claims Hub do not.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createEngine } from '../lib/engine.mjs';
import { request } from '../lib/server/socket.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';

const MOCK = 'http://127.0.0.1:8765';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'hands-cxeng-'));
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state'), HOME: root };
  const s = {
    schemaVersion: 1, enabled: true, mode: 'do', profile: 'desktop', allowedSites: [{ origin: MOCK, label: 'mock' }],
    provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' }, confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
    revision: 5, updatedAt: '', updatedBy: 'test',
  };
  const rec = { owners: [], activity: [] };
  const peer = { value: null };
  const engine = createEngine({
    env,
    deps: {
      loadSettings: () => ({ settings: s, error: null, enabled: true, revision: 5 }),
      router: {
        start: async () => {}, close: async () => {}, touch() {}, state: () => ({ audience: 'owner', operator: null, provider: null }),
        providerForRun: async () => createScriptedProvider({ calls: [{ name: 'done', args: { say: 'ok' } }] }),
      },
      openBrowser: async () => ({
        workspace: 4, observe: async () => ({ url: `${MOCK}/`, origin: MOCK, title: 'x', viewport: { w: 1, h: 1, scrollY: 0, moreBelow: false }, canvas: false, login: false, elements: [], _index: new Map(), frame: {} }),
        riskInfo: () => ({ appRules: null, cdpPort: 9333, backUrl: null }), targetRect: () => null, act: async () => ({ ok: true }), checkGate: async () => ({ ok: true }), close: async () => {},
      }),
      watchRun: () => ({ close() {} }),
      // an empty desktop, so the run does not need a live Hyprland (CI has none)
      hypr: async (cmd) => (cmd === 'activewindow' ? null : []),
      peerOf: async () => peer.value,
      peerIs: (p, role) => p?.role === role,
      appendActivity: (e) => rec.activity.push(e),
      mcp: (o) => { rec.owners.push(o.owner); return null; },
    },
  });
  return { engine, rec, peer, path: join(env.MASLOW_HANDS_RUNTIME_DIR, 'hands.sock'), done: () => rmSync(root, { recursive: true, force: true }) };
}

test('engine: a typed start from Hub\'s helper gets the accounts; the CLI, hands mcp and a fake hub surface do not', async () => {
  const t = setup();
  await t.engine.start();
  try {
    const once = async (role, origin, owner = true) => {
      t.peer.value = role ? { role } : null;
      const n = t.rec.activity.length;
      const r = await request({ op: 'start', goal: 'list files', mode: 'do', target: 'demo', origin, ...(owner ? { owner: true } : {}) }, { path: t.path });
      assert.equal(r.ok, true, JSON.stringify(r));
      for (let k = 0; k < 500 && t.rec.activity.length === n; k++) await sleep(10);
      return t.rec.owners.at(-1);
    };
    assert.equal(await once('hub', { by: 'typed', surface: 'hub' }), true, 'Hub');
    // review 2026-12-27: an agent that runs maslow-hubctl itself is Hub's helper too, but the helper
    // does not say owner then (hands.py hub_caller)
    assert.equal(await once('hub', { by: 'typed', surface: 'hub' }, false), false, 'Hub\'s helper not run by Hub\'s shell');
    assert.equal(await once('cli', { by: 'typed', surface: 'cli' }), false, 'the Hands CLI typing a goal');
    assert.equal(await once('cli', { by: 'typed', surface: 'hub' }), false, 'the CLI claiming the hub surface');
    assert.equal(await once('hub', { by: 'cli' }), false, 'Hub\'s peer, but not a typed goal');
    assert.equal(await once(null, { by: 'mcp' }), false, 'hands mcp (another agent)');
  } finally {
    await t.engine.stop();
    t.done();
  }
});
