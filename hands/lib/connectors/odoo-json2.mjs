// Transport B, Odoo 19+ `/json/2` external API (design/odoo.md §2.2). PHASE 2.
//
// Not used on NYC: the ERP's nginx answers 404 on /json/2 until its owner opens
// it, and config/odoo.json has `transport:"page"`. The code is here so the
// connector's shape is settled. Fixed host from config/odoo.json (https only),
// `redirect:"error"`, an 8 s timeout, and the API key only in the Authorization
// header: never in a thrown error, a result, or a log line.

import { checkResult } from './odoo-policy.mjs';

const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,62}\.)+[a-z]{2,63}$/;
const DB_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const MODEL_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,4}$/;
const METHOD_RE = /^[a-z_][a-z0-9_]{0,63}$/;
export const JSON2_TIMEOUT_MS = 8000;

/**
 * @param {{config:{host:string, db:string|null},
 *          readKey:() => Promise<{state:'ready', key:string} | {state:'no_key'|'keyring_locked'|'error'}>,
 *          fetch?:typeof fetch, timeoutMs?:number}} deps
 *   `readKey` reads Secret Service `application=maslow-hands account=maslow-hands-odoo`
 *   (odoo.md §2.2) through the same never-Unlock path as providers/keyring.mjs.
 * @returns {{available:boolean, call(call:import('./odoo-policy.mjs').ReadCall):Promise<object>}}
 */
export function createJson2Transport({ config, readKey, fetch: fetchFn = globalThis.fetch, timeoutMs = JSON2_TIMEOUT_MS }) {
  const host = typeof config?.host === 'string' && HOST_RE.test(config.host) ? config.host : null;
  const db = typeof config?.db === 'string' && DB_RE.test(config.db) ? config.db : null;
  const available = Boolean(host && db && typeof readKey === 'function');

  async function call(c) {
    if (!available) return { ok: false, error: 'unavailable', detail: 'json2 transport is not configured' };
    if (!MODEL_RE.test(c?.model ?? '') || !METHOD_RE.test(c?.method ?? '')) return { ok: false, error: 'not_allowed', detail: 'bad call' };
    let k;
    try {
      k = await readKey();
    } catch {
      k = { state: 'error' };
    }
    if (k?.state !== 'ready' || typeof k.key !== 'string' || !k.key) {
      const error = k?.state === 'keyring_locked' || k?.state === 'no_key' ? k.state : 'error';
      return { ok: false, error, detail: 'no ERP read key' };
    }
    let res;
    try {
      res = await fetchFn(`https://${host}/json/2/${c.model}/${c.method}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `bearer ${k.key}`,
          'X-Odoo-Database': db,
          'Content-Type': 'application/json; charset=utf-8',
          'User-Agent': 'maslow-hands/0.1',
        },
        body: JSON.stringify({ ...c.params, context: c.context }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // Only the error's name survives; its message or cause may hold the request.
      const name = e?.name;
      return { ok: false, error: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'offline', detail: 'the ERP could not be reached' };
    }
    if (res.status === 401 || res.status === 403) return { ok: false, error: 'access_denied', detail: `HTTP ${res.status}` };
    if (res.status === 404) return { ok: false, error: 'unavailable', detail: 'HTTP 404' };
    if (!res.ok) return { ok: false, error: 'error', detail: `HTTP ${Number(res.status) || 0}` };
    let body;
    try {
      body = await res.json();
    } catch {
      return { ok: false, error: 'bad_response', detail: 'not JSON' };
    }
    return checkResult(c, body);
  }

  return { available, call };
}
