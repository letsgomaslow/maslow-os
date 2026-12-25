// Settle after an act (DESIGN.md §1 step 6, Lane 2; design/chrome.md §5).
//
// Page.lifecycleEvent networkIdle only fires on full loads, and Odoo clicks are
// JSON-RPC with no navigation, so idle is our own measure: no XHR/Fetch/Document
// request in flight for `quietMs`, no DOM mutation for `domQuietMs`, and no
// app busy marker, capped at `capMs`.

import { isolatedEval } from './snapshot.mjs';

const TRACKED_TYPES = new Set(['XHR', 'Fetch', 'Document']);
/** Odoo's bus: old versions long-poll over XHR, new ones use a WebSocket. */
const LONG_POLL_RE = /\/(longpolling|websocket)(\/|\?|$)/;
const trackers = new WeakMap();

/**
 * Start counting in-flight requests on a session. Call it once when the run
 * attaches, so requests that start during an act are counted before
 * `waitIdle` runs; `waitIdle` starts one itself if missing. Long-poll and
 * WebSocket traffic (Odoo's bus) is not counted.
 * @param {{send:Function, on:Function}} session
 * @param {{clock?:{now():number}}} [deps]
 * @returns {Promise<{inflight():number, lastActivity():number, close():void}>}
 */
export async function trackNetwork(session, { clock = Date } = {}) {
  const have = trackers.get(session);
  if (have) return have;
  const live = new Set();
  let last = clock.now();
  const done = (ev) => {
    if (live.delete(ev?.requestId)) last = clock.now();
  };
  const offs = [
    session.on('Network.requestWillBeSent', (ev) => {
      if (!TRACKED_TYPES.has(ev?.type) || LONG_POLL_RE.test(String(ev?.request?.url ?? ''))) return;
      live.add(ev.requestId);
      last = clock.now();
    }),
    session.on('Network.loadingFinished', done),
    session.on('Network.loadingFailed', done),
  ];
  const t = {
    inflight: () => live.size,
    lastActivity: () => last,
    close() {
      for (const off of offs) off();
      trackers.delete(session);
    },
  };
  trackers.set(session, t);
  // Keep Chrome's buffers small: Hands never reads bodies.
  await session.send('Network.enable', { maxTotalBufferSize: 1048576, maxResourceBufferSize: 262144 });
  return t;
}

/** Isolated-world probe: installs one MutationObserver per document, then reports quiet time and busy markers. */
export function domProbeExpression(busySelectors = []) {
  const sels = JSON.stringify(busySelectors.filter((s) => typeof s === 'string' && s.length > 0 && s.length <= 200));
  return `(() => {
  const k = '__handsIdle';
  if (!globalThis[k]) {
    globalThis[k] = { last: Date.now() };
    new MutationObserver(() => { globalThis[k].last = Date.now(); })
      .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  let busy = false;
  for (const s of ${sels}) { try { if (document.querySelector(s)) { busy = true; break; } } catch {} }
  return { since: Date.now() - globalThis[k].last, busy };
})()`;
}

/**
 * Wait until the page is quiet, or the cap.
 * @param {{send:Function, on:Function}} session
 * @param {{quietMs?:number, domQuietMs?:number, capMs?:number, pollMs?:number, busySelectors?:string[],
 *          clock?:{now():number}, sleep?:(ms:number)=>Promise<void>, evaluate?:(expr:string)=>Promise<any>,
 *          signal?:AbortSignal|null}} [opts]
 *   `evaluate` defaults to an isolated-world evaluate (tests pass a fake). `signal` ends the wait early.
 * @returns {Promise<{idle:boolean, waitedMs:number, reason?:'cap'|'aborted'}>} `idle:false` = still busy at the cap
 *   (the step then carries a "page still busy" note).
 */
