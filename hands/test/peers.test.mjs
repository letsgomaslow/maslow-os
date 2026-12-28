// R2#12: Hub, Voice and CLI peer checks (server/peers.mjs). Real processes where
// it is safe: the real Hub helper (maslow-handsctl staff-done) and the real CLI
// talk to a test socket served with the real peer lookup; the running Voice
// daemon is only inspected through /proc (never contacted, never started).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync, copyFileSync, chmodSync, mkdirSync, realpathSync } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  isHubPeer, isVoicePeer, isCliPeer, peerIs, procInfo, HUB_PROGRAMS, CLI_SCRIPT, VOICE_ROOT,
} from '../lib/server/peers.mjs';
import { serve } from '../lib/server/socket.mjs';

const VENV_PY = `${VOICE_ROOT}/venv/bin/python`;
const HANDSCTL = HUB_PROGRAMS[0];
const HUB_INSTALLED = existsSync('/usr/lib/maslow-hub/helper/common.py');
const VOICE_INSTALLED = existsSync(VENV_PY) && existsSync(`${VOICE_ROOT}/bootstrap.py`);

// ---------------------------------------------------------------- fake /proc

/** deps answering /proc for one pid. */
function proc(argv, exe, links = {}, env = ['PATH=/usr/bin', 'HOME=/home/k']) {
  return {
    readFile: (p) => (p.endsWith('/environ') ? `${env.join('\0')}\0` : `${argv.join('\0')}\0`),
    readlink: () => exe,
    realpath: (p) => {
      if (p in links) return links[p];
      return p;
    },
  };
}

test('voice: Voice\'s venv python running bootstrap.py daemon passes; look-alikes do not', () => {
  const links = { [VENV_PY]: '/usr/bin/python3.14' };
  const real = [VENV_PY, '-I', '-S', '-B', '-X', 'pycache_prefix=/dev/null', `${VOICE_ROOT}/bootstrap.py`, 'daemon'];
  assert.equal(isVoicePeer({ pid: 4 }, proc(real, '/usr/bin/python3.14', links)), true);
  // a later python in the venv symlink and a deleted (upgraded) image still pass
  assert.equal(isVoicePeer({ pid: 4 }, proc(real, '/usr/bin/python3.15 (deleted)', { [VENV_PY]: '/usr/bin/python3.15' })), true);
  const no = (argv, exe = '/usr/bin/python3.14', why = '') => assert.equal(isVoicePeer({ pid: 4 }, proc(argv, exe, links)), false, why);
  no([VENV_PY, '-I', `${VOICE_ROOT}/bootstrap.py`, 'worker'], undefined, 'not the daemon');
  no([VENV_PY, '-c', 'x', `${VOICE_ROOT}/bootstrap.py`, 'daemon'], undefined, '-c');
  no([VENV_PY, '-m', 'maslow_voice', `${VOICE_ROOT}/bootstrap.py`, 'daemon'], undefined, '-m');
  no([VENV_PY, '-I', '/tmp/bootstrap.py', 'daemon'], undefined, 'another script');
  no(['/usr/bin/python3', '-I', `${VOICE_ROOT}/bootstrap.py`, 'daemon'], undefined, 'system python, not Voice\'s venv');
  no(real, '/usr/bin/sleep', 'exec -a disguise: the image is not python');
  no(real, '/home/x/python3.14', 'image is not what argv[0] resolves to');
  assert.equal(isVoicePeer(null), false);
  assert.equal(isVoicePeer({ pid: -1 }), false);
});

