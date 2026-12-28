import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseArgs, runProbe, formatReport } from '../bin/hands-probe.mjs';

test('hands-probe: parseArgs', () => {
  assert.deepEqual(parseArgs([]), { json: false, elements: true, help: false });
  assert.equal(parseArgs(['--workspace', '7']).workspace, 7);
  assert.equal(parseArgs(['--workspace=5', '--json']).workspace, 5);
  assert.equal(parseArgs(['--no-elements']).elements, false);
  assert.match(parseArgs(['--workspace']).error, /number/);
  assert.match(parseArgs(['--workspace', 'x;rm']).error, /number/);
  assert.match(parseArgs(['--go']).error, /unknown/);
});

test('hands-probe: stops at a failed gate and never connects', async () => {
  let connected = false;
  const r = await runProbe({}, { gate: async () => ({ ok: false, reason: 'lock_on' }), connect: async () => { connected = true; } });
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'gate');
  assert.equal(connected, false);
  assert.match(formatReport(r), /gate: FAIL lock_on/);
});

function fakes({ active = 7 } = {}) {
  const sent = [];
  let closed = false;
  let detached = false;
  const session = { id: 'S', targetId: 'TE', send: async () => ({}), detach: async () => { detached = true; } };
  const client = {
    send: async (m) => {
      sent.push(m);
      if (m === 'Target.getTargets') {
        return { targetInfos: [{ targetId: 'TE', type: 'page', title: 'Infinite ERP', url: 'https://erp.example.com/odoo/action-1?token=abc#x' }] };
      }
      return {};
    },
    attach: async (id) => {
      sent.push(`attach:${id}`);
      return session;
    },
    close: () => { closed = true; },
  };
  const deps = {
    gate: async () => ({ ok: true, port: 41567, wsUrl: 'ws://127.0.0.1:41567/devtools/browser/x', pid: 1 }),
    connect: async () => client,
    hypr: async (cmd) => (cmd === 'activeworkspace' ? { id: active } : []),
    mapWindows: async () => ({ demoPid: 1, windows: [{ address: '0x1', workspace: 7, slot: 'web1', class: 'c', title: 'Infinite ERP', at: [0, 0], size: [540, 960], targetId: 'TE', url: 'https://erp.example.com/odoo/action-1?token=abc' }] }),
    sensitive: () => ['amount_total'],
    snapshot: async (s, opts) => {
      assert.equal(s, session);
      assert.equal(opts.viewportOnly, true);
      assert.deepEqual([...opts.sensitive], ['amount_total'], 'the probe redacts like Hands does');
      return {
        url: 'https://erp.example.com/odoo/action-1?token=abc', origin: 'https://erp.example.com', title: 'ERP',
        viewport: { w: 540, h: 960, scrollY: 0, moreBelow: false }, canvas: false, login: false,
        elements: [[1, 'button', 'Main menu', {}]], _index: new Map(),
        frame: { targetId: 'TE', sessionId: 'S', metrics: { iw: 540, ih: 900, ow: 540, oh: 960, dpr: 2, vs: 1 } },
      };
    },
    now: (() => { let t = 0; return () => (t += 5); })(),
  };
  return { deps, sent, isClosed: () => closed, isDetached: () => detached };
}

test('hands-probe: reads targets, windows and the element list read-only, then cleans up', async () => {
  const f = fakes();
  const r = await runProbe({}, f.deps);
  assert.equal(r.ok, true);
  assert.equal(r.workspace, 7);
  assert.equal(r.page.elements, 1);
  assert.ok(r.page.tokens > 0);
  assert.equal(r.page.offset.offY, 60);
  assert.match(r.text, /\[1\] button "Main menu"/);
  // only listing and attaching: nothing that acts or changes a page title
  assert.deepEqual(f.sent, ['Target.getTargets', 'attach:TE']);
  assert.ok(f.isDetached() && f.isClosed());
  // query strings never printed
  const out = formatReport(r) + JSON.stringify(r);
  assert.ok(!out.includes('token=abc'));
  assert.match(formatReport(r), /ws7 https:\/\/erp\.example\.com\/odoo\/action-1 {2}elements 1/);
});

test('hands-probe: refuses workspace 1 even when asked', async () => {
  const f = fakes({ active: 1 });
  const r = await runProbe({ workspace: 1 }, f.deps);
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'pick');
  assert.equal(r.pick.reason, 'workspace_1');
  assert.ok(!f.sent.some((m) => m.startsWith('attach')));
  assert.ok(f.isClosed());
});

test('hands-probe: --no-elements leaves the list out', async () => {
  const r = await runProbe({ elements: false }, fakes().deps);
  assert.equal(r.text, undefined);
});

test('hands-probe: without a readable allowlist the element text is withheld', async () => {
  const f = fakes();
  const page = { url: 'https://x.test/', origin: 'https://x.test', title: 'X', viewport: { w: 540, h: 960, scrollY: 0, moreBelow: false },
    canvas: false, login: false, elements: [[1, 'cell', '$9,999', {}]], _index: new Map(),
    frame: { targetId: 'TE', sessionId: 'S', metrics: { iw: 540, ih: 900, ow: 540, oh: 960, dpr: 2, vs: 1 } } };
  const r = await runProbe({}, { ...f.deps, sensitive: () => { throw new Error('no allowlist'); }, snapshot: async () => page });
  assert.equal(r.ok, true);
  assert.equal(r.text, undefined);
  assert.ok(!JSON.stringify(r).includes('9,999'));
});
