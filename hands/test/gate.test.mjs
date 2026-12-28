import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

import { check, watchDuringRun, parseHyprEvent, debuggingBlockedByPolicy } from '../lib/cdp/gate.mjs';
import { readActivePort, probe, parseSs, listenAddrs, demoChromePid, isDemoChromeArgs, cmdlineOf } from '../lib/cdp/discover.mjs';

const PORT = 41567;
const BPATH = '/devtools/browser/8c1e-aa';
const PID = 26064;

/** A temp state tree with the flags, port file and policy dir; fakes for ss, /proc and fetch. */
function world(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hands-gate-'));
  const env = { HOME: dir, XDG_STATE_HOME: join(dir, 'state'), MASLOW_HANDS_LOCK_POLICY: join(dir, 'policies', 'managed', 'kiosk-lock.json') };
  const profile = join(env.XDG_STATE_HOME, 'kiosk', 'demo-chrome');
  mkdirSync(profile, { recursive: true });
  mkdirSync(join(env.XDG_STATE_HOME, 'omarchy', 'toggles'), { recursive: true });
  mkdirSync(join(dir, 'policies', 'managed'), { recursive: true });
  writeFileSync(join(dir, 'policies', 'managed', 'omarchy.json'), '{"DefaultBrowserSettingEnabled": false}');
  if (over.presenter !== false) writeFileSync(join(env.XDG_STATE_HOME, 'omarchy', 'toggles', 'presenter'), '');
  if (over.handsFlag !== false) writeFileSync(join(env.XDG_STATE_HOME, 'kiosk', 'presenter-hands'), '');
  if (over.lock) writeFileSync(env.MASLOW_HANDS_LOCK_POLICY, '{"URLBlocklist":["*"]}');
  if (over.policy) writeFileSync(join(dir, 'policies', 'managed', 'x.json'), JSON.stringify(over.policy));
  if (over.portFile !== false) writeFileSync(join(profile, 'DevToolsActivePort'), over.portFile ?? `${PORT}\n${BPATH}\n`);

  const listen = over.listen ?? [`127.0.0.1:${PORT}`];
  const pids = over.pids ?? [PID];
  const users = pids.length ? ` users:(${pids.map((p) => `("chrome",pid=${p},fd=67)`).join(',')})` : '';
  const execCalls = [];
  const execFile = async (file, args) => {
    execCalls.push([file, ...args]);
    assert.equal(file, 'ss');
    const withP = args[0] === '-ltnpH';
    return listen.map((a) => `LISTEN 0      10     ${a}      0.0.0.0:*${withP ? users : ''}`).join('\n') + '\n';
  };
  const args = over.args ?? ['/opt/google/chrome/chrome', `--user-data-dir=${profile}`, '--class=kiosk-demo', '--remote-debugging-port=0', '--app=https://excalidraw.com/'];
  const fs = {
    readFileSync: (p, enc) => (String(p).startsWith('/proc/') ? (String(p) === `/proc/${PID}/cmdline` ? args.join('\0') + '\0' : (() => { throw new Error('ENOENT'); })()) : readFileSync(p, enc)),
    readdirSync,
  };
  const wsUrl = over.wsUrl ?? `ws://127.0.0.1:${PORT}${BPATH}`;
  const fetchCalls = [];
  const fetch = async (url, init) => {
    fetchCalls.push([url, init]);
    if (over.fetchFails) throw new Error('ECONNREFUSED');
    return { ok: true, text: async () => JSON.stringify({ Browser: 'Chrome/158.0', webSocketDebuggerUrl: wsUrl }) };
  };
  return { dir, env, profile, deps: { env, fs, execFile, fetch }, execCalls, fetchCalls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function gateWith(over) {
  const w = world(over);
  try {
    return await check(w.deps);
  } finally {
    w.cleanup();
  }
}

test('gate: all checks pass on a loopback demo Chrome', async () => {
  const w = world();
  try {
    assert.deepEqual(await check(w.deps), { ok: true, port: PORT, wsUrl: `ws://127.0.0.1:${PORT}${BPATH}`, pid: PID });
    assert.equal(w.fetchCalls[0][0], `http://127.0.0.1:${PORT}/json/version`);
    assert.equal(w.fetchCalls[0][1].redirect, 'error');
  } finally {
    w.cleanup();
  }
});

test('gate: 0.0.0.0 listener -> not_loopback', async () => {
  assert.deepEqual(await gateWith({ listen: [`0.0.0.0:${PORT}`] }), { ok: false, reason: 'not_loopback' });
});

test('gate: any non-127.0.0.1 address (*, [::], an extra one) -> not_loopback', async () => {
  assert.equal((await gateWith({ listen: [`*:${PORT}`] })).reason, 'not_loopback');
  assert.equal((await gateWith({ listen: [`[::]:${PORT}`] })).reason, 'not_loopback');
  assert.equal((await gateWith({ listen: [`127.0.0.1:${PORT}`, `192.168.1.5:${PORT}`] })).reason, 'not_loopback');
});

test('gate: --remote-debugging-address or --remote-allow-origins in the cmdline -> not_loopback', async () => {
  const base = (p) => ['/opt/google/chrome/chrome', `--user-data-dir=${p}`, '--class=kiosk-demo'];
  for (const flag of ['--remote-debugging-address=127.0.0.1', '--remote-allow-origins=*']) {
    const w = world();
    try {
      const fs = { ...w.deps.fs, readFileSync: (p, enc) => (String(p).startsWith('/proc/') ? [...base(w.profile), flag].join('\0') : readFileSync(p, enc)) };
      assert.equal((await check({ ...w.deps, fs })).reason, 'not_loopback', flag);
    } finally {
      w.cleanup();
    }
  }
});

test('gate: presenter flag, hands flag and browser lock, in that order', async () => {
  assert.equal((await gateWith({ presenter: false, handsFlag: false, lock: true })).reason, 'presenter_off');
  assert.equal((await gateWith({ handsFlag: false, lock: true })).reason, 'hands_flag_off');
  assert.equal((await gateWith({ lock: true })).reason, 'lock_on');
});

test('gate: a policy that disables DevTools or remote debugging -> cdp_blocked_by_policy', async () => {
  assert.equal((await gateWith({ policy: { DeveloperToolsAvailability: 2 } })).reason, 'cdp_blocked_by_policy');
  assert.equal((await gateWith({ policy: { RemoteDebuggingAllowed: false } })).reason, 'cdp_blocked_by_policy');
  assert.equal((await gateWith({ policy: { DeveloperToolsAvailability: 1 } })).ok, true);
});

test('gate: missing or malformed DevToolsActivePort -> no_port', async () => {
  assert.equal((await gateWith({ portFile: false })).reason, 'no_port');
  assert.equal((await gateWith({ portFile: 'abc\n/devtools/browser/x\n' })).reason, 'no_port');
  assert.equal((await gateWith({ portFile: '99999\n/devtools/browser/x\n' })).reason, 'no_port');
  assert.equal((await gateWith({ portFile: `${PORT}\n/json/evil\n` })).reason, 'no_port');
});

test('gate: port not answering, or answering for another browser -> stale_port', async () => {
  assert.equal((await gateWith({ fetchFails: true })).reason, 'stale_port');
  assert.equal((await gateWith({ wsUrl: `ws://127.0.0.1:${PORT}/devtools/browser/other` })).reason, 'stale_port');
  assert.equal((await gateWith({ wsUrl: `ws://evil.example:${PORT}${BPATH}` })).reason, 'stale_port');
  assert.equal((await gateWith({ listen: [] })).reason, 'stale_port');
});

test('gate: listener is not demo Chrome -> not_demo_chrome', async () => {
  assert.equal((await gateWith({ args: ['/opt/google/chrome/chrome', '--user-data-dir=/elsewhere', '--class=kiosk-demo'] })).reason, 'not_demo_chrome');
  const w = world();
  try {
    const payload = ['/opt/google/chrome/chrome', `--user-data-dir=${w.profile}`, '--class=kiosk-payload'];
    const fs = { ...w.deps.fs, readFileSync: (p, enc) => (String(p).startsWith('/proc/') ? payload.join('\0') : readFileSync(p, enc)) };
    assert.equal((await check({ ...w.deps, fs })).reason, 'not_demo_chrome');
  } finally {
    w.cleanup();
  }
  assert.equal((await gateWith({ pids: [] })).reason, 'not_demo_chrome');
  assert.equal((await gateWith({ pids: [PID, 4242] })).reason, 'not_demo_chrome', 'every owning pid must be demo Chrome');
});

test('gate: desktop profile, no flags: only a browser this engine launched passes (HUB-PLAN Phase 2 item 7)', async () => {
  const mine = (pid) => pid === PID;
  const w = world({ presenter: false, handsFlag: false });
  try {
    assert.equal((await check({ ...w.deps, profile: 'desktop', launched: mine })).ok, true);
    assert.equal((await check({ ...w.deps, profile: 'desktop', launched: () => false })).reason, 'presenter_off', 'not ours');
    assert.equal((await check({ ...w.deps, profile: 'desktop' })).reason, 'presenter_off', 'no launcher');
    assert.equal((await check({ ...w.deps, profile: 'kiosk', launched: mine })).reason, 'presenter_off', 'kiosk: flags as before');
    assert.equal((await check({ ...w.deps, launched: mine })).reason, 'presenter_off', 'no profile: flags as before');
    // the Omarchy kiosk toggle wins over profile: desktop
    writeFileSync(join(w.env.XDG_STATE_HOME, 'omarchy', 'toggles', 'kiosk'), '');
    assert.equal((await check({ ...w.deps, profile: 'desktop', launched: mine })).reason, 'presenter_off');
  } finally {
    w.cleanup();
  }
  // every other check still runs for our own browser
  const lock = world({ presenter: false, handsFlag: false, lock: true });
  try {
    assert.equal((await check({ ...lock.deps, profile: 'desktop', launched: mine })).reason, 'lock_on');
  } finally {
    lock.cleanup();
  }
  const wide = world({ presenter: false, handsFlag: false, listen: [`0.0.0.0:${PORT}`] });
  try {
    assert.equal((await check({ ...wide.deps, profile: 'desktop', launched: mine })).reason, 'not_loopback');
  } finally {
    wide.cleanup();
  }
  // nothing up yet: the flag reason, which the launcher treats as "start one"
  const none = world({ presenter: false, handsFlag: false, portFile: false });
  try {
    assert.equal((await check({ ...none.deps, profile: 'desktop', launched: mine })).reason, 'presenter_off');
  } finally {
    none.cleanup();
  }
  // with the flags on, a hand-started browser passes on the desktop profile as before
  assert.equal((await gateWith({})).ok, true);
});

// ---------------------------------------------------------------- discover pieces

test('discover: parseSs reads local addresses and pids for one port only', () => {
  const text = [
    `LISTEN 0      10     127.0.0.1:${PORT}      0.0.0.0:*    users:(("chrome",pid=${PID},fd=67))`,
    'LISTEN 0      10     127.0.0.1:8673      0.0.0.0:*',
    `LISTEN 0      10     [::1]:${PORT}      [::]:*`,
  ].join('\n');
  assert.deepEqual(parseSs(text, PORT), [{ addr: `127.0.0.1:${PORT}`, pids: [PID] }, { addr: `[::1]:${PORT}`, pids: [] }]);
});

test('discover: listenAddrs and demoChromePid pass the port as an ss filter, never via a shell', async () => {
  const w = world();
  try {
    assert.deepEqual(await listenAddrs(PORT, w.deps), [`127.0.0.1:${PORT}`]);
    assert.deepEqual(w.execCalls[0], ['ss', '-ltnH', `sport = :${PORT}`]);
    const r = await demoChromePid(PORT, { ...w.deps, profile: w.profile });
    assert.equal(r.ok, true);
    assert.equal(r.pid, PID);
    assert.deepEqual(w.execCalls[1], ['ss', '-ltnpH', `sport = :${PORT}`]);
    assert.deepEqual(await listenAddrs(0, w.deps), []);
  } finally {
    w.cleanup();
  }
});

test('discover: isDemoChromeArgs needs the exact profile and kiosk-demo class', () => {
  assert.equal(isDemoChromeArgs(['c', '--user-data-dir=/p/demo-chrome/', '--class=kiosk-demo'], '/p/demo-chrome'), true);
  assert.equal(isDemoChromeArgs(['c', '--user-data-dir=/p/demo-chrome-x', '--class=kiosk-demo'], '/p/demo-chrome'), false);
  assert.equal(isDemoChromeArgs(['c', '--user-data-dir=/p/demo-chrome'], '/p/demo-chrome'), false);
  assert.equal(isDemoChromeArgs(['c', '--user-data-dir=/p/demo-chrome', '--user-data-dir=/q', '--class=kiosk-demo'], '/p/demo-chrome'), false);
  assert.equal(isDemoChromeArgs(null, '/p'), false);
});

test('discover: readActivePort and probe validate what they read', async () => {
  const w = world();
  try {
    assert.deepEqual(readActivePort(w.profile), { port: PORT, browserPath: BPATH });
    assert.equal(readActivePort(join(w.dir, 'nope')), null);
  } finally {
    w.cleanup();
  }
  const resp = (body, ok = true) => async () => ({ ok, text: async () => body });
  assert.equal(await probe(PORT, { fetch: resp('not json') }), null);
  assert.equal(await probe(PORT, { fetch: resp('{}', false) }), null);
  assert.equal(await probe(PORT, { fetch: resp('x'.repeat(20000)) }), null);
  assert.equal(await probe(PORT, { fetch: resp(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:1${PORT}${BPATH}` })) }), null);
  assert.equal(await probe(PORT, { fetch: resp(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}${BPATH}?x=1` })) }), null);
  assert.equal((await probe(PORT, { fetch: resp(JSON.stringify({ Browser: 'Chrome', webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}${BPATH}` })) })).browserPath, BPATH);
  assert.equal(await probe(-1, { fetch: resp('{}') }), null);
});

test('gate: debuggingBlockedByPolicy ignores broken files', () => {
  const w = world();
  try {
    writeFileSync(join(w.dir, 'policies', 'managed', 'broken.json'), '{nope');
    assert.equal(debuggingBlockedByPolicy({ env: w.env }), false);
  } finally {
    w.cleanup();
  }
  assert.equal(debuggingBlockedByPolicy({ env: { MASLOW_HANDS_LOCK_POLICY: '/nonexistent/dir/x.json' } }), false);
});

// ---------------------------------------------------------------- watchDuringRun

test('gate: parseHyprEvent', () => {
  assert.deepEqual(parseHyprEvent('workspace>>1'), { event: 'workspace', data: '1' });
  assert.deepEqual(parseHyprEvent('focusedmon>>eDP-1,7'), { event: 'focusedmon', data: 'eDP-1,7' });
  assert.equal(parseHyprEvent('garbage'), null);
});

test('gate: watchDuringRun forwards Hyprland events and flag changes, and stops after close', async () => {
  const w = world();
  try {
    const sock = new EventEmitter();
    let destroyed = false;
    sock.destroy = () => { destroyed = true; };
    const watchers = [];
    const watch = (dir, opts, fn) => {
      const ww = new EventEmitter();
      ww.close = () => { ww.closed = true; };
      watchers.push({ dir, fn, ww });
      return ww;
    };
    const events = [];
    const h = watchDuringRun((ev) => events.push(ev), { env: w.env, socketPath: '/r/hypr/x/.socket2.sock', connect: () => sock, watch });
    sock.emit('data', 'workspace>>7\nfocusedmon>>eDP-');
    sock.emit('data', '1,1\n');
    // the two flags live in different directories
    assert.equal(watchers.length, 2);
    const flagsDir = watchers.find((x) => x.dir.endsWith('kiosk'));
    rmSync(join(w.env.XDG_STATE_HOME, 'kiosk', 'presenter-hands'));
    flagsDir.fn('rename', 'presenter-hands');
    flagsDir.fn('rename', 'demo-chrome'); // unrelated file in the same dir
    assert.deepEqual(events, [
      { kind: 'hypr', event: 'workspace', data: '7' },
      { kind: 'hypr', event: 'focusedmon', data: 'eDP-1,1' },
      { kind: 'flag', flag: 'presenter_hands', present: false },
    ]);
    h.close();
    assert.equal(destroyed, true);
    assert.ok(watchers.every((x) => x.ww.closed));
    sock.emit('data', 'workspace>>1\n');
    assert.equal(events.length, 3);
  } finally {
    w.cleanup();
  }
});

test('gate: watchDuringRun reports a missing Hyprland socket as an error event', async () => {
  const events = [];
  const h = watchDuringRun((ev) => events.push(ev), { env: { XDG_STATE_HOME: '/nonexistent' }, socketPath: null, watch: () => { throw new Error('ENOENT'); } });
  await new Promise((r) => setImmediate(r));
  h.close();
  assert.deepEqual(events.map((e) => e.kind), ['error', 'error', 'error']);
});

test('gate: watchDuringRun reports a Hyprland socket that ends, once, and a vanished flag directory', () => {
  const sock = new EventEmitter();
  sock.destroy = () => sock.emit('close');
  const watchers = [];
  const watch = () => {
    const ww = new EventEmitter();
    ww.close = () => ww.emit('close');
    watchers.push(ww);
    return ww;
  };
  const events = [];
  const h = watchDuringRun((ev) => events.push(ev), { env: { XDG_STATE_HOME: '/s', XDG_RUNTIME_DIR: '/r' }, socketPath: '/r/s.sock', connect: () => sock, watch });
  sock.emit('end');
  sock.emit('close');
  assert.deepEqual(events, [{ kind: 'error', what: 'hypr' }]);
  watchers[0].emit('close');
  assert.deepEqual(events.at(-1), { kind: 'error', what: 'flag' });
  const n = events.length;
  h.close();
  assert.equal(events.length, n, 'our own close is not reported');
});

test('gate: probe stops reading /json/version past 16 KB', async () => {
  let pulled = 0;
  const stream = new ReadableStream({
    pull(c) {
      pulled++;
      if (pulled > 1000) return c.close();
      c.enqueue(new Uint8Array(4096).fill(32));
    },
  });
  assert.equal(await probe(PORT, { fetch: async () => new Response(stream) }), null);
  assert.ok(pulled < 20, `read ${pulled} chunks`);
});

test('discover: cmdlineOf reads Chrome\'s rewritten, space-joined argv (H21 live finding)', () => {
  const joined = '/opt/google/chrome/chrome --ozone-platform=wayland --user-data-dir=/p/demo-chrome --class=kiosk-demo --remote-debugging-port=0 --app=https://excalidraw.com/';
  const fs = { readFileSync: () => joined };
  const args = cmdlineOf(42, { fs });
  assert.deepEqual(args.slice(0, 2), ['/opt/google/chrome/chrome', '--ozone-platform=wayland']);
  assert.equal(isDemoChromeArgs(args, '/p/demo-chrome'), true);
  // the normal NUL-separated form is unchanged, spaces inside one argument kept
  assert.deepEqual(cmdlineOf(42, { fs: { readFileSync: () => 'a b\0--x\0' } }), ['a b', '--x']);
  assert.deepEqual(cmdlineOf(42, { fs: { readFileSync: () => 'single arg\0' } }), ['single arg']);
});
