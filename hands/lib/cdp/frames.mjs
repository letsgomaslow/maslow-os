// Same-site iframes (WAVE3.md §1.2).
//
// Chrome's site isolation keeps same-site frames in the page's renderer, so a
// DOMSnapshot.captureSnapshot of the page returns them as documents[1..]
// (verify on Chrome 14x). This module decides which of those frame documents
// Hands may read, and where each sits on the page, so the snapshot can number
// their elements after the page's own and `act` can click them through the
// same Input path. Cross-site frames are never attached (no OOPIF sessions):
// they get one line each, "[frame from <host>, not readable]".
//
// Pure: no CDP calls here. snapshot.mjs passes the raw results in.

/** Computed styles requested from DOMSnapshot so a frame's content box is known. */
export const FRAME_STYLES = Object.freeze(['border-left-width', 'border-top-width', 'padding-left', 'padding-top']);
export const MAX_FRAMES = 4;
const MAX_CROSS_LINES = 4;

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Shared suffixes under which unrelated people own sites (a small, built-in
 * stand-in for the Public Suffix List): a host here is never the same site as
 * a subdomain of it (user.github.io is not github.io). Two-letter country
 * second levels (co.uk, com.au, ac.jp, ...) are matched by CC_SECOND_LEVEL.
 */
export const SHARED_SUFFIXES = Object.freeze(new Set([
  'github.io', 'gitlab.io', 'blogspot.com', 'wordpress.com', 'herokuapp.com', 'appspot.com', 'web.app',
  'firebaseapp.com', 'netlify.app', 'vercel.app', 'pages.dev', 'workers.dev', 'azurewebsites.net',
  'cloudfront.net', 'amazonaws.com', 's3.amazonaws.com', 'onrender.com', 'fly.dev', 'glitch.me',
  'ngrok.io', 'ngrok-free.app', 'repl.co', 'myshopify.com', 'surge.sh', 'neocities.org', 'tumblr.com',
]));
const CC_SECOND_LEVEL = /^(ac|co|com|edu|gov|govt|net|org|mil|nic|ne|or|go|gob|gv|nom|ltd|plc|sch|info|biz|web|nhs|police|mod)\.[a-z]{2}$/;

/** @returns {{scheme:string, host:string, port:string}|null} `port` '' for the scheme's default */
function parts(origin) {
  if (typeof origin !== 'string' || !origin || origin === 'null') return null;
  let u;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  return host ? { scheme: u.protocol, host, port: u.port } : null;
}

/**
 * Whether two origins (or URLs) are the same site for Hands: same scheme
 * (http or https only), and the hosts are equal or one is a subdomain of the
 * other. A true eTLD+1 check needs the Public Suffix List, a dependency Hands
 * avoids; instead this rule never merges siblings (a.example.com and
 * b.example.com are NOT the same site here unless one of them is the page),
 * and a shared suffix (SHARED_SUFFIXES, or a country second level such as
 * co.uk) never matches a subdomain of it. IP addresses and single-label hosts
 * (localhost) only match themselves.
 *
 * Ports: with `ports: true` the ports must be equal too (two services on one
 * host are two sites). Without it ports are ignored, as for a web "site".
 * What callers may rely on: true never joins two different registrable
 * domains or two tenants of a shared host; it says nothing about ports unless
 * asked. Frames (this module) pass `ports: true`; the netgate checks the
 * permit's port itself, and write-gate.quietBlock wants a different-port
 * write on the page's host to be loud (not same-site would make it quiet).
 * @param {string} a
 * @param {string} b
 * @param {{ports?: boolean}} [o]
 * @returns {boolean}
 */
export function sameSite(a, b, { ports = false } = {}) {
  const x = parts(a);
  const y = parts(b);
  if (!x || !y || x.scheme !== y.scheme) return false;
  if (ports && x.port !== y.port) return false;
  if (x.host === y.host) return true;
  const [long, short] = x.host.length > y.host.length ? [x.host, y.host] : [y.host, x.host];
  if (!short.includes('.') || IPV4.test(short) || IPV4.test(long) || short.startsWith('[') || long.startsWith('[')) return false;
  if (SHARED_SUFFIXES.has(short) || CC_SECOND_LEVEL.test(short)) return false;
  return long.endsWith('.' + short);
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return 'null';
  }
}

