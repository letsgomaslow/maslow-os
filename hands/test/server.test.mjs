// H14 socket server and status writer: modes, stale/live sockets, framing,
// idle timeout, peer lookup, atomic status.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, lstatSync, writeFileSync, symlinkSync, readFileSync, readdirSync, existsSync, mkdirSync, readlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer, createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { serve, request, stream, parseSsUnix, peerOf, HandsError, ensurePrivateDir } from '../lib/server/socket.mjs';
import { writeStatus, createStatus } from '../lib/server/status.mjs';
import { MAX_FRAME, STATUS_HEARTBEAT_S } from '../lib/protocol.mjs';

function tmp() {
  const root = mkdtempSync(join(tmpdir(), 'hands-srv-'));
  return { root, dir: join(root, 'run'), path: join(root, 'run', 'hands.sock'), done: () => rmSync(root, { recursive: true, force: true }) };
}

/** Raw line exchange: write `text`, collect replies until `n` lines or close. */
function raw(path, text, n = 1) {
  return new Promise((resolve) => {
    const s = createConnection(path);
    let buf = '';
    const out = () => buf.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    s.on('connect', () => s.write(text));
    s.on('data', (c) => {
      buf += c;
      if (out().length >= n) {
        s.destroy();
        resolve(out());
      }
    });
    s.on('close', () => resolve(out()));
    s.on('error', () => {});
  });
}

const echo = async (conn, req) => {
  if (req.op === 'kill') throw new HandsError('NOT_ALLOWED', 'nope');
  if (req.op === 'reload') throw new Error('secret detail /home/x?token=1');
  if (req.op === 'subscribe') {
    conn.keep();
    setImmediate(() => conn.send({ v: 1, type: 'state', run: 'r-12345678', state: 'working' }));
    return { run: req.run };
  }
  return { op: req.op };
};

test('serve: 0700 dir, 0600 socket, request/reply with id', async () => {
  const t = tmp();
  const srv = await serve({ path: t.path, handle: echo });
  try {
    assert.equal(statSync(t.dir).mode & 0o777, 0o700);
    assert.ok(lstatSync(t.path).isSocket());
    assert.equal(lstatSync(t.path).mode & 0o777, 0o600);
    const r = await request({ op: 'status', id: 7 }, { path: t.path });
    assert.deepEqual(r, { v: 1, ok: true, result: { op: 'status' }, id: 7 });
    const e = await request({ op: 'kill' }, { path: t.path });
    assert.deepEqual(e.error, { code: 'NOT_ALLOWED', message: 'nope' });
    const i = await request({ op: 'reload' }, { path: t.path });
    assert.deepEqual(i.error, { code: 'INTERNAL', message: '' }, 'unexpected errors never leak their message');
  } finally {
    await srv.close();
    t.done();
  }
  assert.ok(!existsSync(t.path), 'socket removed on close');
});

test('serve: bad JSON, oversize line, invalid request; replies in order', async () => {
  const t = tmp();
  const srv = await serve({ path: t.path, handle: echo });
  try {
    const big = JSON.stringify({ v: 1, op: 'status', pad: 'x'.repeat(MAX_FRAME) });
    const lines = await raw(t.path, `not json\n${big}\n{"v":1,"op":"nope"}\n{"v":2,"op":"status"}\n{"v":1,"op":"status","id":"a"}\n`, 5);
    assert.deepEqual(lines.map((l) => l.error?.code ?? 'ok'), ['BAD_JSON', 'FRAME_TOO_LARGE', 'INVALID_REQUEST', 'INVALID_REQUEST', 'ok']);
    assert.equal(lines[4].id, 'a');
  } finally {
    await srv.close();
    t.done();
  }
});

test('serve: one-shot connections close after the idle time; subscribers stay', async () => {
  const t = tmp();
  const srv = await serve({ path: t.path, handle: echo, idleMs: 60 });
  try {
    const t0 = Date.now();
    const lines = await raw(t.path, '', 1);
    assert.deepEqual(lines, []);
    assert.ok(Date.now() - t0 >= 50, 'closed by the idle timer');

    const got = [];
    const s = stream({ op: 'subscribe', run: '*' }, { path: t.path, onMessage: (m) => got.push(m) });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(got[0].ok, true);
    assert.equal(got[1].type, 'state');
    assert.equal(srv.connections(), 1, 'subscriber outlived the idle time');
    s.close();
  } finally {
    await srv.close();
    t.done();
  }
});

