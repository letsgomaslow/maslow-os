// Transport A, "page session" (DESIGN.md §2 Lane 8, §8.7; design/odoo.md §2.1).
//
// Reads run as a same-origin fetch to Odoo's own JSON routes from inside the
// visitor's signed-in ERP tab, so Hands never holds a credential and the
// visitor's own Odoo rights apply. The code runs in an isolated world (page
// scripts cannot see or patch its fetch), and the first thing it does is check
// `location.origin` against the configured ERP origin. The fetch is a normal
// page request, so netgate checks it like any other; this module refuses to run
// unless the caller says netgate is attached.

import { checkResult } from './odoo-policy.mjs';
import { isolatedWorld, forgetWorlds } from '../cdp/snapshot.mjs';

const WORLD = 'hands-odoo';
const LINE_SEPS = new RegExp(`[${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`, 'g');
export const PAGE_TIMEOUT_MS = 8000;
const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,62}\.)+[a-z]{2,63}$/;
const DEV_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/;
const MODEL_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,4}$/;
const METHOD_RE = /^[a-z_][a-z0-9_]{0,63}$/;

/**
 * The one origin reads may run on: `https://` + `config.host`. For the mock ERP
 * and tests, `config.devOrigin` may name `http://127.0.0.1:<port>` or
 * `http://localhost:<port>` instead (nothing else over http).
 * @param {{host?:string, devOrigin?:string|null}} config
 * @returns {string}
 */
export function erpOrigin(config) {
  if (config?.devOrigin != null) {
    const m = DEV_ORIGIN_RE.exec(String(config.devOrigin));
    if (!m || Number(m[2]) > 65535) throw new Error('odoo config: devOrigin must be http://127.0.0.1:<port> or http://localhost:<port>');
    return config.devOrigin;
  }
  if (typeof config?.host !== 'string' || !HOST_RE.test(config.host)) throw new Error('odoo config: bad host');
  return 'https://' + config.host;
}

// Runs in the page's isolated world. Returns only small, fixed-shape objects:
// never Odoo's error text or `data.debug` traceback.
const IN_PAGE = String.raw`(async (o) => {
  if (location.origin !== o.origin) return { hands: 'wrong_origin' };
  const isSession = o.kind === 'session_info';
  const url = isSession ? '/web/session/get_session_info' : '/web/dataset/call_kw/' + o.model + '/' + o.method;
  const params = isSession ? {} : { model: o.model, method: o.method, args: o.args, kwargs: o.kwargs };
  let r;
  try {
    r = await fetch(url, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'call', id: o.id, params }),
      signal: AbortSignal.timeout(o.timeoutMs || 8000),
    });
  } catch (e) {
    return { hands: e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'offline' };
  }
  if (!r.ok) return { hands: 'http', status: r.status };
  let j;
  try { j = await r.json(); } catch (e) { return { hands: 'bad_response' }; }
  if (!j || typeof j !== 'object') return { hands: 'bad_response' };
  if (j.error) {
    const name = j.error.data && typeof j.error.data.name === 'string' ? j.error.data.name.slice(0, 80) : '';
    return { hands: 'rpc_error', name, code: typeof j.error.code === 'number' ? j.error.code : 0 };
  }
  if (isSession) {
    const s = j.result || {};
    return { hands: 'ok', result: { uid: s.uid, name: s.name, username: s.username, db: s.db } };
  }
  return { hands: 'ok', result: j.result };
})`;

/**
 * The expression evaluated in the page. Values are JSON-encoded as one argument,
 * never spliced in as source text.
 * @param {object} payload
 * @returns {string}
 */
export function buildPageExpression(payload) {
  // U+2028/2029 are valid in JSON but were line breaks in older JS; escape them anyway.
  const arg = JSON.stringify(payload).replace(LINE_SEPS, (c) => "\\u" + c.charCodeAt(0).toString(16));
  return `${IN_PAGE}(${arg})`;
}

/** Map an Odoo JSON-RPC error name to our error word (odoo.md §3.1). */
export function mapRpcError(name, code) {
  if (code === 100 || /SessionExpired/i.test(name)) return 'session_expired';
  if (/AccessError|AccessDenied/.test(name)) return 'access_denied';
  if (/ValidationError|ValueError|KeyError|AttributeError|MissingError/.test(name)) return 'not_allowed';
  return 'error';
}

let seq = 0;

