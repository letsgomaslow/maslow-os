// The authoritative write and navigation gate (DESIGN.md §8.2, Lane 2).
//
// Holds `Fetch.enable` on the pinned target for the whole run. Outside an act
// window every request passes (the visitor's touches are theirs). Inside one
// (dispatch -> settle end) a request is failed with BlockedByClient, and the
// run ends with NET_BLOCKED, when it is a write the window's permit does not
// cover, a top-level document load off the allowlist, or any request to an
// apps.json denyPaths entry. Risk labels only predict; this decides.
//
// Wave 3 (WAVE3.md §2.1, lane R2): a permit may carry `sameSite` (an origin,
// set by access/write-gate.stepPermit on approved non-ERP apps). A non-RPC
// write to a URL that is sameSite with it passes without using up a write.
// A cross-site write with no permit on a non-ERP page fails quietly (counted
// in stats().quietBlocked, no run end). Of those, the ones that are not a
// beacon or CSP report (XHR, Fetch and the like) are also counted in
// quietWrites: such a request could be a real save the page meant to make, so
// the step line and the model must hear of it, or a dropped save reads as
// success (review R2-2). Review fixes: the same-site pass needs the permit's own
// port (R2-1) and treats www.x.com as covering its sibling api.x.com (R2-2).
//
// WebSocket frames cannot be held by the Fetch domain: they are counted per act
// window (wsFrames), never blocked. Limit (review R2-5): only sockets of the
// pinned page are counted. Sockets opened by workers or cross-origin iframes
// (child targets: Fetch is on there, the Network domain is not) are not seen,
// so wsFrames 0 does not prove nothing was sent over a socket.

import { DENY_SCHEMES } from '../risk/floor.mjs';
import { odooRules as defaultOdooRules } from '../risk/rules-odoo.mjs';
import { matchDenyPath } from '../risk/rules-generic.mjs';
import { sameSite } from './frames.mjs';
import { quietBlock, siteRoot } from '../access/write-gate.mjs';

/**
 * @typedef {{writes:number, methods:string[], anyWrite:boolean, model?:string, expiresAt?:number,
 *            sameSite?:string}} Permit
 * @typedef {'continue' | {fail:'NET_BLOCKED', why:string}} NetDecision
 * @typedef {{url:string, method:string, postData?:string, hasPostData?:boolean,
 *            resourceType?:string, frameId?:string}} NetRequest
 * @typedef {{pointer?:'mouse'|'touch', busySelectors?:string[], startUrl?:string,
 *            denyPaths?:string[], erp?:boolean}} AppRules
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Request types blocked without ending the run (still failed). */
const QUIET_TYPES = new Set(['Ping', 'CSPViolationReport']);
/** Hands' own visitor reset (§8.7) is the one allowed use of this path. */
export const RESET_PATH = '/web/session/logout';

/**
 * The apps.json entry for the origin of `url`, or null.
 * @param {Record<string, AppRules>|null|undefined} apps
 * @param {string} url
 * @returns {AppRules|null}
 */
export function appRulesFor(apps, url) {
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  const entry = apps && Object.hasOwn(apps, origin) ? apps[origin] : null;
  return entry && typeof entry === 'object' ? entry : null;
}

/** Normalise `allow` (function, origin list, or `{allowedSites}`) to `(url) => boolean`. */
function allowFn(allow) {
  if (typeof allow === 'function') return allow;
  const list = Array.isArray(allow) ? allow : Array.isArray(allow?.allowedSites) ? allow.allowedSites : [];
  const origins = new Set(list.map((s) => (typeof s === 'string' ? s : s?.origin)).filter((s) => typeof s === 'string'));
  return (url) => {
    try {
      return origins.has(new URL(url).origin);
    } catch {
      return false;
    }
  };
}

const MODEL_CLASH = Symbol('model_clash');

/**
 * The Odoo model an RPC will run on, or null; MODEL_CLASH when the path and the
 * body disagree. call_kw/call_button run `params.model` from the body whatever
 * the path says, so the body decides there; /json/2 takes it from the path.
 * The path is the same canonical path rules-odoo.rpcMethod parses.
 */
function rpcModel(url, postData, rules) {
  const path = rules.canonicalPath(url);
  if (path === null) return null;
  const j = /^\/json\/2\/([\w.]+)\/\w+\/?$/.exec(path);
  if (j) return j[1];
  let body = null;
  if (typeof postData === 'string') {
    try {
      const b = JSON.parse(postData);
      body = typeof b?.params?.model === 'string' ? b.params.model : null;
    } catch { /* stays null */ }
  }
  const m = /^\/web\/dataset\/(?:call_kw|call_button)\/([\w.]+)\/\w+\/?$/.exec(path);
  if (m && body !== null && m[1] !== body) return MODEL_CLASH;
  return body;
}