test('serve: removes a stale socket, refuses a live one and a non-socket', async () => {
  const t = tmp();
  try {
    mkdirSync(t.dir, { mode: 0o700 });
    // a live listener at the path
    const other = createServer(() => {});
    await new Promise((r) => other.listen(t.path, r));
    await assert.rejects(serve({ path: t.path, handle: echo }), { code: 'HANDS_BUSY' });
    await new Promise((r) => other.close(r));

    // a process that exits without closing leaves a stale socket file behind
    execFileSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(t.path)}, () => process.exit(0))`]);
    assert.ok(lstatSync(t.path).isSocket());
    const fresh = await serve({ path: t.path, handle: echo });
    assert.equal((await request({ op: 'status' }, { path: t.path })).ok, true, 'stale socket replaced');
    await fresh.close();

    writeFileSync(t.path, 'x');
    await assert.rejects(serve({ path: t.path, handle: echo }), /not a socket/);
    rmSync(t.path);
    symlinkSync('/tmp', t.path);
    await assert.rejects(serve({ path: t.path, handle: echo }), /not a socket/);
    rmSync(t.path);

    const srv = await serve({ path: t.path, handle: echo });
    assert.equal((await request({ op: 'status' }, { path: t.path })).ok, true);
    await srv.close();
  } finally {
    t.done();
  }
});

test('ensurePrivateDir: refuses a symlinked dir, tightens a loose one', () => {
  const t = tmp();
  try {
    mkdirSync(join(t.root, 'real'));
    symlinkSync(join(t.root, 'real'), join(t.root, 'link'));
    assert.throws(() => ensurePrivateDir(join(t.root, 'link')), /not a directory/);
    mkdirSync(join(t.root, 'loose'), { mode: 0o755 });
    ensurePrivateDir(join(t.root, 'loose'));
    assert.equal(statSync(join(t.root, 'loose')).mode & 0o777, 0o700);
  } finally {
    t.done();
  }
});

test('request: engine not running is HANDS_OFF', async () => {
  const r = await request({ op: 'status' }, { path: join(tmpdir(), 'hands-none', 'hands.sock') });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'HANDS_OFF');
});

test('peerOf: inode of our fd → peer socket → pid → exe', async () => {
  const ss = [
    'u_str ESTAB 0 0 /run/user/1000/maslow-hands/hands.sock 5001 * 5002 users:(("node",pid=10,fd=21))',
    'u_str ESTAB 0 0 * 5002 * 5001 users:(("quickshell",pid=4242,fd=7))',
    'u_str LISTEN 0 0 /run/user/1000/maslow-hands/hands.sock 4999 * 0 users:(("node",pid=10,fd=20))',
  ].join('\n');
  const rows = parseSsUnix(ss);
  assert.deepEqual(rows.get(5001), { peer: 5002, pids: [10] });
  const links = { '/proc/self/fd/21': 'socket:[5001]', '/proc/4242/exe': '/usr/bin/quickshell' };
  const deps = { execFile: async (f, a) => (f === 'ss' && a[0] === '-xpH' ? ss : ''), readlink: (p) => links[p] };
  assert.deepEqual(await peerOf({ _handle: { fd: 21 } }, deps), { pid: 4242, exe: '/usr/bin/quickshell' });
  assert.equal(await peerOf({ _handle: { fd: 99 } }, deps), null);
  assert.equal(await peerOf({}, deps), null);
});

test('peerOf: a peer socket held by more than one process is not judged (R3#2)', async () => {
  const shared = [
    'u_str ESTAB 0 0 /run/user/1000/maslow-hands/hands.sock 5001 * 5002 users:(("node",pid=10,fd=21))',
    'u_str ESTAB 0 0 * 5002 * 5001 users:(("python3",pid=4242,fd=3),("python3",pid=4300,fd=3))',
  ].join('\n');
  const links = { '/proc/self/fd/21': 'socket:[5001]', '/proc/4242/exe': '/usr/bin/python3.14' };
  const deps = (ss) => ({ execFile: async () => ss, readlink: (p) => links[p] });
  assert.equal(await peerOf({ _handle: { fd: 21 } }, deps(shared)), null);
  // the same process listed twice (a dup'd fd) is still one process
  const dup = shared.replace('pid=4300', 'pid=4242');
  assert.deepEqual(await peerOf({ _handle: { fd: 21 } }, deps(dup)), { pid: 4242, exe: '/usr/bin/python3.14' });
});

test('peerOf: a real connection resolves to this process', async () => {
  const t = tmp();
  let peer = 'unset';
  const srv = await serve({ path: t.path, handle: async (conn) => { peer = await conn.peer(); return {}; } });
  try {
    await request({ op: 'status' }, { path: t.path });
    // ss may be missing in a minimal sandbox; then the lookup must say null, never guess
    if (peer) {
      assert.equal(peer.pid, process.pid);
      assert.equal(peer.exe, readlinkSync('/proc/self/exe'));
    } else assert.equal(peer, null);
  } finally {
    await srv.close();
    t.done();
  }
});

test('writeStatus: atomic, 0600, no temp file left', () => {
  const t = tmp();
  try {
    const path = join(t.dir, 'status.json');
    writeStatus({ state: 'idle' }, { path });
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { state: 'idle' });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(t.dir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(t.dir), ['status.json']);
  } finally {
    t.done();
  }
});

test('createStatus: writes on change; 10 s rewrite only while a run is active', () => {
  const t = tmp();
  const intervals = [];
  const timers = { setInterval: (fn, ms) => { const h = { fn, ms }; intervals.push(h); return h; }, clearInterval: (h) => { intervals.splice(intervals.indexOf(h), 1); } };
  let now = Date.parse('2026-12-21T10:00:00Z');
  const path = join(t.dir, 'status.json');
  try {
    const st = createStatus({ path, clock: { now: () => now }, timers, pid: 99 });
    assert.ok(!existsSync(path), 'nothing written until the first update');
    st.update({ state: 'working', run: { id: 'r-12345678', source: 'voice', mode: 'do', step: 1, awaiting: null, summary: 'Saving a record' } });
    const a = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(a.state, 'working');
    assert.equal(a.pid, 99);
    assert.equal(a.run.summary, 'Saving a record');
    assert.equal(intervals.length, 0, 'no timer while idle');
    st.runActive(true);
    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].ms, STATUS_HEARTBEAT_S * 1000);
    now += 10_000;
    intervals[0].fn();
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).updatedAt, '2026-12-21T10:00:10.000Z');
    st.runActive(false);
    assert.equal(intervals.length, 0);
    st.update({ state: 'bogus' });
    assert.equal(st.get().state, 'error');
  } finally {
    t.done();
  }
});
