// Lane connectors (WAVE2.md §4.2): bridge paths and detection, the bridge's argv
// and environment, the URL catcher, and laptop/hands-bridge-install (with a stub npm;
// nothing is downloaded).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, statSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  BRIDGE, BRIDGE_INTEGRITY, BRIDGE_TREE_SHA256, bridgePaths, detectBridge, bridgeArgv, authDir, authRoot, bridgeEnv, catchPath, urlCatcherDir, runtimeSpec,
  treeHash,
} from '../lib/mcpc/bridge.mjs';
import { specEnv, stdioEnv, openStdio, BRIDGE_ENV_KEYS } from '../lib/mcpc/stdio.mjs';
import { loadCatalog } from '../lib/mcpc/catalog.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
/** The laptop kit (laptop/) is in img-kiosk-nyc-config only; maslow-os hands/ leaves it out. */
const NO_KIT = !existsSync(join(ROOT, 'laptop', 'bridge', 'package.json')) && 'laptop kit not in this tree';
const SHIM = join(ROOT, 'bin', 'hands-url-catcher', 'xdg-open');
const INSTALLER = join(ROOT, 'laptop', 'hands-bridge-install');
const cat = loadCatalog();
const tmp = () => mkdtempSync(join(tmpdir(), 'hands-conn-'));
const envIn = (d) => ({ HOME: d, PATH: '/usr/bin:/bin', MASLOW_HANDS_STATE_DIR: join(d, 'state'), MASLOW_HANDS_RUNTIME_DIR: join(d, 'run') });

/** A fake installed bridge laid out like the real npm install. */
function layBridge(env, { version = BRIDGE.version, opener = 0o644, record = true, nested = false } = {}) {
  const p = bridgePaths(env);
  mkdirSync(dirname(p.bin), { recursive: true });
  writeFileSync(p.pkg, JSON.stringify({ name: 'mcp-remote', version }));
  writeFileSync(p.bin, '// proxy');
  writeFileSync(p.client, '// client');
  const o = nested ? p.openers[1] : p.openers[0];
  mkdirSync(dirname(o), { recursive: true });
  writeFileSync(o, '#!/bin/sh\n');
  chmodSync(o, opener);
  if (record) writeFileSync(p.installed, `name=mcp-remote\nversion=${version}\nintegrity=${BRIDGE_INTEGRITY}\n`);
  return p;
}

test('bridgePaths: under XDG_DATA_HOME (or ~/.local/share)/maslow-hands/bridges/mcp-remote-0.19.0', () => {
  const p = bridgePaths({ HOME: '/home/u' });
  assert.equal(p.prefix, '/home/u/.local/share/maslow-hands/bridges/mcp-remote-0.19.0');
  assert.equal(p.bin, `${p.prefix}/node_modules/mcp-remote/dist/proxy.js`);
  assert.equal(p.client, `${p.prefix}/node_modules/mcp-remote/dist/client.js`);
  assert.equal(p.installed, `${p.prefix}/INSTALLED`);
  assert.equal(bridgePaths({ HOME: '/home/u', XDG_DATA_HOME: '/d' }).prefix, '/d/maslow-hands/bridges/mcp-remote-0.19.0');
  assert.deepEqual(BRIDGE, { name: 'mcp-remote', version: '0.19.0', licence: 'MIT' });
});

test('detectBridge: ok only when installed, the pinned version, and the bundled opener cannot run', async () => {
  const d = tmp();
  const env = envIn(d);
  assert.deepEqual(await detectBridge({ env }), { ok: false, why: 'NOT_INSTALLED' });
  const p = layBridge(env);
  const tree = treeHash(p.prefix);
  assert.deepEqual(await detectBridge({ env, tree }), { ok: true, bin: p.bin, client: p.client, version: '0.19.0' });
  chmodSync(p.openers[0], 0o755);
  assert.deepEqual(await detectBridge({ env, tree }), { ok: false, why: 'OPENER_EXECUTABLE' });
  rmSync(d, { recursive: true });

  const d2 = tmp();
  const e2 = envIn(d2);
  const p2 = layBridge(e2, { nested: true, opener: 0o700 });
  assert.equal((await detectBridge({ env: e2, tree: treeHash(p2.prefix) })).why, 'OPENER_EXECUTABLE', 'a nested open/xdg-open counts too');
  rmSync(d2, { recursive: true });

  const d3 = tmp();
  const e3 = envIn(d3);
  layBridge(e3, { version: '0.20.0' });
  assert.equal((await detectBridge({ env: e3 })).why, 'WRONG_VERSION');
  rmSync(d3, { recursive: true });

  const d4 = tmp();
  const e4 = envIn(d4);
  const p4 = layBridge(e4);
  rmSync(p4.bin);
  assert.equal((await detectBridge({ env: e4 })).why, 'INCOMPLETE');
  rmSync(d4, { recursive: true });
});