test('cli: node (mise or not) running bin/hands.mjs passes; node -e and other scripts do not', () => {
  const mise = '/home/k/.local/share/mise/installs/node/26/bin/node';
  const links = { [mise]: '/home/k/.local/share/mise/installs/node/26.14.0/bin/node' };
  const exe = links[mise];
  assert.equal(isCliPeer({ pid: 5 }, proc([mise, '--max-old-space-size=128', CLI_SCRIPT, 'answer'], exe, links)), true);
  assert.equal(isCliPeer({ pid: 5 }, proc(['/usr/bin/node', CLI_SCRIPT, 'status'], '/usr/bin/node')), true);
  assert.equal(isCliPeer({ pid: 5 }, proc(['node', CLI_SCRIPT], '/usr/bin/node')), true, 'bare name from PATH, system node');
  assert.equal(isCliPeer({ pid: 5 }, proc(['node', CLI_SCRIPT], '/tmp/node')), false, 'bare name must be a system node');
  assert.equal(isCliPeer({ pid: 5 }, proc([mise, '--import=/tmp/x.mjs', CLI_SCRIPT], exe, links)), false);
  assert.equal(isCliPeer({ pid: 5 }, proc([mise, '-e', 'x', CLI_SCRIPT], exe, links)), false);
  assert.equal(isCliPeer({ pid: 5 }, proc([mise, '/tmp/hands.mjs'], exe, links)), false);
  assert.equal(isCliPeer({ pid: 5 }, proc(['/usr/bin/python3', CLI_SCRIPT], '/usr/bin/python3.14')), false);
  assert.equal(peerIs({ pid: 5 }, 'overlay', proc([mise, CLI_SCRIPT], exe, links)), false, 'unknown role');
});

test('environment injection (R3#1): python peers must run isolated, no LD_PRELOAD, no NODE_OPTIONS', () => {
  const links = { [VENV_PY]: '/usr/bin/python3.14' };
  const boot = `${VOICE_ROOT}/bootstrap.py`;
  const voice = (argv, env) => isVoicePeer({ pid: 4 }, proc(argv, '/usr/bin/python3.14', links, env));
  assert.equal(voice([VENV_PY, '-E', '-s', boot, 'daemon']), true, '-E and -s together are isolated');
  assert.equal(voice([VENV_PY, boot, 'daemon']), false, 'no -I: PYTHONPATH/usercustomize could load code');
  assert.equal(voice([VENV_PY, '-S', '-B', boot, 'daemon']), false, '-S alone is not isolation');
  assert.equal(voice([VENV_PY, '-E', boot, 'daemon']), false, '-E without -s still reads the user site');
  assert.equal(voice([VENV_PY, '-I', '-X', 'presite=evil', boot, 'daemon']), false, 'unknown -X value');
  assert.equal(voice([VENV_PY, '-I', '-X', 'utf8', boot, 'daemon']), true);
  assert.equal(voice([VENV_PY, '-I', '-X']), false, '-X with nothing after it');
  assert.equal(voice([VENV_PY, '-I', boot, 'daemon'], ['LD_PRELOAD=/tmp/x.so']), false, 'LD_PRELOAD');
  assert.equal(voice([VENV_PY, '-I', boot, 'daemon'], ['LD_AUDIT=/tmp/x.so']), false, 'LD_AUDIT');
  assert.equal(voice([VENV_PY, '-I', boot, 'daemon'], ['LD_LIBRARY_PATH=/tmp']), false, 'LD_LIBRARY_PATH');
  assert.equal(voice([VENV_PY, '-I', boot, 'daemon'], ['PYTHONPATH=/x']), true, '-I ignores PYTHON* variables');

  const hub = (argv, env) => isHubPeer({ pid: 6 }, { ...proc(argv, '/usr/bin/python3.14', { '/usr/bin/python3': '/usr/bin/python3.14' }, env), programs: [HANDSCTL] });
  assert.equal(hub(['/usr/bin/python3', '-I', HANDSCTL, '--json']), true);
  assert.equal(hub(['/usr/bin/python3', HANDSCTL, '--json']), false, 'python3 <handsctl> without -I');
  assert.equal(hub(['/usr/bin/python3', '-I', HANDSCTL], ['LD_PRELOAD=/x.so']), false);

  const mise = '/home/k/.local/share/mise/installs/node/26/bin/node';
  const nl = { [mise]: '/home/k/n/bin/node' };
  const cli = (env) => isCliPeer({ pid: 5 }, proc([mise, CLI_SCRIPT, 'status'], nl[mise], nl, env));
  assert.equal(cli(), true);
  assert.equal(cli(['NODE_OPTIONS=--import=/x.mjs']), false, 'NODE_OPTIONS');
  assert.equal(cli(['NODE_OPTIONS=']), false, 'NODE_OPTIONS present at all');
  assert.equal(cli(['LD_PRELOAD=/x.so']), false);

  // an unreadable environ is a failed check, not a pass
  const noEnv = { ...proc([mise, CLI_SCRIPT], nl[mise], nl), readFile: (p) => { if (p.endsWith('/environ')) throw new Error('EACCES'); return `${mise}\0${CLI_SCRIPT}\0`; } };
  assert.equal(isCliPeer({ pid: 5 }, noEnv), false);
});

