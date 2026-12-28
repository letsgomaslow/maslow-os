// The `erp_read` connector (DESIGN.md §2 Lane 8, §8.6, §8.7; design/odoo.md §3).
//
// One read, in this order: data tier (the brain must be on a paid/ZDR tier
// before ERP data may reach it), a fresh human touch on the ERP tab, who is
// signed in, the allowlist policy, the transport call, the result check,
// masking, and one names-only audit line. Any failed step ends the read with
// `{ok:false, error, detail}`; nothing from Odoo's own error text is passed on.

import { readFileSync } from 'node:fs';
import { configPath } from '../paths.mjs';
import { appendAudit as defaultAppendAudit } from '../log.mjs';
import { ERP_FRESH_TOUCH_S } from '../protocol.mjs';
import { providerFor } from '../settings.mjs';
import { erpTierOk } from '../risk/floor.mjs';
import { validateRead, maskRecords, checkAllowlist } from './odoo-policy.mjs';
import { callKwInPage, sessionInfoInPage, erpOrigin } from './odoo-page.mjs';

export const TRANSPORTS = Object.freeze(['page', 'json2']);
const STATION_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * Read and check config/odoo.json:
 * `{host, db:null|string, transport:'page'|'json2', station?, devOrigin?:null|'http://127.0.0.1:<port>'}`.
 * @param {{fs?:{readFileSync:Function}, path?:string}} [deps]
 */
export function loadOdooConfig({ fs = { readFileSync }, path = configPath('odoo.json') } = {}) {
  return checkOdooConfig(JSON.parse(fs.readFileSync(path, 'utf8')));
}

/**
 * Validate an Odoo config object (throws on a bad one).
 * @param {any} c
 */
export function checkOdooConfig(c) {
  if (!c || typeof c !== 'object') throw new Error('odoo config: not an object');
  erpOrigin(c); // validates host / devOrigin
  if (!TRANSPORTS.includes(c.transport)) throw new Error('odoo config: transport must be page or json2');
  if (c.db !== null && c.db !== undefined && typeof c.db !== 'string') throw new Error('odoo config: db must be a string or null');
  if (c.station !== undefined && c.station !== null && !STATION_RE.test(c.station)) throw new Error('odoo config: bad station');
  return c;
}

/**
 * Read and check config/odoo-allowlist.json.
 * @param {{fs?:{readFileSync:Function}, path?:string}} [deps]
 */
export function loadAllowlist({ fs = { readFileSync }, path = configPath('odoo-allowlist.json') } = {}) {
  return checkAllowlist(JSON.parse(fs.readFileSync(path, 'utf8')));
}

/**
 * @typedef {{ok:true, model:string, count:number, truncated:boolean,
 *            records?:object[], matches?:[number,string][], masked:string[], source:string}
 *         | {ok:false, error:string, detail:string}} ReadResult
 *   `error` ∈ ERP_TIER | ERP_NO_FRESH_TOUCH | wrong_origin | signed_out | not_allowed |
 *   access_denied | session_expired | offline | timeout | bad_response | unavailable |
 *   keyring_locked | no_key | error. `detail` is Hands' own text, never Odoo's.
 */

/**
 * Create the Odoo read connector for one run.
 * @param {{transport?:'page'|'json2',
 *          cdp?:{session:{send(method:string, params?:object):Promise<any>}, netgateAttached:() => boolean}|null,
 *          config:object, allowlist:object,
 *          deps:{settings:() => object, lastTrustedTouchAt:() => number|null,
 *                clock?:{now():number}, appendAudit?:Function,
 *                json2?:{available:boolean, call(c:object):Promise<object>}}}} opts
 *   `cdp.session` is the CDP session on the pinned ERP tab; `cdp.netgateAttached` is
 *   true while netgate holds Fetch on it. `deps.lastTrustedTouchAt` is the time (epoch ms)
 *   of the last trusted visitor pointerdown on that tab, from watch.mjs, or null.
 * @returns {{read(req:object, ctx?:{run?:string, audience?:'public'|'staff'}):Promise<ReadResult>,
 *            status():Promise<object>, sessionInfo():Promise<object>}}
 */