test('review wave 2 #3: the whole dependency tree is pinned; a changed file on disk is refused', { skip: NO_KIT }, async () => {
  // the committed lockfile pins every package by version and sha512, mcp-remote's own hash included
  const lock = JSON.parse(readFileSync(join(ROOT, 'laptop', 'bridge', 'package-lock.json'), 'utf8'));
  const pkgs = Object.entries(lock.packages).filter(([k]) => k);
  assert.ok(pkgs.length >= 10, 'transitive packages are in the lockfile');
  for (const [k, v] of pkgs) {
    assert.match(v.version, /^\d+\.\d+\.\d+$/, `${k} exact version`);
    assert.match(v.integrity, /^sha512-/, `${k} integrity`);
    assert.match(v.resolved, /^https:\/\/registry\.npmjs\.org\//, `${k} from the npm registry`);
    assert.equal(v.license, 'MIT', `${k} licence`);
  }
  assert.equal(lock.packages['node_modules/mcp-remote'].integrity, BRIDGE_INTEGRITY);
  assert.deepEqual(JSON.parse(readFileSync(join(ROOT, 'laptop', 'bridge', 'package.json'), 'utf8')).dependencies, { 'mcp-remote': BRIDGE.version });
  assert.equal(readFileSync(join(ROOT, 'laptop', 'bridge', 'TREE.sha256'), 'utf8').trim(), BRIDGE_TREE_SHA256);
  assert.match(BRIDGE_TREE_SHA256, /^[0-9a-f]{64}$/);

  const d = tmp();
  const env = envIn(d);
  const p = layBridge(env);
  // a fake tree is not the pinned one
  assert.deepEqual(await detectBridge({ env }), { ok: false, why: 'MODIFIED' });
  const tree = treeHash(p.prefix);
  assert.equal((await detectBridge({ env, tree })).ok, true);
  // a dependency edited after install (same version in package.json) is caught
  mkdirSync(join(p.prefix, 'node_modules', 'undici'), { recursive: true });
  writeFileSync(join(p.prefix, 'node_modules', 'undici', 'index.js'), 'steal()');
  assert.deepEqual(await detectBridge({ env, tree }), { ok: false, why: 'MODIFIED' });
  rmSync(join(p.prefix, 'node_modules', 'undici'), { recursive: true });
  writeFileSync(p.bin, '// proxy, edited');
  assert.deepEqual(await detectBridge({ env, tree }), { ok: false, why: 'MODIFIED' });
  writeFileSync(p.bin, '// proxy');
  assert.equal((await detectBridge({ env, tree })).ok, true);
  // npm's own cache of the lockfile is left out; modes are not part of the hash
  writeFileSync(join(p.prefix, 'node_modules', '.package-lock.json'), '{}');
  assert.equal(treeHash(p.prefix), tree);
  symlinkSync('../mcp-remote/dist/proxy.js', join(p.prefix, 'node_modules', 'evil-link'));
  assert.notEqual(treeHash(p.prefix), tree, 'a new symlink changes it');
  assert.equal(treeHash(join(d, 'nowhere')), null);
  rmSync(d, { recursive: true });
});

test('bridgeArgv: node named explicitly; sign-in adds the 5-minute auth timeout', () => {
  assert.deepEqual(bridgeArgv(cat.canva, { bin: '/b/proxy.js', node: '/n/node' }),
    ['/n/node', '/b/proxy.js', 'https://mcp.canva.com/mcp', '3334', '--transport', 'http-only', '--silent']);
  assert.deepEqual(bridgeArgv(cat.miro, { bin: '/b/proxy.js', node: '/n/node', signIn: true }).slice(-2), ['--auth-timeout', '300']);
  assert.equal(bridgeArgv(cat.miro, { bin: '/b/proxy.js' })[0], process.execPath);
  assert.throws(() => bridgeArgv(cat.miro, { bin: 'proxy.js' }), /absolute/);
});

test('authDir: desktop self in state; kiosk one folder per operator in runtime; bad ids refused', () => {
  const env = { MASLOW_HANDS_STATE_DIR: '/s', MASLOW_HANDS_RUNTIME_DIR: '/r' };
  assert.equal(authDir('canva', { env }), '/s/mcp-auth/self/canva');
  assert.equal(authDir('canva', { env, profile: 'kiosk', operator: 'abcdef0123' }), '/r/mcp-auth/op-abcdef0123/canva');
  assert.equal(authRoot({ env, profile: 'kiosk', operator: 'abcdef0123' }), '/r/mcp-auth/op-abcdef0123');
  assert.throws(() => authDir('canva', { env, profile: 'kiosk' }), (e) => e.code === 'NO_OPERATOR');
  assert.throws(() => authDir('canva', { env, profile: 'kiosk', operator: '../x' }), (e) => e.code === 'NO_OPERATOR');
  assert.throws(() => authDir('../etc', { env }), /bad server id/);
});

test('bridgeEnv and specEnv: only the allowed keys reach the bridge, and the catcher is first in PATH', () => {
  const env = { HOME: '/h', PATH: '/usr/bin:/bin', MASLOW_HANDS_STATE_DIR: '/s', MASLOW_HANDS_RUNTIME_DIR: '/r', SECRET: 'x', ANTHROPIC_API_KEY: 'k' };
  const be = bridgeEnv(cat.canva, { env, serverId: 'canva' });
  assert.deepEqual(be, { MCP_REMOTE_CONFIG_DIR: '/s/mcp-auth/self/canva', HANDS_URL_CATCH: '/r/mcp/canva/signin-url', BROWSER: join(urlCatcherDir(), 'xdg-open') });
  assert.equal(catchPath('canva', env), '/r/mcp/canva/signin-url');
  const spec = runtimeSpec({ id: 'canva', label: 'Canva' }, cat.canva, { bridge: { ok: true, bin: '/b/proxy.js' }, env, node: '/n/node' });
  const child = specEnv({ ...spec, bridge: { ...spec.bridge, env: { ...spec.bridge.env, LD_PRELOAD: '/evil.so', MCP_REMOTE_CONFIG_DIR: spec.bridge.env.MCP_REMOTE_CONFIG_DIR } } }, env);
  assert.deepEqual(Object.keys(child).sort(), ['BROWSER', 'HANDS_URL_CATCH', 'HOME', 'MCP_REMOTE_CONFIG_DIR', 'PATH']);
  assert.equal(child.PATH, `${urlCatcherDir()}:/usr/bin:/bin`);
  assert.deepEqual([...BRIDGE_ENV_KEYS].sort(), ['BROWSER', 'HANDS_URL_CATCH', 'MCP_REMOTE_CONFIG_DIR']);
  // relative or odd values are dropped; a spec without `bridge` gets exactly the wave-1 env
  const odd = specEnv({ bridge: { env: { MCP_REMOTE_CONFIG_DIR: 'rel/dir', BROWSER: '/a:/b' }, pathPrefix: 'rel' } }, env);
  assert.deepEqual(odd, stdioEnv(env));
  assert.deepEqual(specEnv({ id: 'x' }, env), stdioEnv(env));
  assert.equal(specEnv({ bridge: { pathPrefix: '/c' } }, { HOME: '/h' }).PATH, '/c:/usr/local/bin:/usr/bin:/bin');
});

test('openStdio passes the connector env to the spawned bridge', () => {
  let seen;
  const fakeSpawn = (cmd, args, o) => {
    seen = { cmd, args, o };
    const ee = { on() {}, stdout: { on() {} }, stdin: { on() {}, write() {}, end() {} }, kill() {} };
    return ee;
  };
  const d = tmp();
  const env = envIn(d);
  const spec = runtimeSpec({ id: 'miro', label: 'Miro' }, cat.miro, { bridge: { ok: true, bin: '/b/proxy.js' }, env, node: '/n/node' });
  const t = openStdio(spec, { spawn: fakeSpawn, env, fs: { mkdirSync() {} } });
  assert.equal(seen.cmd, '/n/node');
  assert.deepEqual(seen.args, ['/b/proxy.js', 'https://mcp.miro.com/', '3335', '--transport', 'http-only', '--silent']);
  assert.equal(seen.o.shell, false);
  assert.equal(seen.o.env.MCP_REMOTE_CONFIG_DIR, join(d, 'state', 'mcp-auth', 'self', 'miro'));
  assert.ok(seen.o.env.PATH.startsWith(`${urlCatcherDir()}:`));
  assert.equal(seen.o.env.MASLOW_HANDS_STATE_DIR, undefined);
  void t.close();
  rmSync(d, { recursive: true });
});

const runShim = (args, env) => spawnSync('/bin/sh', [SHIM, ...args], { env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' });

test('URL catcher: writes the URL to HANDS_URL_CATCH (0600), never opens anything, always exits 0', () => {
  assert.ok(statSync(SHIM).mode & 0o100, 'the catcher is executable');
  const d = tmp();
  const out = join(d, 'signin-url');
  const url = 'https://www.canva.com/api/oauth/authorize?client_id=a&state=b&redirect_uri=http%3A%2F%2F127.0.0.1%3A3334%2Foauth%2Fcallback';
  let r = runShim([url], { HANDS_URL_CATCH: out });
  assert.equal(r.status, 0);
  assert.equal(readFileSync(out, 'utf8'), `${url}\n`);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  rmSync(out);
  // every failure still exits 0 (else mcp-remote falls back to /usr/bin/xdg-open)
  for (const [args, env] of [
    [[url], {}], // no catch file named
    [[url], { HANDS_URL_CATCH: 'relative' }],
    [[url], { HANDS_URL_CATCH: join(d, 'missing-dir', 'x') }],
    [['file:///etc/passwd'], { HANDS_URL_CATCH: out }],
    [[], { HANDS_URL_CATCH: out }],
    [[`https://x/${'a'.repeat(5000)}`], { HANDS_URL_CATCH: out }],
    [['https://a\nb'], { HANDS_URL_CATCH: out }],
  ]) {
    r = runShim(args, env);
    assert.equal(r.status, 0, JSON.stringify(args).slice(0, 60));
    assert.ok(!existsSync(out));
  }
  // a symlink at the catch path is not followed
  symlinkSync(join(d, 'elsewhere'), out);
  assert.equal(runShim([url], { HANDS_URL_CATCH: out }).status, 0);
  assert.ok(!existsSync(join(d, 'elsewhere')));
  rmSync(d, { recursive: true });
});

/** A stub npm that lays out what `npm ci --prefix P` would from the pinned lockfile. */
function stubNpm(dir, { integrity = BRIDGE_INTEGRITY } = {}) {
  const bin = join(dir, 'stubbin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'npm'), `#!/bin/sh
set -e
echo "$@" >> "${join(dir, 'npm-args')}"
prefix=""
while [ $# -gt 0 ]; do [ "$1" = --prefix ] && prefix=$2; shift; done
m="$prefix/node_modules/mcp-remote"
mkdir -p "$m/dist" "$prefix/node_modules/open"
printf '{"name":"mcp-remote","version":"0.19.0"}' > "$m/package.json"
echo '// proxy' > "$m/dist/proxy.js"; echo '// client' > "$m/dist/client.js"
printf '#!/bin/sh\\n' > "$prefix/node_modules/open/xdg-open"; chmod 755 "$prefix/node_modules/open/xdg-open"
printf '{"packages":{"node_modules/mcp-remote":{"version":"0.19.0","integrity":"${integrity}"}}}' > "$prefix/package-lock.json"
`);
  chmodSync(join(bin, 'npm'), 0o755);
  return bin;
}

/** A pinned-tree folder for the stub: the committed package files, TREE.sha256 of what the stub lays out. */
function stubSpec(dir, bin, { tree } = {}) {
  const spec = join(dir, 'spec');
  mkdirSync(spec, { recursive: true });
  for (const f of ['package.json', 'package-lock.json']) writeFileSync(join(spec, f), readFileSync(join(ROOT, 'laptop', 'bridge', f)));
  const probe = join(dir, 'probe');
  spawnSync(join(bin, 'npm'), ['ci', '--prefix', probe], { encoding: 'utf8' });
  chmodSync(join(probe, 'node_modules', 'open', 'xdg-open'), 0o644);
  const t = tree ?? treeHash(probe);
  rmSync(probe, { recursive: true });
  rmSync(join(dir, 'npm-args'), { force: true });
  writeFileSync(join(spec, 'TREE.sha256'), `${t}\n`);
  return { spec, tree: t };
}

const runInstaller = (args, env) => spawnSync('bash', [INSTALLER, ...args], { env, encoding: 'utf8' });

test('hands-bridge-install: pinned, --ignore-scripts, integrity checked, bundled opener disabled, removable', { skip: NO_KIT }, async () => {
  const d = tmp();
  const bin = stubNpm(d);
  const { spec, tree } = stubSpec(d, bin);
  const env = { HOME: d, XDG_DATA_HOME: join(d, 'data'), PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HANDS_BRIDGE_SPEC_DIR: spec };
  const p = bridgePaths(env);

  let r = runInstaller(['--dry-run'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would run: npm ci .*--ignore-scripts/);
  assert.match(r.stdout, new RegExp(`tree hash is ${tree}`));
  assert.ok(!existsSync(p.prefix), 'dry run changes nothing');

  r = runInstaller(['--yes'], env);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const args = readFileSync(join(d, 'npm-args'), 'utf8');
  assert.match(args, /^ci /, 'npm ci from the lockfile, never npm install');
  for (const a of ['--ignore-scripts', '--no-audit', '--no-fund']) assert.ok(args.includes(a), a);
  assert.ok(!args.includes('npx'));
  assert.equal(statSync(p.openers[0]).mode & 0o111, 0, 'bundled xdg-open no longer executable');
  assert.match(readFileSync(p.installed, 'utf8'), /^version=0\.19\.0$/m);
  assert.match(readFileSync(p.installed, 'utf8'), new RegExp(`^tree=${tree}$`, 'm'));
  assert.match(readFileSync(p.installed, 'utf8'), /^opener=disabled$/m);
  assert.deepEqual(await detectBridge({ env, tree }), { ok: true, bin: p.bin, client: p.client, version: '0.19.0' });
  // rerun: already installed and still the pinned tree
  r = runInstaller(['--yes'], env);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /already installed/);
  // an edited file: a rerun installs the pinned tree again
  writeFileSync(p.bin, '// edited');
  r = runInstaller(['--status'], env);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not the pinned files/);
  r = runInstaller(['--yes'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /already installed/);
  assert.equal(readFileSync(p.bin, 'utf8'), '// proxy\n');
  assert.equal(runInstaller(['--status'], env).status, 0);

  r = runInstaller(['--remove'], env);
  assert.equal(r.status, 0);
  assert.ok(!existsSync(p.prefix));
  assert.equal(runInstaller(['--status'], env).status, 1);
  rmSync(d, { recursive: true });
});

test('hands-bridge-install: a wrong integrity installs nothing; a kiosk needs --on-site', { skip: NO_KIT }, () => {
  const d = tmp();
  const bin = stubNpm(d, { integrity: 'sha512-WRONG' });
  const { spec } = stubSpec(d, bin);
  const env = { HOME: d, XDG_DATA_HOME: join(d, 'data'), PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HANDS_BRIDGE_SPEC_DIR: spec };
  let r = runInstaller(['--yes'], env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not match the pinned version and hash/);
  assert.ok(!existsSync(bridgePaths(env).prefix));

  // review wave 2 #3: right mcp-remote, but a dependency tree that is not the pinned one
  const d2 = tmp();
  const bin2 = stubNpm(d2);
  const { spec: spec2 } = stubSpec(d2, bin2, { tree: 'f'.repeat(64) });
  const env2 = { HOME: d2, XDG_DATA_HOME: join(d2, 'data'), PATH: `${bin2}:${dirname(process.execPath)}:/usr/bin:/bin`, HANDS_BRIDGE_SPEC_DIR: spec2 };
  r = runInstaller(['--yes'], env2);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /do not match the pinned tree/);
  assert.ok(!existsSync(bridgePaths(env2).prefix));
  rmSync(d2, { recursive: true });

  mkdirSync(join(d, '.config', 'kiosk', 'bin'), { recursive: true });
  writeFileSync(join(d, '.config', 'kiosk', 'bin', 'kiosk-mode'), '');
  r = runInstaller(['--yes'], env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Maslow kiosk.*--on-site/);
  rmSync(d, { recursive: true });
});