test('procInfo: argv and exe from /proc; gone → null', () => {
  const me = procInfo(process.pid);
  assert.equal(me.exe, realpathSync(process.execPath));
  assert.ok(me.argv.length >= 1);
  assert.equal(procInfo(2 ** 31 - 2), null);
});

// ---------------------------------------------------------------- real processes

/** Serve a test socket with the real peer lookup; records which roles each peer passes. */
async function server(root) {
  const path = join(root, 'run', 'hands.sock');
  const seen = [];
  const srv = await serve({
    path,
    handle: async (conn, req) => {
      const peer = await conn.peer();
      seen.push({ op: req.op, pid: peer?.pid ?? null, hub: isHubPeer(peer), voice: isVoicePeer(peer), cli: isCliPeer(peer) });
      return req.op === 'audience' ? { audience: 'public', operator: null, provider: null } : {};
    },
  });
  return { path, seen, close: () => srv.close() };
}

const run = (file, args, env) => new Promise((resolve) => {
  execFile(file, args, { env, timeout: 15_000 }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout: String(stdout), stderr: String(stderr) }));
});

test('real Hub helper: maslow-handsctl (the program the Hands page runs) is Hub; a python imitation is not',
  // the kiosk wrapper loads hub/hands.py, which is in img-kiosk-nyc-config only (not maslow-os hands/)
  { skip: (!HUB_INSTALLED && 'Maslow Hub is not installed') || (!existsSync(join(HANDSCTL, '..', '..', 'hub', 'hands.py')) && 'hub/hands.py not in this tree') }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'hands-peer-'));
    const s = await server(root);
    try {
      const env = { PATH: '/usr/bin:/bin', HOME: root, MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state') };
      // staff-done sends `audience` and touches nothing else (no unlock needed, no file written)
      const r = await run(HANDSCTL, ['--json', 'hands', 'staff-done'], env);
      assert.equal(JSON.parse(r.stdout).ok, true, r.stdout + r.stderr);
      assert.deepEqual(s.seen.map(({ op, hub, voice, cli }) => ({ op, hub, voice, cli })), [{ op: 'audience', hub: true, voice: false, cli: false }]);

      // the same request from a python one-liner, and from a copy of the helper elsewhere
      const client = `import socket,sys\ns=socket.socket(socket.AF_UNIX)\ns.connect(sys.argv[1])\ns.sendall(b'{"v":1,"op":"audience","audience":"public"}\\n')\ns.recv(4096)`;
      await run('/usr/bin/python3', ['-I', '-c', client, s.path], env);
      // a byte-identical copy of the helper (and its hub/hands.py) somewhere else
      mkdirSync(join(root, 'bin'));
      mkdirSync(join(root, 'hub'));
      const copy = join(root, 'bin', 'maslow-handsctl');
      copyFileSync(HANDSCTL, copy);
      chmodSync(copy, 0o755);
      copyFileSync(join(HANDSCTL, '..', '..', 'hub', 'hands.py'), join(root, 'hub', 'hands.py'));
      const c = await run(copy, ['--json', 'hands', 'staff-done'], env);
      assert.equal(JSON.parse(c.stdout).ok, true, 'the copy works and reached the socket');
      // the real helper under python3 without -I (PYTHONPATH could load any code first; R3#1)
      const n = await run('/usr/bin/python3', [HANDSCTL, '--json', 'hands', 'staff-done'], env);
      assert.equal(JSON.parse(n.stdout).ok, true, 'reached the socket');
      const rest = s.seen.slice(1);
      assert.equal(rest.length, 3, 'all three imitations reached the socket');
      for (const x of rest) assert.equal(x.hub, false, JSON.stringify(x));
    } finally {
      await s.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test('real CLI: node bin/hands.mjs (this node, from mise) is the CLI; node -e is not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-peer-'));
  const s = await server(root);
  try {
    const env = { ...process.env, MASLOW_HANDS_RUNTIME_DIR: join(root, 'run') };
    await run(process.execPath, ['--max-old-space-size=128', CLI_SCRIPT, 'status'], env);
    assert.deepEqual(s.seen.map(({ op, cli, hub, voice }) => ({ op, cli, hub, voice })), [{ op: 'status', cli: true, hub: false, voice: false }]);
    const client = `const s=require('net').createConnection(process.argv[1],()=>s.write('{"v":1,"op":"status"}\\n'));s.on('data',()=>s.destroy())`;
    await run(process.execPath, ['-e', client, s.path], env);
    assert.equal(s.seen.length, 2);
    assert.equal(s.seen[1].cli, false);
    // the real CLI with code injected through NODE_OPTIONS (R3#1): a do-nothing module
    const mod = join(root, 'inject.mjs');
    writeFileSync(mod, 'export {};\n');
    await run(process.execPath, [CLI_SCRIPT, 'status'], { ...env, NODE_OPTIONS: `--import=${mod}` });
    assert.equal(s.seen.length, 3, 'the injected CLI reached the socket');
    assert.equal(s.seen[2].cli, false);
  } finally {
    await s.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** pid of the running Voice daemon, from /proc (read only), or null. */
function voiceDaemonPid() {
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const argv = readFileSync(`/proc/${d}/cmdline`, 'latin1').split('\0');
      if (argv[0] === VENV_PY && argv.includes(`${VOICE_ROOT}/bootstrap.py`) && argv.includes('daemon')) return Number(d);
    } catch { /* gone */ }
  }
  return null;
}