/**
 * Decide one paused request. Pure apart from spending the permit in
 * `state.permit` (a matching write uses one entry up).
 * @param {NetRequest} req
 * @param {{inWindow:boolean, permit:Permit|null, allow:(url:string)=>boolean,
 *          apps?:Record<string, AppRules>|null, odooRules?:object, mainFrameId?:string|null,
 *          now?:number, reset?:{used:boolean}|null, taint?:{tainted:boolean, origin:string|null}|null,
 *          child?:boolean, passed?:string|null}} state  `child`: the request came from a child target
 *   (iframe, worker). `passed` is set to 'same_site' when a write went through on permit.sameSite.
 * @returns {NetDecision}
 */
export function check(req, state) {
  if (!state?.inWindow) return 'continue';
  const rules = state.odooRules ?? defaultOdooRules;
  const block = (why) => ({ fail: 'NET_BLOCKED', why });

  let u;
  try {
    u = new URL(req.url);
  } catch {
    return block('bad_url');
  }
  const method = String(req.method ?? '').toUpperCase();
  // A child target (cross-origin iframe, worker) never loads the top-level page.
  const topDocument = !state.child && req.resourceType === 'Document' && (!state.mainFrameId || !req.frameId || req.frameId === state.mainFrameId);

  if (DENY_SCHEMES.includes(u.protocol)) return block('deny_scheme');

  const app = appRulesFor(state.apps, u.href);
  const path = rules.canonicalPath(u.href);
  if (app && path === null) return block('bad_path');
  let resetUse = false;
  if (app && path !== null) {
    const isReset = path === RESET_PATH && state.reset && !state.reset.used && method === 'GET' && topDocument;
    if (isReset) {
      state.reset.used = true;
      resetUse = true;
    } else if (matchDenyPath(path, app.denyPaths)) {
      return block('deny_path');
    }
  }

  if (topDocument) {
    if (!state.allow(u.href)) return block('off_list');
    if (!resetUse && state.taint?.tainted && state.taint.origin && u.origin !== state.taint.origin) return block('tainted');
  }

  const erp = app?.erp === true;
  if (SAFE_METHODS.has(method)) return 'continue';
  if (erp && rules.isReadRequest(req)) return 'continue';
  return spendPermit(req, u, erp, state, rules);
}

/**
 * True when the permit's `sameSite` covers a write to `u`: never on the ERP (the
 * request's origin or the permit's), never after an ERP read (taint), and only
 * on the permit's own port. frames.sameSite ignores ports (right for frames), but
 * for a write gate another port is another service: a grant for localhost:3000
 * must not free writes to a model server or admin API on localhost:9000.
 */
function sameSiteCovers(p, u, erp, state) {
  if (erp || typeof p?.sameSite !== 'string' || !p.sameSite) return false;
  if (state.taint?.tainted) return false;
  if (appRulesFor(state.apps, p.sameSite)?.erp === true) return false;
  let granted;
  try {
    granted = new URL(p.sameSite);
  } catch {
    return false;
  }
  // URL drops a scheme's default port, so 'https://a.com' and 'https://a.com:443' agree
  if (u.port !== granted.port) return false;
  // siteRoot: www.x.com covers its sibling api.x.com (review R2-2)
  return sameSite(u.origin, siteRoot(p.sameSite) ?? p.sameSite);
}

/** A write: passes only by using up a matching part of a live permit (types.md Permit). */
function spendPermit(req, u, erp, state, rules) {
  const block = (why) => ({ fail: 'NET_BLOCKED', why });
  const p = state.permit;
  const free = sameSiteCovers(p, u, erp, state);
  if (!p || (!(p.writes > 0) && !free)) return block('no_permit');
  if (Number.isFinite(p.expiresAt) && Number.isFinite(state.now) && state.now > p.expiresAt) return block('permit_expired');
  const rpc = rules.rpcMethod(u.href, req.postData);
  if (rpc !== null) {
    if (!erp) return block('rpc_off_erp');
    if (rpc === '?') return block('rpc_unparsed');
    const k = Array.isArray(p.methods) ? p.methods.indexOf(rpc) : -1;
    if (k === -1) return block('method_not_permitted');
    const model = rpcModel(u.href, req.postData, rules);
    if (model === MODEL_CLASH) return block('model_mismatch');
    if (p.model) {
      if (model !== p.model) return block('model_mismatch');
    } else if (model) {
      // Odoo 17+ URLs often name no model, so the permit is bound to its first write's model.
      p.model = model;
    }
    p.methods.splice(k, 1);
    p.writes -= 1;
    return 'continue';
  }
  if (erp) return block('non_rpc_write_on_erp');
  if (free) {
    state.passed = 'same_site';
    return 'continue';
  }
  if (!(p.writes > 0) || !p.anyWrite) return block('no_permit');
  p.writes -= 1;
  return 'continue';
}

