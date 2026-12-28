import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { appClass, mapWindows, pickTarget, hypr, slotOfWorkspace, titleNonceResolver } from '../lib/cdp/windows.mjs';

test('windows: appClass matches the classes seen live on NYC', () => {
  assert.equal(appClass('https://excalidraw.com/'), 'chrome-excalidraw.com__-Default');
  assert.equal(
    appClass('https://erp.infinitegrp.com/web/login?view=kiosk&station=floor-1'),
    'chrome-erp.infinitegrp.com__web_login-Default',
  );
  assert.equal(
    appClass('https://claude.ai/artifact/WCySUQd7gAAg9jAA8iP6wE1'),
    'chrome-claude.ai__artifact_WCySUQd7gAAg9jAA8iP6wE1-Default',
  );
  assert.equal(appClass('not a url'), null);
});

test('windows: slots follow kiosk-presenter workspaces', () => {
  assert.equal(slotOfWorkspace(4), 'browser');
  assert.equal(slotOfWorkspace(5), 'web0');
  assert.equal(slotOfWorkspace(7), 'web1');
  assert.equal(slotOfWorkspace(8), 'web2');
  assert.equal(slotOfWorkspace(1), null);
});

const DEMO = 26064;
const win = (o) => ({ address: '0x' + o.ws, pid: DEMO, at: [0, 0], size: [540, 960], workspace: { id: o.ws }, ...o });
const CLIENTS = [
  win({ ws: 1, class: 'kiosk-payload', pid: 24064, title: 'Kiosk' }),
  win({ ws: 1, class: 'chrome-x-Default', title: 'Sneaky on ws1' }), // demo pid but on ws1
  win({ ws: 3, class: 'kiosk-payload', title: 'Payload with demo pid' }),
  win({ ws: 5, class: 'chrome-excalidraw.com__-Default', title: 'Excalidraw Whiteboard' }),
  win({ ws: 7, class: 'chrome-erp.infinitegrp.com__web_login-Default', title: 'Infinite ERP' }),
  win({ ws: 4, class: 'kiosk-demo', title: 'Example Domain - Google Chrome' }),
  win({ ws: 8, class: 'chrome-other', pid: 999, title: 'Not demo chrome' }),
];
const TARGETS = [
  { targetId: 'TX', type: 'page', title: 'Excalidraw Whiteboard', url: 'https://excalidraw.com/' },
  { targetId: 'TE', type: 'page', title: 'Infinite ERP', url: 'https://erp.infinitegrp.com/odoo/action-1' },
  { targetId: 'TB', type: 'page', title: 'Example Domain', url: 'https://example.com/' },
  { targetId: 'TW', type: 'service_worker', title: 'Infinite ERP', url: 'https://erp.infinitegrp.com/sw.js' },
  { targetId: 'TK', type: 'page', title: 'Kiosk', url: 'http://127.0.0.1:8673/' },
];
const fakeClient = (targets = TARGETS) => ({ send: async (m) => (m === 'Target.getTargets' ? { targetInfos: targets } : {}) });

test('windows: mapWindows matches by title and drops payload and workspace 1', async () => {
  const map = await mapWindows(fakeClient(), { demoPid: DEMO, hypr: async () => CLIENTS });
  const got = Object.fromEntries(map.windows.map((w) => [w.workspace, [w.slot, w.targetId]]));
  assert.deepEqual(got, { 5: ['web0', 'TX'], 7: ['web1', 'TE'], 4: ['browser', 'TB'] });
  assert.ok(!map.windows.some((w) => w.class === 'kiosk-payload' || w.workspace === 1));
  assert.equal(map.windows.find((w) => w.workspace === 7).url, 'https://erp.infinitegrp.com/odoo/action-1');
});

test('windows: two targets with the same title are ambiguous, never guessed', async () => {
  const targets = [...TARGETS, { targetId: 'TE2', type: 'page', title: 'Infinite ERP', url: 'https://erp.infinitegrp.com/odoo' }];
  const map = await mapWindows(fakeClient(targets), { demoPid: DEMO, hypr: async () => CLIENTS });
  const erp = map.windows.find((w) => w.workspace === 7);
  assert.equal(erp.targetId, null);
  assert.equal(erp.ambiguous, true);
  assert.deepEqual(pickTarget(map, { workspace: 7, activeWorkspace: 7 }), { ok: false, code: 'NO_TARGET', reason: 'ambiguous' });
});

test('windows: resolveTie picks one candidate', async () => {
  const targets = [...TARGETS, { targetId: 'TE2', type: 'page', title: 'Infinite ERP', url: 'https://erp.infinitegrp.com/odoo' }];
  const map = await mapWindows(fakeClient(targets), {
    demoPid: DEMO,
    hypr: async () => CLIENTS,
    resolveTie: async (_w, cands) => cands[1].targetId,
  });
  assert.equal(map.windows.find((w) => w.workspace === 7).targetId, 'TE2');
});