/** Number from a computed style string like "2px"; 0 otherwise. */
function px(s) {
  const n = Number.parseFloat(String(s ?? ''));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * The same-site frame documents of a DOMSnapshot, nested frames included
 * (breadth first), at most `maxFrames`. Each comes with the offset of its
 * content box in the page's viewport, in CSS px: the owner <iframe>'s layout
 * rect plus its border and padding, minus the parent document's scroll, summed
 * down the chain of parents. Frame-local layout rects minus the frame's own
 * scroll plus this offset are page viewport rects.
 *
 * `frameOrigins` (frameId → securityOrigin, from Page.getFrameTree) decides the
 * origin when given, so about:blank and srcdoc frames get their real origin;
 * otherwise the document URL's origin is used (about:blank is then skipped).
 * @param {object} domSnap DOMSnapshot.captureSnapshot result
 * @param {{pageOrigin:string, maxFrames?:number, scale?:number, frameOrigins?:Map<string,string>}} opts
 * @returns {{index:number, origin:string, frameId:string, offset:{x:number, y:number},
 *            clip:{x:number, y:number, w:number, h:number}}[]}
 */
export function frameDocuments(domSnap, { pageOrigin, maxFrames = MAX_FRAMES, scale = 1, frameOrigins } = {}) {
  const docs = domSnap?.documents ?? [];
  const strings = domSnap?.strings ?? [];
  const s = (i) => (Number.isInteger(i) && i >= 0 ? String(strings[i] ?? '') : '');
  const k = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const styleIdx = new Map(FRAME_STYLES.map((name, j) => [name, j]));
  const out = [];
  if (!docs.length || !(maxFrames > 0)) return out;

  // parent document → [{child doc, owner node}]
  const queue = [{ doc: 0, offset: { x: 0, y: 0 }, clip: null }];
  const seen = new Set([0]);
  while (queue.length && out.length < maxFrames) {
    const { doc: di, offset, clip: parentClip } = queue.shift();
    const doc = docs[di] ?? {};
    const cdi = doc.nodes?.contentDocumentIndex ?? { index: [], value: [] };
    const L = doc.layout ?? {};
    const boundsOf = new Map();
    const stylesOf = new Map();
    (L.nodeIndex ?? []).forEach((ni, j) => {
      if (!boundsOf.has(ni)) {
        boundsOf.set(ni, L.bounds?.[j]);
        stylesOf.set(ni, L.styles?.[j]);
      }
    });
    const scrollX = (Number(doc.scrollOffsetX ?? 0) || 0) / k;
    const scrollY = (Number(doc.scrollOffsetY ?? 0) || 0) / k;
    (cdi.index ?? []).forEach((owner, j) => {
      const child = cdi.value?.[j];
      if (!Number.isInteger(child) || seen.has(child) || !docs[child]) return;
      seen.add(child);
      const cd = docs[child];
      const frameId = s(cd.frameId);
      const origin = frameOrigins?.get(frameId) ?? originOf(s(cd.documentURL));
      if (!sameSite(origin, pageOrigin, { ports: true })) return;
      const b = boundsOf.get(owner);
      if (!b) return;
      const st = stylesOf.get(owner) ?? [];
      const style = (name) => (styleIdx.has(name) ? px(s(st[styleIdx.get(name)])) : 0);
      const x = offset.x + b[0] / k - scrollX + style('border-left-width') + style('padding-left');
      const y = offset.y + b[1] / k - scrollY + style('border-top-width') + style('padding-top');
      const w = b[2] / k;
      const h = b[3] / k;
      let clip = { x: offset.x + b[0] / k - scrollX, y: offset.y + b[1] / k - scrollY, w, h };
      if (parentClip) clip = intersect(clip, parentClip);
      if (!clip) return;
      if (out.length >= maxFrames) return;
      const entry = { index: child, origin, frameId, offset: { x, y }, clip };
      out.push(entry);
      queue.push({ doc: child, offset: { x, y }, clip });
    });
  }
  return out;
}

function intersect(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const r = Math.min(a.x + a.w, b.x + b.w);
  const bt = Math.min(a.y + a.h, b.y + b.h);
  return r > x && bt > y ? { x, y, w: r - x, h: bt - y } : null;
}

/**
 * One line per cross-site child frame of the page (any depth), by host,
 * de-duplicated and capped: `[frame from <host>, not readable]`. Frames with
 * no web origin (about:blank, data:) are left out.
 * @param {object} frameTree Page.getFrameTree().frameTree
 * @param {string} pageOrigin
 * @returns {string[]}
 */
export function crossSiteLines(frameTree, pageOrigin) {
  const hosts = [];
  const stack = [...(frameTree?.childFrames ?? [])];
  while (stack.length) {
    const node = stack.shift();
    const f = node?.frame ?? {};
    const origin = f.securityOrigin && f.securityOrigin !== '://' ? f.securityOrigin : originOf(f.url ?? '');
    const p = parts(origin);
    const host = p ? (p.port ? `${p.host}:${p.port}` : p.host) : '';
    if (p && !sameSite(origin, pageOrigin, { ports: true }) && !hosts.includes(host)) hosts.push(host);
    stack.push(...(node?.childFrames ?? []));
  }
  return hosts.slice(0, MAX_CROSS_LINES).map((h) => `[frame from ${h}, not readable]`);
}

/**
 * frameId → securityOrigin for every frame in a Page.getFrameTree result.
 * @param {object} frameTree
 * @returns {Map<string,string>}
 */
export function frameOriginMap(frameTree) {
  const m = new Map();
  const stack = frameTree ? [frameTree] : [];
  while (stack.length) {
    const node = stack.pop();
    const f = node?.frame;
    if (f?.id && typeof f.securityOrigin === 'string') m.set(f.id, f.securityOrigin);
    stack.push(...(node?.childFrames ?? []));
  }
  return m;
}