/** Evaluate one payload in Hands' isolated world of the tab's main frame (one per document, reused). */
async function runInPage(session, payload, { netgateAttached, timeoutMs = PAGE_TIMEOUT_MS }) {
  if (typeof netgateAttached !== 'function' || netgateAttached() !== true) {
    return { ok: false, error: 'not_allowed', detail: 'network gate is not attached' };
  }
  let res;
  try {
    const evaluate = async () => session.send('Runtime.evaluate', {
      expression: buildPageExpression({ ...payload, id: ++seq, timeoutMs }),
      contextId: await isolatedWorld(session, WORLD),
      awaitPromise: true,
      returnByValue: true,
      userGesture: false,
    });
    try {
      res = await evaluate();
    } catch {
      // The cached world went with its document; make a new one once.
      forgetWorlds(session);
      res = await evaluate();
    }
  } catch {
    // CDP error text can carry page details; only the fact is kept.
    return { ok: false, error: 'error', detail: 'page call failed' };
  }
  if (res?.exceptionDetails) return { ok: false, error: 'error', detail: 'page call threw' };
  const v = res?.result?.value;
  if (!v || typeof v !== 'object') return { ok: false, error: 'bad_response', detail: 'no result from page' };
  switch (v.hands) {
    case 'ok': return { ok: true, result: v.result };
    case 'wrong_origin': return { ok: false, error: 'wrong_origin', detail: 'the tab is not the ERP' };
    case 'timeout': return { ok: false, error: 'timeout', detail: 'the ERP did not answer in time' };
    case 'offline': return { ok: false, error: 'offline', detail: 'the ERP could not be reached' };
    case 'http':
      if (v.status === 401 || v.status === 403) return { ok: false, error: 'access_denied', detail: `HTTP ${v.status}` };
      return { ok: false, error: 'error', detail: `HTTP ${Number(v.status) || 0}` };
    case 'rpc_error': {
      const error = mapRpcError(String(v.name ?? ''), v.code);
      return { ok: false, error, detail: error === 'error' ? 'the ERP refused the read' : error.replace('_', ' ') };
    }
    default: return { ok: false, error: 'bad_response', detail: 'unexpected page result' };
  }
}

/**
 * Who is signed in on the ERP tab (`/web/session/get_session_info`, a read route).
 * @param {{send(method:string, params?:object):Promise<any>}} session CDP session on the pinned ERP target
 * @param {{origin:string, netgateAttached:() => boolean, timeoutMs?:number}} opts
 * @returns {Promise<{ok:true, info:{uid:number, name:string, username:string|null, db:string|null}} | {ok:false, error:string, detail:string}>}
 */
export async function sessionInfoInPage(session, { origin, netgateAttached, timeoutMs }) {
  const r = await runInPage(session, { kind: 'session_info', origin }, { netgateAttached, timeoutMs });
  if (!r.ok) return r.error === 'session_expired' ? { ok: false, error: 'signed_out', detail: 'nobody is signed in' } : r;
  const s = r.result ?? {};
  if (!Number.isSafeInteger(s.uid) || s.uid <= 0) return { ok: false, error: 'signed_out', detail: 'nobody is signed in' };
  const str = (x, n) => (typeof x === 'string' ? x.slice(0, n) : null);
  return { ok: true, info: { uid: s.uid, name: str(s.name, 80) ?? '', username: str(s.username, 120), db: str(s.db, 80) } };
}

/**
 * Run one validated read (`ReadCall` from odoo-policy.validateRead) through the
 * page's `/web/dataset/call_kw`. The response is schema-checked before it is
 * returned (types, counts, field names ⊆ requested).
 * @param {{send(method:string, params?:object):Promise<any>}} session
 * @param {import('./odoo-policy.mjs').ReadCall} call
 * @param {{origin:string, netgateAttached:() => boolean, timeoutMs?:number}} opts
 * @returns {Promise<ReturnType<typeof checkResult> | {ok:false, error:string, detail:string}>}
 */
export async function callKwInPage(session, call, { origin, netgateAttached, timeoutMs }) {
  if (!MODEL_RE.test(call?.model ?? '') || !METHOD_RE.test(call?.method ?? '')) {
    return { ok: false, error: 'not_allowed', detail: 'bad call' };
  }
  const r = await runInPage(session, {
    kind: 'call_kw', origin, model: call.model, method: call.method,
    args: [], kwargs: { ...call.params, context: call.context },
  }, { netgateAttached, timeoutMs });
  if (!r.ok) return r;
  return checkResult(call, r.result);
}
