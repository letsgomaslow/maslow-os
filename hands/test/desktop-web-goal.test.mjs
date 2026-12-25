// Review of 3dbddb7 #2 (2026-12-25): a desktop Open run whose goal names a web address starts in the
// Hands browser, even when a native app is focused. The desktop route never offers open_site, so
// before this "Go to en.wikipedia.org ..." with the Claude app focused could not reach the site.
// The kiosk, a preset other than Open, and goals naming no site keep the focused window.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { goalNamesSite, webStart } from '../lib/server/runs.mjs';
import { createEngine } from '../lib/engine.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import { presetAllowsTarget } from '../lib/access/presets.mjs';

test('goalNamesSite: web addresses yes, file names and plain words no', () => {
  for (const g of ["Go to en.wikipedia.org and tell me the title of today's featured article", 'open https://example.test/a',
    'check www.bbc.co.uk for news', 'look up the weather on weather.gov', 'Find shoes on Amazon.com.', 'go to http://localhost:3000']) {
    assert.equal(goalNamesSite(g), true, g);
  }
  for (const g of ['rename notes.txt to todo.txt', 'open report.pdf in the viewer', 'what is on my screen', 'save the file as v1.2.3', '', null]) {
    assert.equal(goalNamesSite(g), false, String(g));
  }
});

test('webStart: only a desktop run under an Open preset whose goal names a site', () => {
  const open = { id: 'open', open: true };
  const goal = 'Go to en.wikipedia.org';
  assert.equal(webStart({ mode: 'do', profile: 'desktop', preset: open }, goal), true);
  assert.equal(webStart({ mode: 'guide', profile: 'desktop', preset: open }, goal), true);
  assert.equal(webStart({ mode: 'do', profile: 'kiosk', preset: open }, goal), false, 'kiosk unchanged');
  assert.equal(webStart({ mode: 'do', profile: 'desktop', preset: { id: 'browser' } }, goal), false, 'not Open');
  assert.equal(webStart({ mode: 'do', profile: 'desktop', preset: null }, goal), false);
  assert.equal(webStart({ mode: 'do', profile: 'desktop', preset: open }, 'tidy this document'), false, 'no site named');
});

const MON = [{ id: 0, name: 'eDP-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 0, focused: true, activeWorkspace: { id: 4 }, specialWorkspace: { id: 0 } }];
const WS = [{ id: 4, name: '4', monitor: 'eDP-1' }];
const client = (address, pid, cls, title) => ({ address, pid, class: cls, title, workspace: { id: 4, name: '4' }, at: [0, 0], size: [800, 600], mapped: true, hidden: false, floating: false, monitor: 0 });
const settings = (over) => ({
  schemaVersion: 1, enabled: true, mode: 'do', allowedSites: [], provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
  confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null }, revision: 1, updatedAt: '', updatedBy: 'test', access: { maxMode: 'full_desktop' }, ...over,
});

test('openTarget: webGoal on a desktop in Open opens the Hands browser over a focused native app; nowhere else', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hands-webgoal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state'), XDG_STATE_HOME: join(root, 'xs'), HOME: root };
  const state = { settings: settings({ profile: 'desktop' }) };
  const opened = [];
  const hy = { clients: [client('0xc', 60, 'org.gnome.TextEditor', 'notes')], monitors: MON, workspaces: WS };
  const e = createEngine({
    env,
    deps: {
      loadSettings: () => ({ settings: state.settings, error: null, enabled: true, revision: 1 }),
      router: { start: async () => {}, close: async () => {}, touch() {}, state: () => ({ audience: 'staff', operator: 'Ana' }), providerForRun: async () => createScriptedProvider() },
      openBrowser: async () => { opened.push('cdp'); return { route: 'cdp' }; },
      openDesktop: async (o) => { opened.push(o.target.address); return { route: 'desktop' }; },
      hypr: async (cmd) => (cmd === 'activewindow' ? { address: '0xc', workspace: { id: 4 } } : hy[cmd]),
      gateCheck: async () => ({ ok: false, reason: 'no_port' }),
      demoPids: () => [],
      watchRun: () => ({ close() {} }),
      peerOf: async () => null,
      status: { update() {}, view: (x) => x, get: () => ({}), close() {} },
    },
  });
  const open = (o) => e.runs.d.openTarget({ access: { mode: 'full_desktop', open: true }, ...o });
  await open({ webGoal: true });
  assert.deepEqual(opened, ['cdp'], 'a site goal takes the Hands browser');
  await open({});
  assert.deepEqual(opened, ['cdp', '0xc'], 'no site goal: the focused app, as before');
  await open({ webGoal: true, access: { mode: 'full_desktop', open: false } });
  assert.deepEqual(opened.at(-1), '0xc', 'not Open: the focused app');
  // a preset that keeps the Hands browser off this workspace keeps the focused app
  await open({ webGoal: true, allowTarget: (tg) => presetAllowsTarget(tg, { workspaces: null, apps: ['org.gnome.TextEditor', 'web:https://erp.example'] }) });
  assert.deepEqual(opened.at(-1), '0xc', 'a preset without the browser');
  // the kiosk profile ignores webGoal
  state.settings = settings({});
  await open({ webGoal: true });
  assert.deepEqual(opened.at(-1), '0xc', 'kiosk unchanged');
  assert.equal(opened.length, 5);
});
