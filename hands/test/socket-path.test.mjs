// Socket paths over the unix limit fail with a message that names the path and
// the limit, not a bare EINVAL (engine socket, CLI client, brain bridge).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { MAX_SOCKET_PATH, checkSocketPath, SocketPathError } from '../lib/paths.mjs';
import { serve, request, stream } from '../lib/server/socket.mjs';
import { createSubscriptionProvider } from '../lib/providers/subscription.mjs';

const HANDS = fileURLToPath(new URL('../bin/hands.mjs', import.meta.url));

/** A path of exactly `n` bytes under a fresh temp dir. */
function pathOf(root, n) {
  const base = `${root}/`;
  return base + 'p'.repeat(n - Buffer.byteLength(base));
}

test('checkSocketPath: 108 bytes is the limit; 109 names the path and the limit', () => {
  assert.equal(MAX_SOCKET_PATH, 108);
  const ok = pathOf('/tmp/x', 108);
  assert.equal(checkSocketPath(ok), ok);
  const long = pathOf('/tmp/x', 109);
  assert.throws(() => checkSocketPath(long, 'engine socket'), (e) => e instanceof SocketPathError
    && e.code === 'SOCKET_PATH_TOO_LONG' && e.message.includes(long) && /109 bytes/.test(e.message) && /108-byte limit/.test(e.message));
  // bytes, not characters
  assert.throws(() => checkSocketPath(`/tmp/${'é'.repeat(52)}`), SocketPathError);
});

test('serve, request and stream refuse a too-long path by name (no bare EINVAL)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-sp-'));
  try {
    const long = join(pathOf(root, 100), 'run', 'hands.sock');
    await assert.rejects(serve({ path: long, handle: () => ({}) }), (e) => e.code === 'SOCKET_PATH_TOO_LONG' && e.message.includes(long));
    const r = await request({ op: 'status' }, { path: long });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'HANDS_OFF');
    assert.match(r.error.message, /over the 108-byte limit/);
    assert.ok(r.error.message.includes(long));
    const got = await new Promise((resolve) => {
      const msgs = [];
      stream({ op: 'subscribe', run: '*' }, { path: long, onMessage: (m) => msgs.push(m), onClose: () => resolve(msgs) });
    });
    assert.equal(got[0].error.code, 'HANDS_OFF');
    assert.match(got[0].error.message, /108-byte limit/);

    // a path at the limit still works end to end
    const dir = join(root, 'ok');
    mkdirSync(dir);
    const at = pathOf(dir, 108);
    const srv = await serve({ path: at, handle: () => ({ fine: true }) });
    try {
      assert.deepEqual((await request({ op: 'status' }, { path: at })).result, { fine: true });
    } finally {
      await srv.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the CLI prints the path and the limit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-sp-'));
  try {
    const env = { ...process.env, MASLOW_HANDS_RUNTIME_DIR: pathOf(root, 110) };
    const out = await new Promise((resolve) => {
      execFile(process.execPath, [HANDS, 'status'], { env, timeout: 10_000 }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
    });
    assert.match(out.stdout + out.stderr, /over the 108-byte limit/);
    assert.ok((out.stdout + out.stderr).includes(env.MASLOW_HANDS_RUNTIME_DIR));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the brain bridge socket is checked before it is bound', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-sp-'));
  try {
    let listened = false;
    const p = createSubscriptionProvider({ name: 'claude-code' }, {
      brain: { dir: pathOf(root, 100), operator: 'Ana', verify: () => true },
      bins: { claude: '/bin/true' },
      createServer: () => ({ listen() { listened = true; }, once() {}, off() {} }),
      rm: async () => {},
      scope: false,
    });
    await assert.rejects(p.next({ system: 'S', history: [{ role: 'user', text: 'G' }], tools: [] }), (e) => e.code === 'SOCKET_PATH_TOO_LONG' && /bridge socket/.test(e.message));
    assert.equal(listened, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
