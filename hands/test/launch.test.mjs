// HUB-PLAN Phase 2 item 7: the engine's own Hands browser (lib/cdp/launch.mjs). Never starts
// Chrome: the spawner is fake, and "Chrome" is a DevToolsActivePort file it writes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, statSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

import { createLauncher, findBrowser, chromeArgs, waylandDisplay, profileInUse, kioskToggleFlag, ownBrowserRecord, DEMO_WS, DEFAULT_URL, PACKAGED_DEFAULT_URL, defaultUrl } from '../lib/cdp/launch.mjs';
import { HANDS_START_PAGE, isStartPage } from '../lib/cdp/follow.mjs';

const BPATH = '/devtools/browser/8c1e-aa';

/** A temp HOME, a fake browser on PATH and a fake spawner that "starts Chrome". */
function world(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hands-launch-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const env = { HOME: dir, XDG_STATE_HOME: join(dir, 'state'), XDG_RUNTIME_DIR: join(dir, 'run'), PATH: `/nowhere:${bin}`, WAYLAND_DISPLAY: 'wayland-1', SECRET_KEY: 'x', ...over.env };
  mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true });
  const profile = join(env.XDG_STATE_HOME, 'kiosk', 'demo-chrome');
  const browsers = over.browsers ?? ['chromium'];
  const access = (p) => {
    if (!browsers.some((b) => p === join(bin, b))) throw new Error('ENOENT');
  };
  const spawns = [];
  const focused = [];
  let nextPid = 5000;
  const spawn = (file, args, opts) => {
    const child = new EventEmitter();
    child.pid = over.pid === undefined ? nextPid++ : over.pid;
    child.unref = () => { child.unrefd = true; };
    spawns.push({ file, args, opts, child });
    if (over.writes !== false) setImmediate(() => writeFileSync(join(profile, 'DevToolsActivePort'), `41567\n${BPATH}\n`));
    if (over.exits) setImmediate(() => child.emit('exit', 1));
    return child;
  };
  const launcher = createLauncher({ env, spawn, access, fs: over.fs, focusWorkspace: async (ws) => { focused.push(ws); }, sleep: () => new Promise((r) => setImmediate(r)), now: () => 1234 });
  return { dir, env, bin, profile, launcher, spawns, focused, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('launch: findBrowser follows hands-chrome order on PATH', () => {
  const env = { PATH: '/a:relative:/b' };
  const have = new Set(['/b/chromium', '/b/google-chrome']);
  const access = (p) => { if (!have.has(p)) throw new Error('ENOENT'); };
  assert.equal(findBrowser({ env, access }), '/b/google-chrome');
  have.add('/a/google-chrome-stable');
  assert.equal(findBrowser({ env, access }), '/a/google-chrome-stable');
  assert.equal(findBrowser({ env: { PATH: 'relative' }, access: () => {} }), null, 'relative PATH entries are never used');
  assert.equal(findBrowser({ env: {}, access }), null);
});

// laptop/hands-chrome is in img-kiosk-nyc-config only; maslow-os hands/ leaves the laptop kit out.
test('launch: chromeArgs are hands-chrome start\'s, loopback-only DevTools and no widening flag',
  { skip: !existsSync(new URL('../laptop/hands-chrome', import.meta.url)) && 'laptop kit not in this tree' }, () => {
  const src = readFileSync(new URL('../laptop/hands-chrome', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf('setsid -f "$browser"'), src.indexOf('>/dev/null 2>&1 </dev/null'));
  const fromScript = [...block.matchAll(/(--[a-z-]+(?:=[^\s\\]+)?)/g)].map((m) => m[1]
    .replace('"$DEMO_PROFILE"', '/p').replace('"$url"', 'https://x.example/'));
  const args = chromeArgs('/p', 'https://x.example/');
  assert.deepEqual(args, fromScript);
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.ok(!args.some((a) => a.startsWith('--remote-debugging-address') || a.startsWith('--remote-allow-origins')));
});

test('launch: starts the Hands browser in a user scope and waits for DevToolsActivePort', async () => {
  const w = world();
  try {
    const r = await w.launcher.launch();
    assert.deepEqual(r, { ok: true, pid: 5000, port: 41567 });
    assert.equal(w.spawns.length, 1);
    const { file, args, opts, child } = w.spawns[0];
    assert.equal(file, 'systemd-run');
    assert.deepEqual(args.slice(0, 5), ['--user', '--scope', '--quiet', '--unit=hands-browser-1234', '--']);
    assert.equal(args[5], join(w.bin, 'chromium'));
    assert.deepEqual(args.slice(6), chromeArgs(w.profile, DEFAULT_URL));
    assert.equal(opts.detached, true);
    assert.equal(opts.stdio, 'ignore');
    assert.equal(opts.env.WAYLAND_DISPLAY, 'wayland-1');
    assert.equal(opts.env.XDG_RUNTIME_DIR, w.env.XDG_RUNTIME_DIR);
    assert.equal(opts.env.SECRET_KEY, undefined, 'only the session environment is passed');
    assert.equal(child.unrefd, true);
    assert.deepEqual(w.focused, [DEMO_WS]);
    assert.equal(statSync(w.profile).mode & 0o777, 0o700);
    assert.equal(w.launcher.launched(5000), true);
    assert.equal(w.launcher.launched(5001), false);
  } finally {
    w.cleanup();
  }
});

test('launch: a stale port file is removed first, so the wait does not end on a dead port', async () => {
  const w = world({ writes: false });
  try {
    mkdirSync(w.profile, { recursive: true });
    writeFileSync(join(w.profile, 'DevToolsActivePort'), `40000\n${BPATH}\n`);
    const r = await w.launcher.launch();
    assert.deepEqual(r, { ok: false, reason: 'launch_timeout' });
    assert.equal(existsSync(join(w.profile, 'DevToolsActivePort')), false);
    assert.equal(w.launcher.launched(5000), false, 'a browser that never answered is not ours to trust');
  } finally {
    w.cleanup();
  }
});

test('launch: refusals: no browser, no display, bad URL, profile in use, early exit', async () => {
  const none = world({ browsers: [] });
  try {
    assert.deepEqual(await none.launcher.launch(), { ok: false, reason: 'no_browser' });
    assert.equal(none.spawns.length, 0);
  } finally {
    none.cleanup();
  }
  const nodisp = world({ env: { WAYLAND_DISPLAY: undefined } });
  try {
    assert.deepEqual(await nodisp.launcher.launch(), { ok: false, reason: 'no_display' });
    // a user service that started before the session exported it: the runtime dir's socket
    writeFileSync(join(nodisp.env.XDG_RUNTIME_DIR, 'wayland-0'), '');
    writeFileSync(join(nodisp.env.XDG_RUNTIME_DIR, 'wayland-0.lock'), '');
    assert.equal((await nodisp.launcher.launch()).ok, true);
    assert.equal(nodisp.spawns[0].opts.env.WAYLAND_DISPLAY, 'wayland-0');
  } finally {
    nodisp.cleanup();
  }
  const w = world();
  try {
    assert.deepEqual(await w.launcher.launch({ url: 'file:///etc/passwd' }), { ok: false, reason: 'bad_url' });
    assert.deepEqual(await w.launcher.launch({ url: 'https://a b' }), { ok: false, reason: 'bad_url' });
    mkdirSync(w.profile, { recursive: true });
    symlinkSync(`host-${process.pid}`, join(w.profile, 'SingletonLock'));
    assert.deepEqual(await w.launcher.launch(), { ok: false, reason: 'browser_running' });
    assert.equal(w.spawns.length, 0);
  } finally {
    w.cleanup();
  }
  const dies = world({ writes: false, exits: true });
  try {
    assert.deepEqual(await dies.launcher.launch(), { ok: false, reason: 'launch_failed' });
  } finally {
    dies.cleanup();
  }
});

test('launch: profileInUse and waylandDisplay', () => {
  const fs = (target, live) => ({ readlinkSync: () => { if (!target) throw new Error('ENOENT'); return target; }, existsSync: (p) => p === `/proc/${live}` });
  assert.equal(profileInUse('/p', { fs: fs('host-42', 42) }), true);
  assert.equal(profileInUse('/p', { fs: fs('host-42', 43) }), false, 'a stale lock');
  assert.equal(profileInUse('/p', { fs: fs(null) }), false);
  assert.equal(waylandDisplay({ env: { WAYLAND_DISPLAY: 'wayland-1' } }), 'wayland-1');
  assert.equal(waylandDisplay({ env: { WAYLAND_DISPLAY: '../x' } }), null);
  assert.equal(waylandDisplay({ env: { XDG_RUNTIME_DIR: '/r' }, fs: { readdirSync: () => ['bus', 'wayland-2', 'wayland-1'] } }), 'wayland-1');
});

test('ensure: desktop profile launches once when no Hands browser is up, then asks the gate again', async () => {
  const w = world();
  try {
    let calls = 0;
    const gate = async () => (++calls === 1 ? { ok: false, reason: 'presenter_off' } : { ok: true, port: 41567, wsUrl: 'ws://x', pid: 5000 });
    // `fresh`: this ensure() launched it, so the run waits for its window (engine.mjs FRESH_WINDOW_WAIT_MS)
    assert.deepEqual(await w.launcher.ensure({ gate, profile: 'desktop' }), { ok: true, port: 41567, wsUrl: 'ws://x', pid: 5000, fresh: true });
    assert.equal(w.spawns.length, 1);
    assert.equal(calls, 2);
    // a browser already up is not fresh
    assert.deepEqual(await w.launcher.ensure({ gate, profile: 'desktop' }), { ok: true, port: 41567, wsUrl: 'ws://x', pid: 5000 });
    // two runs at once share one launch
    const w2 = world();
    try {
      const down = async () => ({ ok: false, reason: 'no_port' });
      const [a, b] = await Promise.all([w2.launcher.ensure({ gate: down, profile: 'desktop' }), w2.launcher.ensure({ gate: down, profile: 'desktop' })]);
      assert.equal(w2.spawns.length, 1);
      assert.equal(a.reason, 'no_port');
      assert.equal(b.reason, 'no_port');
    } finally {
      w2.cleanup();
    }
  } finally {
    w.cleanup();
  }
});

test('ensure: a kiosk never launches (profile kiosk, kiosk toggle flag, or a gate reason a launch cannot fix)', async () => {
  const w = world();
  try {
    const off = async () => ({ ok: false, reason: 'presenter_off' });
    assert.deepEqual(await w.launcher.ensure({ gate: off, profile: 'kiosk' }), { ok: false, reason: 'presenter_off' });
    assert.deepEqual(await w.launcher.ensure({ gate: off, profile: undefined }), { ok: false, reason: 'presenter_off' });
    for (const reason of ['lock_on', 'cdp_blocked_by_policy', 'not_loopback', 'not_demo_chrome']) {
      assert.deepEqual(await w.launcher.ensure({ gate: async () => ({ ok: false, reason }), profile: 'desktop' }), { ok: false, reason });
    }
    mkdirSync(join(w.env.XDG_STATE_HOME, 'omarchy', 'toggles'), { recursive: true });
    writeFileSync(kioskToggleFlag(w.env), '');
    assert.deepEqual(await w.launcher.ensure({ gate: off, profile: 'desktop' }), { ok: false, reason: 'presenter_off' });
    assert.equal(w.spawns.length, 0);
  } finally {
    w.cleanup();
  }
});

test('ensure: a failed launch reports its own reason', async () => {
  const w = world({ browsers: [] });
  try {
    assert.deepEqual(await w.launcher.ensure({ gate: async () => ({ ok: false, reason: 'no_port' }), profile: 'desktop' }), { ok: false, reason: 'no_browser' });
  } finally {
    w.cleanup();
  }
});

test('launched: a browser an earlier engine started is still ours after a restart, while /proc agrees', async () => {
  const w = world();
  try {
    assert.equal((await w.launcher.launch()).ok, true);
    const rec = ownBrowserRecord(w.env);
    assert.deepEqual(JSON.parse(readFileSync(rec, 'utf8')), { pid: 5000, unit: 'hands-browser-1234' });
    assert.equal(statSync(rec).mode & 0o777, 0o600);

    // The engine restarts: a new launcher, same state, the browser still running as pid 5000.
    const proc = {
      '/proc/5000/cmdline': ['/opt/google/chrome/chrome', ...chromeArgs(w.profile, DEFAULT_URL)].join('\0'),
      '/proc/5000/cgroup': '0::/user.slice/user-1000.slice/user@1000.service/app.slice/hands-browser-1234.scope\n',
    };
    const fs = { readFileSync: (p, enc) => {
      if (String(p).startsWith('/proc/')) {
        if (!(p in proc)) throw new Error('ENOENT');
        return proc[p];
      }
      return readFileSync(p, enc);
    } };
    const next = createLauncher({ env: w.env, fs, spawn: () => assert.fail('no second browser') });
    assert.equal(next.launched(5000), true);
    assert.equal(next.launched(5001), false, 'only the recorded pid');
    const gate = async () => (next.launched(5000) ? { ok: true, port: 41567, wsUrl: 'ws://x', pid: 5000 } : { ok: false, reason: 'presenter_off' });
    assert.equal((await next.ensure({ gate, profile: 'desktop' })).ok, true);

    proc['/proc/5000/cgroup'] = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/other.scope\n';
    assert.equal(next.launched(5000), false, 'a reused pid in another scope');
    proc['/proc/5000/cgroup'] = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/hands-browser-1234.scope\n';
    proc['/proc/5000/cmdline'] = ['/usr/bin/chromium', '--user-data-dir=/elsewhere', '--class=kiosk-demo'].join('\0');
    assert.equal(next.launched(5000), false, 'not demo Chrome any more');
    delete proc['/proc/5000/cmdline'];
    assert.equal(next.launched(5000), false, 'the browser is gone');

    writeFileSync(rec, JSON.stringify({ pid: 5000, unit: '../evil' }));
    proc['/proc/5000/cmdline'] = ['/opt/google/chrome/chrome', ...chromeArgs(w.profile, DEFAULT_URL)].join('\0');
    assert.equal(next.launched(5000), false, 'a record with a unit name the launcher never writes');
    rmSync(rec);
    assert.equal(next.launched(5000), false, 'no record');
  } finally {
    w.cleanup();
  }
});

test('launched: a launch that never answered leaves no record', async () => {
  const w = world({ writes: false });
  try {
    assert.equal((await w.launcher.launch()).ok, false);
    assert.equal(existsSync(ownBrowserRecord(w.env)), false);
  } finally {
    w.cleanup();
  }
});

test('launch: the packaged engine opens a blank page, never the laptop mock ERP origin', async () => {
  assert.equal(defaultUrl(false), DEFAULT_URL);
  // 2026-12-25: Chrome refuses --app=about:blank and opens a normal window on chrome://newtab/;
  // a data: page opens as an app window ("Maslow Hands"), which runs.mjs treats as blank on a desktop
  assert.equal(defaultUrl(true), HANDS_START_PAGE);
  assert.ok(HANDS_START_PAGE.startsWith('data:text/html,') && isStartPage(PACKAGED_DEFAULT_URL));
  assert.ok(chromeArgs('/p', PACKAGED_DEFAULT_URL).includes(`--app=${HANDS_START_PAGE}`));
  assert.ok(!chromeArgs('/p', PACKAGED_DEFAULT_URL).some((a) => a === '--app=about:blank'));
  assert.equal(defaultUrl(), DEFAULT_URL, 'a source checkout keeps the mock ERP default');
  const w = world();
  try {
    const launcher = createLauncher({ env: w.env, spawn: (...a) => { const c = new EventEmitter(); c.pid = 6000; c.unref = () => {}; w.spawns.push({ args: a[1] }); setImmediate(() => writeFileSync(join(w.profile, 'DevToolsActivePort'), `41567\n${BPATH}\n`)); return c; },
      access: (p) => { if (p !== join(w.bin, 'chromium')) throw new Error('ENOENT'); }, focusWorkspace: async () => {},
      sleep: () => new Promise((r) => setImmediate(r)), now: () => 1234, defaultUrl: PACKAGED_DEFAULT_URL });
    const r = await launcher.launch();
    assert.equal(r.ok, true);
    assert.deepEqual(w.spawns[0].args.slice(6), chromeArgs(w.profile, HANDS_START_PAGE));
    assert.ok(!w.spawns[0].args.some((a) => a.includes('8765')));
  } finally {
    w.cleanup();
  }
});