test('windows: titleNonceResolver finds the window whose title shows the nonce and restores the title', async () => {
  const evals = [];
  let current = 'Infinite ERP';
  const client = {
    attach: async (targetId) => ({
      send: async (m, p) => {
        evals.push([targetId, p.expression]);
        if (p.expression.includes('const o = document.title')) {
          const tag = JSON.parse(p.expression.match(/document\.title = ("[^"]+")/)[1]);
          if (targetId === 'B') current = tag;
          return { result: { value: 'Infinite ERP' } };
        }
        if (targetId === 'B') current = 'Infinite ERP';
        return { result: {} };
      },
      detach: async () => {},
    }),
  };
  let n = 0;
  const resolve = titleNonceResolver(client, {
    hypr: async () => [{ address: '0x7', title: current }],
    nonce: () => `hands-00000${n++}`,
    sleep: async () => {},
  });
  const id = await resolve({ address: '0x7' }, [{ targetId: 'A' }, { targetId: 'B' }]);
  assert.equal(id, 'B');
  assert.equal(current, 'Infinite ERP');
  // every candidate tried got its title restored
  assert.equal(evals.filter(([, e]) => e.startsWith('document.title =')).length, 2);
});

test('windows: titleNonceResolver restores the title even when hyprctl fails', async () => {
  const restored = [];
  const client = {
    attach: async () => ({
      send: async (m, p) => {
        if (p.expression.startsWith('document.title =')) restored.push(p.expression);
        return { result: { value: 'Old' } };
      },
      detach: async () => {},
    }),
  };
  const resolve = titleNonceResolver(client, { hypr: async () => { throw new Error('no socket'); }, sleep: async () => {} });
  await assert.rejects(resolve({ address: '0x7' }, [{ targetId: 'A' }]), /no socket/);
  assert.deepEqual(restored, ['document.title = "Old"']);
});

test('windows: pickTarget refuses workspaces 1 and 6 and kiosk-payload', async () => {
  const map = await mapWindows(fakeClient(), { demoPid: DEMO, hypr: async () => CLIENTS });
  assert.deepEqual(pickTarget(map, { workspace: 1, activeWorkspace: 1 }), { ok: false, code: 'NOT_A_DEMO_WINDOW', reason: 'workspace_1' });
  assert.deepEqual(pickTarget(map, { workspace: 6, activeWorkspace: 6 }), { ok: false, code: 'NOT_A_DEMO_WINDOW', reason: 'workspace_6' });
  // a payload window on a demo workspace is never a candidate
  const withPayload = { windows: [{ workspace: 4, class: 'kiosk-payload', targetId: 'TK' }] };
  assert.equal(pickTarget(withPayload, { workspace: 4, activeWorkspace: 4 }).reason, 'no_demo_window');
  // default is the focused workspace
  assert.equal(pickTarget(map, { activeWorkspace: 1 }).reason, 'workspace_1');
});

test('windows: pickTarget by workspace, by slot, and the visibility rule', async () => {
  const map = await mapWindows(fakeClient(), { demoPid: DEMO, hypr: async () => CLIENTS });
  assert.equal(pickTarget(map, { activeWorkspace: 7 }).window.targetId, 'TE');
  assert.equal(pickTarget(map, { slot: 'web0', activeWorkspace: 5 }).window.targetId, 'TX');
  assert.deepEqual(pickTarget(map, { slot: 'web0', activeWorkspace: 7 }), { ok: false, code: 'NOT_A_DEMO_WINDOW', reason: 'not_visible' });
  assert.equal(pickTarget(map, { slot: 'web0', activeWorkspace: 7, requireVisible: false }).window.targetId, 'TX');
  assert.equal(pickTarget(map, { slot: 'voice' }).reason, 'unknown_slot');
  assert.equal(pickTarget(map, { workspace: 8, activeWorkspace: 8 }).reason, 'no_demo_window');
  for (const ws of [2, 3, 9, -98]) assert.equal(pickTarget(map, { workspace: ws, activeWorkspace: ws }).reason, 'not_a_slot', `ws ${ws}`);
  assert.equal(pickTarget(map, {}).reason, 'no_workspace');
});

/** A fake net socket that answers one Hyprland request. */
function fakeConnect(reply, record = []) {
  return (path) => {
    const s = new EventEmitter();
    s.write = (data) => {
      record.push([path, data]);
      queueMicrotask(() => {
        if (reply instanceof Error) return s.emit('error', reply);
        s.emit('data', Buffer.from(reply));
        s.emit('end');
      });
    };
    s.destroy = () => {};
    queueMicrotask(() => s.emit('connect'));
    return s;
  };
}

test('windows: hypr reads j/<cmd> from the request socket', async () => {
  const rec = [];
  const out = await hypr('activeworkspace', { socketPath: '/r/hypr/x/.socket.sock', connect: fakeConnect('{"id":7}', rec) });
  assert.deepEqual(out, { id: 7 });
  assert.deepEqual(rec, [['/r/hypr/x/.socket.sock', 'j/activeworkspace']]);
});

test('windows: hypr refuses anything but read queries, and fails cleanly', async () => {
  await assert.rejects(hypr('dispatch workspace 1', { socketPath: '/x', connect: fakeConnect('ok') }), /not allowed/);
  await assert.rejects(hypr('clients', { socketPath: null }), /no Hyprland socket/);
  await assert.rejects(hypr('clients', { socketPath: '/x', connect: fakeConnect('not json') }), /bad reply/);
  await assert.rejects(hypr('clients', { socketPath: '/x', connect: fakeConnect(new Error('x')) }), /socket error/);
});
