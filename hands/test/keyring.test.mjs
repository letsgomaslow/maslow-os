// H11 keyring: busctl SearchItems first; secret-tool only for an unlocked item;
// never Unlock. Fake execFile only: no Secret Service is touched.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { readKey, parseSearchItems, searchItemsArgs, keyReader } from '../lib/providers/keyring.mjs';

const ITEM = '/org/freedesktop/secrets/collection/login/7';

/** Fake execFile: answers busctl with `search`, secret-tool with `secret`. */
function fakeExec({ search, secret = 'KEY-VALUE\n', secretErr } = {}) {
  const calls = [];
  const execFile = async (file, args, opts) => {
    calls.push({ file, args, opts });
    if (file === 'busctl') {
      if (search instanceof Error) throw search;
      return { stdout: typeof search === 'string' ? search : JSON.stringify({ type: 'aoao', data: search }), stderr: '' };
    }
    if (file === 'secret-tool') {
      if (secretErr) throw secretErr;
      return { stdout: secret, stderr: '' };
    }
    throw new Error(`unexpected command ${file}`);
  };
  return { execFile, calls };
}

test('busctl SearchItems is called exactly as specified (never prompts) with a timeout', async () => {
  const f = fakeExec({ search: [[ITEM], []] });
  await readKey({ application: 'maslow-voice', account: 'google' }, { execFile: f.execFile });
  assert.equal(f.calls[0].file, 'busctl');
  assert.deepEqual(f.calls[0].args, ['--user', '--json=short', 'call', 'org.freedesktop.secrets', '/org/freedesktop/secrets',
    'org.freedesktop.Secret.Service', 'SearchItems', 'a{ss}', '2', 'application', 'maslow-voice', 'account', 'google']);
  assert.equal(f.calls[0].opts.timeout, 3000);
});

test('unlocked item → secret-tool lookup → ready with the key (trailing newline removed)', async () => {
  const f = fakeExec({ search: [[ITEM], []] });
  const r = await readKey({ account: 'google' }, { execFile: f.execFile });
  assert.deepEqual(r, { state: 'ready', key: 'KEY-VALUE' });
  assert.equal(f.calls[1].file, 'secret-tool');
  assert.deepEqual(f.calls[1].args, ['lookup', 'application', 'maslow-voice', 'account', 'google']);
  assert.equal(f.calls[1].opts.timeout, 3000);
});

test('a locked SearchItems result never spawns secret-tool → keyring_locked', async () => {
  const f = fakeExec({ search: [[], [ITEM]] });
  const r = await readKey({ account: 'google' }, { execFile: f.execFile });
  assert.deepEqual(r, { state: 'keyring_locked' });
  assert.deepEqual(f.calls.map((c) => c.file), ['busctl']);
});

test('nothing found → no_key, without secret-tool', async () => {
  const f = fakeExec({ search: [[], []] });
  assert.deepEqual(await readKey({ account: 'openrouter' }, { execFile: f.execFile }), { state: 'no_key' });
  assert.equal(f.calls.length, 1);
});

test('Unlock is never called, whatever the result', async () => {
  for (const search of [[[ITEM], []], [[], [ITEM]], [[], []]]) {
    const f = fakeExec({ search });
    await readKey({ account: 'google' }, { execFile: f.execFile });
    for (const c of f.calls) assert.ok(!c.args.some((a) => /unlock/i.test(a)), c.args.join(' '));
  }
});

test('busctl failure or garbage → error, without secret-tool', async () => {
  for (const search of [new Error('no bus'), 'not json', JSON.stringify({ type: 'ao', data: [[ITEM]] })]) {
    const f = fakeExec({ search });
    assert.deepEqual(await readKey({ account: 'google' }, { execFile: f.execFile }), { state: 'error' });
    assert.equal(f.calls.length, 1);
  }
});

test('secret-tool: exit 1 or empty output → no_key; other failures → error; nothing leaks', async () => {
  const exit1 = Object.assign(new Error('Command failed: secret-tool'), { code: 1, stdout: '' });
  assert.deepEqual(await readKey({ account: 'google' }, fakeExec({ search: [[ITEM], []], secretErr: exit1 })), { state: 'no_key' });
  assert.deepEqual(await readKey({ account: 'google' }, fakeExec({ search: [[ITEM], []], secret: '' })), { state: 'no_key' });
  const timeout = Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' });
  const r = await readKey({ account: 'google' }, fakeExec({ search: [[ITEM], []], secretErr: timeout }));
  assert.deepEqual(r, { state: 'error' });
});

test('attribute values that are not plain identifiers are refused before any command', async () => {
  for (const account of ['', 'a b', '--help', 'x;rm', undefined]) {
    const f = fakeExec({ search: [[ITEM], []] });
    assert.deepEqual(await readKey({ account }, { execFile: f.execFile }), { state: 'error' });
    assert.equal(f.calls.length, 0);
  }
});

test('parseSearchItems drops non-path entries; keyReader binds an account', async () => {
  assert.deepEqual(parseSearchItems(JSON.stringify({ data: [[ITEM, 'x', 3], ['/etc/passwd']] })), { unlocked: [ITEM], locked: [] });
  assert.equal(searchItemsArgs('maslow-voice', 'openrouter').at(-1), 'openrouter');
  const f = fakeExec({ search: [[ITEM], []] });
  const read = keyReader('openrouter', { execFile: f.execFile });
  assert.equal((await read()).state, 'ready');
  assert.deepEqual(f.calls[1].args, ['lookup', 'application', 'maslow-voice', 'account', 'openrouter']);
});
