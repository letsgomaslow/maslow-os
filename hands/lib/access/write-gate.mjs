// The write gate per profile (WAVE3.md §2.1, lane R2).
//
// Pure decisions only; cdp/netgate.mjs stays the one enforcer.
//
// - ERP origins (apps.json erp:true): exactly the old rules, on every profile.
//   An ERP permit never gains `sameSite`.
// - Desktop profile (or a kiosk whose owner set writeGate.kioskSameSite): on a
//   non-ERP app the person has granted, every step's permit carries
//   `sameSite: <pinned origin>`. The netgate lets a non-RPC write to a URL that
//   is sameSite (cdp/frames.mjs) with that origin through without using up the
//   permit's write, so autosaves and GraphQL reads sent as POST no longer end
//   the run. Anything else still needs the permit's own write.
// - Cross-site writes with no permit (tracking, error reports, analytics) on a
//   non-ERP page fail quietly (BlockedByClient, counted, no run end), on every
//   profile. Same-site writes with no permit on a strict kiosk still end the run.
// - "Same site" here is frames.sameSite against siteRoot(page): a leading `www.`
//   is dropped first, so a save from www.canva.com to api.canva.com is same-site
//   (free with a sameSite permit, loud without one), never a quiet drop
//   (review R2-2). The netgate also requires the permit's own port (R2-1).

import { sameSite } from '../cdp/frames.mjs';

export const GATES = Object.freeze(['strict', 'same_site']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** `https://host[:port]` of a URL or origin, or null (http and https only). */
function originOf(s) {
  if (typeof s !== 'string' || !s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * The origin the same-site rule compares against: the origin with a leading
 * `www.` dropped from its host, so a page on www.canva.com covers its sibling
 * api.canva.com (both are subdomains of canva.com). frames.sameSite itself
 * (R1's) never merges siblings; this is the one widening, and only for `www.`.
 * The port is kept. IP hosts, single-label hosts and `www.<one label>` are
 * returned unchanged. null for anything that is not an http(s) origin or URL.
 * @param {string} s
 * @returns {string|null}
 */
export function siteRoot(s) {
  const o = originOf(s);
  if (!o) return null;
  const u = new URL(o);
  const host = u.hostname.toLowerCase();
  const rest = host.startsWith('www.') ? host.slice(4) : '';
  if (!rest || !rest.includes('.') || IPV4.test(rest) || host.startsWith('[')) return o;
  return `${u.protocol}//${rest}${u.port ? `:${u.port}` : ''}`;
}

/**
 * Which gate a run gets. Anything but an explicit desktop profile (or the
 * owner's kiosk opt-in) is strict.
 * @param {{profile?:string, settings?:{writeGate?:{kioskSameSite?:boolean}}|null}} o
 * @returns {'strict'|'same_site'}
 */
export function gateProfile({ profile, settings } = {}) {
  if (profile === 'desktop') return 'same_site';
  if (profile === 'kiosk' && settings?.writeGate?.kioskSameSite === true) return 'same_site';
  return 'strict';
}

/**
 * The permit a step runs with: risk/policy's `permitFor` result, plus
 * `sameSite` when the gate allows it. Never widens an ERP permit (one with
 * RPC methods, or `erp` true), never turns a refused step (null) into a permit.
 * @param {import('../cdp/netgate.mjs').Permit|null} base
 * @param {{gate?:string, erp?:boolean, granted?:boolean, origin?:string}} o
 *   `origin`: the run's pinned origin (the page the step runs on).
 * @returns {import('../cdp/netgate.mjs').Permit & {sameSite?:string}|null}
 */
export function stepPermit(base, { gate, erp, granted, origin } = {}) {
  if (!base || typeof base !== 'object') return null;
  const out = { ...base, methods: [...(Array.isArray(base.methods) ? base.methods : [])] };
  delete out.sameSite; // only this function sets it
  const o = originOf(origin);
  if (gate !== 'same_site' || erp !== false || granted !== true || !o || out.methods.length) return out;
  out.sameSite = o;
  return out;
}

/**
 * Whether a write the netgate refused for want of a permit fails quietly
 * (no NET_BLOCKED, no run end): a non-document request to another site than
 * the page, while neither the page nor the request is on the ERP. The caller
 * only asks this about `no_permit` refusals.
 * @param {{url:string, method?:string, resourceType?:string}} req
 * @param {{pageOrigin?:string|null, erp?:boolean}} o
 * @returns {boolean}
 */
export function quietBlock(req, { pageOrigin, erp } = {}) {
  if (erp !== false) return false;
  if (!req || req.resourceType === 'Document') return false;
  if (SAFE_METHODS.has(String(req.method ?? '').toUpperCase())) return false;
  const page = siteRoot(pageOrigin ?? '');
  const to = originOf(req.url);
  if (!page || !to) return false;
  return !sameSite(to, page);
}
