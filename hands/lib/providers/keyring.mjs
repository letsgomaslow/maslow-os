// Provider keys from Secret Service, without ever raising an unlock prompt
// (DESIGN.md §2 Lane 3, §8.6; review item K4).
//
// Step 1 asks the Secret Service which matching items are unlocked with
// `SearchItems` over busctl. That call never prompts. Step 2 runs
// `secret-tool lookup` only when the item is already unlocked, because a
// lookup on a locked collection makes gcr-prompter put an unlock dialog on the
// kiosk panel with nobody there to answer it. `Unlock` is never called.
//
// The key is returned to the caller and never logged, written or put in an error.

import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { KEYRING_APPLICATION } from '../protocol.mjs';

/** Per-command timeout (ms). */
export const KEYRING_TIMEOUT_MS = 3000;
// Secret Service attribute values we pass on a command line: plain identifiers only.
const ATTR_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const ITEM_PATH_RE = /^\/org\/freedesktop\/secrets\/[A-Za-z0-9_/]+$/;

const defaultExecFile = promisify(nodeExecFile);

/**
 * The busctl argument list for `SearchItems` (exported for tests).
 * @param {string} application
 * @param {string} account
 * @returns {string[]}
 */
export function searchItemsArgs(application, account) {
  return [
    '--user', '--json=short', 'call',
    'org.freedesktop.secrets', '/org/freedesktop/secrets', 'org.freedesktop.Secret.Service',
    'SearchItems', 'a{ss}', '2', 'application', application, 'account', account,
  ];
}

/**
 * Parse busctl's `--json=short` reply to SearchItems: `{"type":"aoao","data":[[unlocked…],[locked…]]}`.
 * @param {string} stdout
 * @returns {{unlocked:string[], locked:string[]} | null} null when the reply is not understood
 */
export function parseSearchItems(stdout) {
  let j;
  try {
    j = JSON.parse(String(stdout).trim());
  } catch {
    return null;
  }
  const d = j?.data;
  if (!Array.isArray(d) || d.length !== 2 || !Array.isArray(d[0]) || !Array.isArray(d[1])) return null;
  const paths = (a) => a.filter((p) => typeof p === 'string' && ITEM_PATH_RE.test(p));
  return { unlocked: paths(d[0]), locked: paths(d[1]) };
}

/**
 * Read one provider key.
 * @param {{application?:string, account:string}} which  Secret Service attributes
 *   (`application` defaults to `maslow-voice`, shared with Voice; `account` is the
 *   provider's `PROVIDER_INFO[name].keyAccount`, e.g. `google`, `openrouter`)
 * @param {{execFile?:(file:string, args:string[], opts:object)=>Promise<{stdout:string}>}} [deps]
 * @returns {Promise<{state:'ready', key:string} | {state:'no_key'|'keyring_locked'|'error'}>}
 */
export async function readKey({ application = KEYRING_APPLICATION, account } = {}, { execFile = defaultExecFile } = {}) {
  const ok = (x) => typeof x === 'string' && ATTR_RE.test(x);
  if (!ok(application) || !ok(account)) return { state: 'error' };

  let found;
  try {
    const { stdout } = await execFile('busctl', searchItemsArgs(application, account), {
      timeout: KEYRING_TIMEOUT_MS, maxBuffer: 64 * 1024,
    });
    found = parseSearchItems(stdout);
  } catch {
    // No Secret Service on the bus, busctl missing, or a timeout. The error is
    // dropped on purpose: nothing in it is useful and nothing may leak.
    return { state: 'error' };
  }
  if (!found) return { state: 'error' };
  if (found.unlocked.length === 0) return { state: found.locked.length > 0 ? 'keyring_locked' : 'no_key' };

  let stdout;
  try {
    ({ stdout } = await execFile('secret-tool', ['lookup', 'application', application, 'account', account], {
      timeout: KEYRING_TIMEOUT_MS, maxBuffer: 64 * 1024,
    }));
  } catch (e) {
    // secret-tool exits 1 with no output when nothing matches (deleted between the two calls).
    return { state: e && typeof e === 'object' && e.code === 1 ? 'no_key' : 'error' };
  }
  const key = String(stdout ?? '').replace(/\r?\n$/, '');
  if (!key) return { state: 'no_key' };
  return { state: 'ready', key };
}

/**
 * A key reader bound to one account, in the shape providers and the json2
 * transport take (`() => Promise<{state, key?}>`).
 * @param {string} account
 * @param {{execFile?:Function, application?:string}} [deps]
 */
export function keyReader(account, { execFile, application = KEYRING_APPLICATION } = {}) {
  return () => readKey({ application, account }, execFile ? { execFile } : {});
}