test('real Voice: the running Voice daemon passes the Voice check (read from /proc only)', { skip: !voiceDaemonPid() && 'Voice is not running' }, () => {
  const pid = voiceDaemonPid();
  assert.equal(isVoicePeer({ pid }), true);
  assert.equal(isHubPeer({ pid }), false);
  assert.equal(isCliPeer({ pid }), false);
});

test('real Voice venv python that is not the daemon is refused, even with the same argv shape', { skip: !VOICE_INSTALLED && 'Voice is not installed' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-peer-'));
  const fake = join(root, 'bootstrap.py');
  writeFileSync(fake, 'import time\ntime.sleep(10)\n');
  const kids = [
    spawn(VENV_PY, ['-I', '-S', '-B', '-c', 'import time; time.sleep(10)'], { stdio: 'ignore' }),
    spawn(VENV_PY, ['-I', '-S', '-B', fake, 'daemon'], { stdio: 'ignore' }),
    spawn('/bin/bash', ['-c', `exec -a ${VENV_PY} /usr/bin/sleep 10`], { stdio: 'ignore' }),
  ];
  try {
    await new Promise((r) => setTimeout(r, 300));
    for (const k of kids) assert.equal(isVoicePeer({ pid: k.pid }), false, String(k.spawnargs));
  } finally {
    for (const k of kids) k.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
});