export async function waitIdle(session, opts = {}) {
  const {
    quietMs = 500, domQuietMs = 300, capMs = 8000, pollMs = 100, busySelectors = [], signal = null,
    clock = Date, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    evaluate = async (expr) => (await isolatedEval(session, expr))?.value,
  } = opts;
  const net = await trackNetwork(session, { clock });
  const expr = domProbeExpression(busySelectors);
  const start = clock.now();
  for (;;) {
    const now = clock.now();
    // A run that ended (NET_BLOCKED, stop) must not wait out the cap.
    if (signal?.aborted) return { idle: false, waitedMs: now - start, reason: 'aborted' };
    let dom = null;
    try {
      dom = await evaluate(expr);
    } catch {
      dom = null; // mid-navigation: no context yet, so not quiet
    }
    const netQuiet = net.inflight() === 0 && now - net.lastActivity() >= quietMs;
    const domQuiet = dom !== null && typeof dom === 'object' && Number(dom.since) >= domQuietMs && dom.busy !== true;
    if (netQuiet && domQuiet) return { idle: true, waitedMs: now - start };
    if (now - start >= capMs) return { idle: false, waitedMs: now - start, reason: 'cap' };
    await sleep(Math.min(pollMs, Math.max(1, capMs - (now - start))));
  }
}

// ---------------------------------------------------------------- wait (WAVE3 §1.5)

const norm = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Whether `text` shows on a Snapshot: in its page text or an element name
 * (case and spacing ignored).
 * @param {{text?:string, elements?:Array}|null} snap
 * @param {string} text
 */
export function textOnPage(snap, text) {
  const want = norm(text);
  if (!want || !snap) return false;
  if (norm(snap.text).includes(want)) return true;
  return (snap.elements ?? []).some((e) => norm(e?.[2]).includes(want));
}

/**
 * The `wait` tool: never opens an act window and sends no input. `until`
 * null waits the seconds out; 'idle' waits for the page to settle (waitIdle,
 * capped at the seconds); 'text' re-reads the page every `pollMs` until
 * `text` shows (textOnPage) or the seconds are up. The run-level allowance
 * (reach-tools createWaitBudget) is the caller's: pass the granted seconds.
 * @param {{send:Function, on:Function}|null} session
 * @param {{seconds:number, until?:'idle'|'text'|null, text?:string|null}} w
 * @param {{read?:()=>Promise<object>, idle?:(o:{capMs:number})=>Promise<{idle:boolean}>,
 *          clock?:{now():number}, sleep?:(ms:number)=>Promise<void>, pollMs?:number, signal?:AbortSignal|null}} [deps]
 *   `read` takes a fresh Snapshot (needed for 'text'); `idle` defaults to waitIdle on the session.
 * @returns {Promise<{met:boolean, waitedMs:number, reason?:'timeout'|'aborted'}>}
 */
export async function waitFor(session, { seconds, until = null, text = null }, deps = {}) {
  const {
    clock = Date, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 500, signal = null,
    read = null, idle = (o) => waitIdle(session, { ...o, clock, sleep, signal }),
  } = deps;
  const capMs = Math.max(0, Math.floor(Number(seconds) || 0)) * 1000;
  const start = clock.now();
  const waited = () => clock.now() - start;
  if (until === 'idle') {
    const r = await idle({ capMs });
    return r?.idle ? { met: true, waitedMs: waited() } : { met: false, waitedMs: waited(), reason: r?.reason === 'aborted' ? 'aborted' : 'timeout' };
  }
  if (until === 'text' && typeof read !== 'function') throw new Error('wait until text needs read');
  for (;;) {
    if (signal?.aborted) return { met: false, waitedMs: waited(), reason: 'aborted' };
    if (until === 'text') {
      let snap = null;
      try {
        snap = await read();
      } catch {
        snap = null; // mid-navigation: try again
      }
      if (textOnPage(snap, text)) return { met: true, waitedMs: waited() };
    }
    const left = capMs - waited();
    if (left <= 0) return until === 'text' ? { met: false, waitedMs: waited(), reason: 'timeout' } : { met: true, waitedMs: waited() };
    await sleep(Math.min(until === 'text' ? pollMs : 1000, left));
  }
}
