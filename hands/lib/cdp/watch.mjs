// Visitor touch watcher (DESIGN.md §2 Lane 2, §8.7).
//
// A pointerdown listener in Hands' own isolated world reports, through a
// binding that only that world can see, every event with `isTrusted === true`.
// Page scripts cannot fake a trusted event, but Hands' own CDP input is trusted
// too, so events inside Hands' dispatch windows are dropped here. What is left
// is a human touch: it drives Guide progress, the takeover backup, the 90 s
// visitor idle reset and the ERP fresh-touch check.
//
// If a page swallows pointerdown before our listener runs, Hands sees no touch:
// the idle reset then fires early and the fresh-touch check fails. Both are the
// safe direction.

import { ERP_FRESH_TOUCH_S, VISITOR_IDLE_S } from '../protocol.mjs';
import { isolatedWorld, isolatedEval } from './snapshot.mjs';

export const WATCH_WORLD = 'hands-watch';
export const BINDING = '__handsPointer';
/** Over this many reports a second, the rest are ignored (a page cannot flood the engine). */
const MAX_PER_SECOND = 20;

/** The isolated-world listener. Installed once per document. */
export const WATCH_SOURCE = `(() => {
  if (globalThis.__handsWatchInstalled) return true;
  globalThis.__handsWatchInstalled = true;
  addEventListener('pointerdown', (e) => {
    if (e.isTrusted !== true) return;
    try { globalThis.${BINDING}(JSON.stringify({ trusted: true, t: performance.timeOrigin + e.timeStamp, pt: String(e.pointerType || '') })); } catch {}
  }, { capture: true, passive: true });
  return true;
})()`;

/**
 * Watch for human pointerdowns on the pinned target for one run.
 * @param {{send:Function, on:Function}} session
 * @param {(touch:{at:number, pointerType:string})=>void} cb called for each counted touch
 * @param {{clock?:{now():number}, isOwnInput?:(t:number)=>boolean,
 *          idleMs?:number, onIdle?:()=>void,
 *          setTimeout?:Function, clearTimeout?:Function,
 *          evaluate?:(expr:string)=>Promise<any>}} [opts]
 *   `isOwnInput` is act's: true for a time inside Hands' dispatch windows. Both the
 *   page's event time and the arrival time are checked, so clock skew between
 *   page and engine can only drop more events, never count Hands' own.
 *   `onIdle` fires once after `idleMs` (default 90 s) without a counted touch.
 * @returns {Promise<{lastTouchAt():number|null, freshTouch(withinMs?:number):boolean,
 *          count():number, activity(o?:{presence?:boolean}):void, close():Promise<void>}>}
 */
export async function watchPointer(session, cb = () => {}, opts = {}) {
  const clock = opts.clock ?? Date;
  const isOwn = opts.isOwnInput ?? (() => false);
  const idleMs = opts.idleMs ?? VISITOR_IDLE_S * 1000;
  const st = opts.setTimeout ?? setTimeout;
  const ct = opts.clearTimeout ?? clearTimeout;
  const evaluate = opts.evaluate ?? (async (expr) => {
    const contextId = await isolatedWorld(session, WATCH_WORLD);
    return isolatedEval(session, expr, { contextId });
  });

  let last = null;
  let counted = 0;
  let closed = false;
  let idleTimer = null;
  let bucket = { sec: -1, n: 0 };

  const armIdle = () => {
    if (!opts.onIdle || closed) return;
    if (idleTimer) ct(idleTimer);
    idleTimer = st(() => {
      idleTimer = null;
      if (!closed) opts.onIdle();
    }, idleMs);
    idleTimer?.unref?.();
  };

  const off = session.on('Runtime.bindingCalled', (ev) => {
    if (closed || ev?.name !== BINDING || typeof ev.payload !== 'string' || ev.payload.length > 512) return;
    const now = clock.now();
    const sec = Math.floor(now / 1000);
    if (bucket.sec !== sec) bucket = { sec, n: 0 };
    if (++bucket.n > MAX_PER_SECOND) return;
    let msg;
    try {
      msg = JSON.parse(ev.payload);
    } catch {
      return;
    }
    if (msg?.trusted !== true || !Number.isFinite(msg.t)) return;
    if (isOwn(msg.t) || isOwn(now)) return;
    last = now;
    counted += 1;
    armIdle();
    try {
      cb({ at: now, pointerType: typeof msg.pt === 'string' ? msg.pt.slice(0, 16) : '' });
    } catch { /* the caller's bug must not stop the watcher */ }
  });

  // The binding is visible only in contexts named WATCH_WORLD, so page scripts cannot call it.
  let identifier;
  try {
    await session.send('Runtime.addBinding', { name: BINDING, executionContextName: WATCH_WORLD });
    ({ identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH_SOURCE, worldName: WATCH_WORLD }));
  } catch (e) {
    closed = true;
    off();
    throw e;
  }
  try {
    await evaluate(WATCH_SOURCE);
  } catch {
    // mid-navigation: the new-document script installs it
  }
  armIdle();

  return {
    lastTouchAt: () => last,
    /** A counted touch within `withinMs` (default 60 s, §8.7). */
    freshTouch: (withinMs = ERP_FRESH_TOUCH_S * 1000) => last !== null && clock.now() - last <= withinMs,
    count: () => counted,
    /**
     * Visitor activity outside the page (a tap on the overlay, a voice answer):
     * restarts the idle timer. `presence` (a trusted touch on the overlay)
     * also counts for freshTouch; voice does not, it proves no one is at the screen.
     * @param {{presence?:boolean}} [o]
     */
    activity({ presence = false } = {}) {
      if (closed) return;
      if (presence) last = clock.now();
      armIdle();
    },
    async close() {
      if (closed) return;
      closed = true;
      off();
      if (idleTimer) ct(idleTimer);
      await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
      await session.send('Runtime.removeBinding', { name: BINDING }).catch(() => {});
    },
  };
}
