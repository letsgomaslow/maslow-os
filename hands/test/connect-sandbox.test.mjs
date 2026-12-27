// Connections v1 (critique H7): Maslow Connect's and Composio's state, and the agent configs Connect
// may write a relay address or key into, are hidden from run_command's sandbox.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SECRET_DIRS, sandboxArgs } from '../lib/desktop/commands.mjs';

const CONNECT_DIRS = ['.config/maslow-connect', '.local/share/maslow-connect', '.local/state/maslow-connect', '.cache/maslow-connect',
  '.composio', '.config/composio', '.config/Code/User', '.lmstudio', '.grok'];

test('the Connect and Composio folders are secret folders, hidden by an empty tmpfs in the sandbox', (t) => {
  for (const d of CONNECT_DIRS) assert.ok(SECRET_DIRS.includes(d), d);
  const home = mkdtempSync(join(tmpdir(), 'hands-cxsec-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const d of CONNECT_DIRS) mkdirSync(join(home, d), { recursive: true });
  const args = sandboxArgs({ home, env: {}, stateDir: null, codeRoot: null });
  for (const d of CONNECT_DIRS) {
    assert.ok(args.some((x, i) => x === '--tmpfs' && args[i + 1] === join(home, d)), `${d} hidden`);
  }
});