export function createOdooConnector({ transport, cdp = null, config, allowlist, deps }) {
  checkOdooConfig(config);
  checkAllowlist(allowlist);
  const kind = transport ?? config.transport;
  if (!TRANSPORTS.includes(kind)) throw new Error('odoo connector: bad transport');
  const origin = erpOrigin(config);
  const clock = deps.clock ?? { now: () => Date.now() };
  const audit = deps.appendAudit ?? defaultAppendAudit;
  const pageOpts = () => ({ origin, netgateAttached: cdp?.netgateAttached });

  async function sessionInfo() {
    if (kind !== 'page') return { ok: false, error: 'unavailable', detail: 'no page session on json2' };
    if (!cdp?.session) return { ok: false, error: 'unavailable', detail: 'no ERP tab' };
    return sessionInfoInPage(cdp.session, pageOpts());
  }

  function writeAudit(run, call, req, ok, count) {
    try {
      audit({
        run, transport: kind,
        model: call?.model ?? req?.model, method: call?.method ?? req?.method ?? 'search_read',
        fields: call?.fields ?? [], domainFields: call?.domainFields ?? [], count, ok,
      });
    } catch {
      // A full disk must not turn a read into a crash; the read result stands.
    }
  }

  async function read(req, ctx = {}) {
    const run = ctx.run;
    const brain = ctx.brain ?? providerFor(deps.settings(), ctx.audience ?? 'public');
    if (!erpTierOk(brain?.dataTier)) {
      return { ok: false, error: 'ERP_TIER', detail: 'ERP data needs a paid, no-retention brain or a local one' };
    }
    const now = clock.now();
    const touched = deps.lastTrustedTouchAt();
    if (!Number.isFinite(touched) || touched > now || now - touched > ERP_FRESH_TOUCH_S * 1000) {
      return { ok: false, error: 'ERP_NO_FRESH_TOUCH', detail: 'tap the ERP screen first' };
    }

    // Static check first, so a bad request never touches the page.
    const pre = validateRead(req, allowlist);
    if (!pre.ok && pre.error !== 'signed_out') {
      writeAudit(run, null, req, false, 0);
      return pre;
    }

    let uid;
    if (kind === 'page') {
      const who = await sessionInfo();
      if (!who.ok) return who;
      uid = who.info.uid;
    }
    const v = validateRead(req, allowlist, { uid });
    if (!v.ok) {
      writeAudit(run, null, req, false, 0);
      return v;
    }
    const call = v.call;

    let r;
    if (kind === 'page') r = await callKwInPage(cdp.session, call, pageOpts());
    else if (deps.json2) r = await deps.json2.call(call);
    else r = { ok: false, error: 'unavailable', detail: 'json2 transport is not configured' };
    writeAudit(run, call, req, r.ok === true, r.ok ? r.count : 0);
    if (!r.ok) return r;

    const out = { ok: true, model: call.model, count: r.count, truncated: false, masked: [], source: kind };
    if (r.records) {
      const m = maskRecords(r.records, call.model, allowlist);
      out.records = m.records;
      out.masked = m.masked;
      out.truncated = r.records.length >= call.limit && call.requested !== 'read';
    } else if (r.matches) {
      out.matches = r.matches;
      out.truncated = r.matches.length >= call.limit;
    }
    return out;
  }

  async function status() {
    if (kind === 'json2') return { transport: kind, available: Boolean(deps.json2?.available) };
    const who = await sessionInfo();
    const checkedAt = new Date(clock.now()).toISOString();
    if (!who.ok) return { transport: kind, signedIn: false, error: who.error, checkedAt };
    return { transport: kind, signedIn: true, user: who.info.name, db: who.info.db, checkedAt };
  }

  return { read, status, sessionInfo };
}