/**
 * The request of a `Fetch.requestPaused` event. Newer Chrome sends the body as
 * base64 `postDataEntries` and drops `postData`; a body that is not all there
 * stays missing, which rules-odoo treats as a write.
 */
export function requestOf(ev) {
  const r = ev?.request ?? {};
  const req = { url: r.url, method: r.method, hasPostData: r.hasPostData === true, resourceType: ev?.resourceType, frameId: ev?.frameId };
  if (typeof r.postData === 'string') req.postData = r.postData;
  else if (Array.isArray(r.postDataEntries) && r.postDataEntries.length) {
    try {
      req.postData = r.postDataEntries.map((e) => Buffer.from(String(e?.bytes ?? ''), 'base64').toString('utf8')).join('');
    } catch { /* leave it missing */ }
  }
  if (req.postData !== undefined) req.hasPostData = true;
  return req;
}

/**
 * Attach the gate to the pinned session for the whole run.
 * @param {{send:Function, on:Function, targetId?:string}} session
 * @param {{allow:((url:string)=>boolean)|string[]|{allowedSites:any[]}, odooRules?:object,
 *          apps?:Record<string, AppRules>|null, clock?:{now():number},
 *          onBlocked?:(info:{code:'NET_BLOCKED', why:string, host:string|null})=>void,
 *          taint?:()=>{tainted:boolean, origin:string|null},
 *          pageOrigin?:()=>string|null, onWsFrame?:(info:{inWindow:boolean})=>void}} opts
 *   `onBlocked` is how runs.mjs ends the run with `failed{code:"NET_BLOCKED"}`.
 *   `pageOrigin` is the origin of the page the step runs on (the pinned origin); without it
 *   only Ping and CSP reports fail quietly, as before wave 3.
 *   `onWsFrame` hears every WebSocket frame the page sends (count only, never the payload);
 *   only frames inside an act window are counted in the tallies.
 *   WebSocket events need the Network domain on, which cdp/idle.trackNetwork does on this session.
 * @returns {Promise<{openWindow(permit:Permit|null):void, openResetWindow():void, closeWindow():WindowTally|null,
 *          inWindow():boolean, stats():Tally, detach():Promise<void>}>}
 *   Tally = {writes, blocked, quietBlocked, quietWrites, sameSiteWrites, wsFrames}; `closeWindow`
 *   returns the closed window's own tally (the step line's numbers), `stats` the run's.
 *   `quietWrites` (part of quietBlocked) counts quiet blocks that were not a Ping or CSP report;
 *   when it is above 0 the step may have lost a save, so the integrator tells the model and shows
 *   it on the step line. `wsFrames` counts the pinned page's sockets only (see the header).
 */
