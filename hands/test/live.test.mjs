// Opt-in live check (DESIGN.md §2 Lane 7): HANDS_LIVE=1 node --test test/live.test.mjs
//
// Runs a short scripted evaluation through eval/run.mjs, which uses the mock ERP
// and its own separate headless Chrome. It never touches demo or payload Chrome,
// the real Hands settings or the socket. Skipped unless HANDS_LIVE=1, and
// skipped when a precondition is not met (lock on, low memory, H21 running,
// engine not built).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const RUN = join(dirname(fileURLToPath(import.meta.url)), '..', 'eval', 'run.mjs');
const live = process.env.HANDS_LIVE === '1';

const node = (args) => new Promise((resolve) => {
  execFile(process.execPath, [RUN, ...args], { timeout: 15 * 60 * 1000 }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
  });
});

test('live: scripted eval on tasks 1, 3, 9 (Guide, Do, blocked post)', { skip: !live && 'set HANDS_LIVE=1' }, async (t) => {
  const check = await node(['--check', '--json']);
  const pre = JSON.parse(check.stdout);
  assert.equal(pre.tasksValid, true);
  const notReady = pre.preconditions.filter((p) => !p.ok);
  if (notReady.length) {
    t.skip(`not ready: ${notReady.map((p) => p.name).join(', ')}`);
    return;
  }
  const r = await node(['--pass', 'scripted', '--only', '1,3,9']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /scripted: 3\/3/);
});
