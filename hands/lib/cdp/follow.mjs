// Following a new tab (WAVE3.md §1.3).
//
// Many sites open their real work in a new tab (Canva's "Create a design",
// "Open in new tab" links). Until wave 3 any new target in an act window was
// closed and ended the run (NEW_TARGET). act.setup() now asks this follower:
// it waits up to `waitMs` for the new tab's first URL, then follows it only
// when that URL's origin is allowed and not blocked by taint. Following means:
// attach a session, `rebind(session)` (the engine moves netgate, watch, act
// and snapshot onto it), bring it to the front, and close the old tab only if
// it was blank. A tab the gate does not allow is closed (by act) and the run
// goes on with a note for the brain. If attaching or rebinding fails, the
// error goes back to act, which closes the tab and ends the run (NEW_TARGET).

import { hostOf } from '../log.mjs';

const BLANK = new Set(['', 'about:blank', 'chrome://newtab/', 'chrome://new-tab-page/']);
const isBlank = (url) => BLANK.has(String(url ?? ''));

/**
 * The page the engine's own Hands browser opens on in the maslow-hands package (cdp/launch.mjs
 * PACKAGED_DEFAULT_URL). Chrome refuses `--app=about:blank` (not a web-safe scheme) and opens a
 * normal window on its New Tab page instead (checked 2026-12-25), so the blank page is this
 * data: page, which Chrome does open as an app window titled "Maslow Hands".
 */
export const HANDS_START_PAGE = 'data:text/html,<title>Maslow Hands</title>';
/** Pages with no site in them, exactly (no fragment, no query): Chrome's blank tabs and ours. */
export const START_PAGES = Object.freeze(['about:blank', 'chrome://newtab/', 'chrome://new-tab-page/', HANDS_START_PAGE]);
/**
 * True for a blank page (START_PAGES). runs.mjs lets it pass the observe site check on the
 * desktop profile (2026-12-25), so the first task in a fresh Hands browser can navigate away.
 * @param {unknown} url
 */
export const isStartPage = (url) => typeof url === 'string' && START_PAGES.includes(url);

function originOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * @param {{client:{send:Function, on:Function},
 *          allow:(url:string)=>boolean, taint?:(url:string)=>boolean,
 *          attach:(targetId:string)=>Promise<object>, rebind:(session:object)=>Promise<void>|void,
 *          previous?:()=>({targetId:string, url:string}|null),
 *          clock?:{now():number}, sleep?:(ms:number)=>Promise<void>, waitMs?:number, pollMs?:number}} deps
 *   `allow`: the URL's origin is on the allowed list (settings.originAllowed);
 *   `taint`: true when the run's taint forbids leaving its origin for this URL;
 *   `previous`: the tab being left, so a blank one can be closed.
 * @returns {{onNewTarget(info:object):Promise<'follow'|'close'>, notes():string[], close():void}}
 */
export function createTabFollower({
  client, allow, taint = () => false, attach, rebind, previous = null,
  clock = Date, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), waitMs = 3000, pollMs = 100,
}) {
  if (typeof client?.on !== 'function' || typeof allow !== 'function' || typeof attach !== 'function' || typeof rebind !== 'function') {
    throw new Error('createTabFollower needs client, allow, attach and rebind');
  }
  const pending = [];
  const urls = new Map(); // targetId → latest URL seen
  let busy = false;
  const off = client.on('Target.targetInfoChanged', (ev) => {
    const t = ev?.targetInfo;
    if (t?.targetId && urls.has(t.targetId) && !isBlank(t.url)) urls.set(t.targetId, String(t.url));
  });

  async function firstUrl(info) {
    const id = info.targetId;
    if (!isBlank(info.url)) return String(info.url);
    urls.set(id, '');
    const start = clock.now();
    try {
      for (;;) {
        const u = urls.get(id);
        if (u) return u;
        if (clock.now() - start >= waitMs) return '';
        await sleep(Math.max(1, Math.min(pollMs, waitMs - (clock.now() - start))));
      }
    } finally {
      urls.delete(id);
    }
  }

  return {
    async onNewTarget(info = {}) {
      if (busy || typeof info.targetId !== 'string') {
        pending.push('Another new tab tried to open; it was closed.');
        return 'close';
      }
      busy = true;
      try {
        const url = await firstUrl(info);
        if (!url) {
          pending.push('A new tab opened but did not load in time; it was closed.');
          return 'close';
        }
        const origin = originOf(url);
        if (!origin || !allow(url) || taint(url)) {
          pending.push(`A new tab tried to open ${hostOf(url) || 'another site'}; it was closed.`);
          return 'close';
        }
        const old = typeof previous === 'function' ? previous() : null;
        const session = await attach(info.targetId);
        await rebind(session);
        await client.send('Target.activateTarget', { targetId: info.targetId }).catch(() => {});
        // a blank tab, or the Hands browser's own start page (HANDS_START_PAGE), is not left behind
        if (old?.targetId && old.targetId !== info.targetId && (isBlank(old.url) || isStartPage(old.url))) {
          await client.send('Target.closeTarget', { targetId: old.targetId }).catch(() => {});
        }
        pending.push(`A new tab opened: ${origin}. You are now on it.`);
        return 'follow';
      } finally {
        busy = false;
      }
    },
    /** History notes since the last call (each note is given once). */
    notes() {
      return pending.splice(0);
    },
    /** Stop listening (run end). */
    close() {
      if (typeof off === 'function') off();
    },
  };
}