export async function attach(session, {
  allow, odooRules = defaultOdooRules, apps = null, clock = Date, onBlocked = () => {}, taint = null,
  pageOrigin = null, onWsFrame = null,
} = {}) {
  const allowUrl = allowFn(allow);
  let mainFrameId = session.targetId ?? null;
  try {
    const { frameTree } = await session.send('Page.getFrameTree');
    if (frameTree?.frame?.id) mainFrameId = frameTree.frame.id;
  } catch {
    // keep the target id: Chrome uses it as the main frame id
  }

  /** @type {null | {permit:Permit|null, reset:{used:boolean}|null, tally:object}} */
  let win = null;
  const newTally = () => ({ writes: 0, blocked: 0, quietBlocked: 0, quietWrites: 0, sameSiteWrites: 0, wsFrames: 0 });
  const counts = newTally();
  const bump = (k) => {
    counts[k] += 1;
    if (win) win.tally[k] += 1;
  };
  const pageOriginNow = () => {
    if (typeof pageOrigin !== 'function') return null;
    try {
      const o = pageOrigin();
      return typeof o === 'string' && o ? o : null;
    } catch {
      return null;
    }
  };

  /** Decide one paused request on `target` (the pinned session or a child of it). */
  const onPaused = (target, child) => (ev) => {
    const req = requestOf(ev);
    let decision;
    const before = win?.permit?.writes ?? 0;
    const st = {
      inWindow: win !== null, permit: win?.permit ?? null, reset: win?.reset ?? null,
      allow: allowUrl, apps, odooRules, mainFrameId, now: clock.now(), taint: null, child, passed: null,
    };
    try {
      st.taint = taint ? taint() : null;
      decision = check(req, st);
    } catch {
      decision = { fail: 'NET_BLOCKED', why: 'gate_error' };
    }
    if (decision === 'continue') {
      if ((win?.permit?.writes ?? 0) < before) bump('writes');
      else if (st.passed === 'same_site') bump('sameSiteWrites');
      target.send('Fetch.continueRequest', { requestId: ev.requestId }).catch(() => {});
      return;
    }
    bump('blocked');
    target.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    // Writes that are not the step's effect fail quietly off the ERP: telemetry
    // beacons, and (wave 3) any write with no permit to another site than the page
    // (analytics, error reports). Ending the run on them would stop most real sites.
    if (decision.why === 'no_permit' && appRulesFor(apps, req.url)?.erp !== true) {
      const page = pageOriginNow();
      const erpPage = page !== null && appRulesFor(apps, page)?.erp === true;
      if (QUIET_TYPES.has(req.resourceType) || (page !== null && quietBlock(req, { pageOrigin: page, erp: erpPage }))) {
        bump('quietBlocked');
        if (!QUIET_TYPES.has(req.resourceType)) bump('quietWrites');
        return;
      }
    }
    let host = null;
    try {
      host = new URL(req.url).host;
    } catch { /* keep null */ }
    try {
      onBlocked({ code: 'NET_BLOCKED', why: decision.why, host });
    } catch { /* the caller's bug must not stall the page */ }
  };

  const offs = [session.on('Fetch.requestPaused', onPaused(session, false))];
  // Count only: the payload is never read or kept.
  offs.push(session.on('Network.webSocketFrameSent', () => {
    const inWindow = win !== null;
    if (inWindow) bump('wsFrames');
    try {
      onWsFrame?.({ inWindow });
    } catch { /* the caller's bug must not stall the page */ }
  }));
  const PATTERNS = { patterns: [{ urlPattern: '*', requestStage: 'Request' }] };

  // Cross-origin iframes and workers are their own targets with their own
  // network: their requests never reach the pinned session's Fetch. Auto-attach
  // holds each one paused at start until the same gate is on it.
  const client = session.client;
  const children = new Set();
  const autoAttach = !!(client && typeof client.send === 'function' && typeof client.on === 'function' && session.id);
  if (autoAttach) {
    offs.push(client.on('Target.attachedToTarget', async (ev) => {
      const sid = ev?.sessionId;
      if (typeof sid !== 'string') return;
      const child = { sid, send: (m, p) => client.send(m, p, sid), on: (e, fn) => client.on(e, fn, sid) };
      children.add(child);
      try {
        offs.push(child.on('Fetch.requestPaused', onPaused(child, true)));
        await child.send('Fetch.enable', PATTERNS);
      } catch {
        // a child the gate cannot hold must not run: close it
        client.send('Target.detachFromTarget', { sessionId: sid }).catch(() => {});
        if (ev?.targetInfo?.targetId) client.send('Target.closeTarget', { targetId: ev.targetInfo.targetId }).catch(() => {});
        return;
      }
      if (ev.waitingForDebugger) child.send('Runtime.runIfWaitingForDebugger').catch(() => {});
    }, session.id));
  }

  try {
    await session.send('Fetch.enable', PATTERNS);
    if (autoAttach) await session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  } catch (e) {
    for (const f of offs.splice(0)) f();
    throw e;
  }

  return {
    /** Start an act window. A null permit allows no write at all. The permit is copied. */
    openWindow(permit) {
      win = { permit: permit ? { ...permit, methods: [...(permit.methods ?? [])] } : null, reset: null, tally: newTally() };
    },
    /** Act window for Hands' own ERP sign-out (§8.7): one GET document to RESET_PATH, no writes. */
    openResetWindow() {
      win = { permit: null, reset: { used: false }, tally: newTally() };
    },
    /** End the act window; returns its tally for the step line, or null when none was open. */
    closeWindow() {
      const t = win ? { ...win.tally } : null;
      win = null;
      return t;
    },
    inWindow: () => win !== null,
    stats: () => ({ ...counts }),
    async detach() {
      for (const f of offs.splice(0)) f();
      win = null;
      await session.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
      // a child left with Fetch on and no listener would hang its requests
      for (const c of children) {
        await c.send('Fetch.disable').catch(() => {});
        await client.send('Target.detachFromTarget', { sessionId: c.sid }).catch(() => {});
      }
      children.clear();
      await session.send('Fetch.disable').catch(() => {});
    },
  };
}
