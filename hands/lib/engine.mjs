// Engine wiring (DESIGN.md §1, §2 Lane 6): settings, status, the brain router,
// the run manager, the socket, and the per-run Chrome link.
//
//   createEngine({env}).start()   is what `hands serve` runs under maslow-hands.service.
//
// The idle engine holds only the socket: no CDP connection, no Hyprland
// watcher, no keyring read and no timers besides the overlay heartbeat while a
// result is still on screen. Chrome is reached only inside a run, through
// createBrowserOpener(), after the gate (§8.1) has passed.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { socketPath, statusPath, configPath, handsRoot, demoProfile } from './paths.mjs';
import { CHECK_PROVIDER_MIN_S, REVEAL_BAND, PROVIDER_INFO } from './protocol.mjs';
import { load as loadSettingsFile, originAllowed, providerFor } from './settings.mjs';
import { info as logInfo, safeText, appendActivity as logAppendActivity, appendAudit as logAppendAudit } from './log.mjs';
import { serve, HandsError } from './server/socket.mjs';
import { createStatus } from './server/status.mjs';
import { RunManager, LISTEN_CONN, LIVE_CONN } from './server/runs.mjs';
import { isHubPeer, peerIs as defaultPeerIs } from './server/peers.mjs';
import { createRouter } from './providers/router.mjs';
import { createProvider as defaultCreateProvider } from './providers/index.mjs';
import { createScriptedProvider } from './providers/scripted.mjs';
import { check as gateCheck, watchDuringRun } from './cdp/gate.mjs';
import { createLauncher } from './cdp/launch.mjs';
import { CdpClient } from './cdp/client.mjs';
import { hypr as hyprQuery, mapWindows, pickTarget } from './cdp/windows.mjs';
import { snapshot as takeSnapshot, isolatedEval } from './cdp/snapshot.mjs';
import { rectToScreen } from './cdp/coords.mjs';
import { setup as actSetup } from './cdp/act.mjs';
import { attach as netgateAttach, appRulesFor, RESET_PATH } from './cdp/netgate.mjs';
import { waitIdle as cdpWaitIdle, trackNetwork as cdpTrackNetwork } from './cdp/idle.mjs';
import { watchPointer as cdpWatchPointer } from './cdp/watch.mjs';
import { loadAllowlist as odooAllowlist, loadOdooConfig as odooConfig, createOdooConnector } from './connectors/odoo.mjs';
import { erpOrigin } from './connectors/odoo-page.mjs';
import { sensitiveFields } from './connectors/odoo-policy.mjs';
// wave 1 (design/WAVE1-FULL-PRODUCT.md)
import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import { promisify } from 'node:util';
import { ACCESS_MODES } from './protocol.mjs';
import { wideSettings, snapshotBudget } from './settings.mjs';
import { profileOf, listTargets, isDemoClient } from './access/modes.mjs';
import { demoChromePids } from './cdp/discover.mjs';
import { createAccessState } from './access/runtime.mjs';
import { createGrants, grantScope } from './access/grants.mjs';
import { captureChrome, toSpace, cropAround, fromSpace } from './perceive/capture.mjs';
import { marksFromDom, renderMarks, sensitiveRects } from './perceive/som.mjs';
import { createRouteRegistry, PIXEL_COVERAGE_EXPR } from './perceive/routes.mjs';
import { cropCheck } from './perceive/crop-check.mjs';
import { createDesktopOpener } from './server/desktop-target.mjs';
import { createDesktopInput, loadCalibration } from './desktop/input.mjs';
import { hyprDispatch } from './desktop/hyprctl.mjs';
import { createAtspi } from './desktop/atspi.mjs';
import { openKb, ensureKbIndex } from './knowledge/kb.mjs';
// 2026-12-26 (owner): preference memory, read before an app is chosen (desktop profile runs)
import { createPreferences, PrefError } from './memory/preferences.mjs';
import { memoryBackend, kbFileOf } from './memory/backend.mjs';
import { loadDesktopApps, hintsFor } from './knowledge/hints.mjs';
import { createMcpRegistry, serversFor } from './mcpc/registry.mjs';
import { connectState } from './connect/connect.mjs';
import { createExcalidrawAdapter } from './adapters/excalidraw.mjs';
// wave 3 (design/WAVE3.md §1.3, §1.5): follow a new tab the gate allows
import { createTabFollower } from './cdp/follow.mjs';
import { orbFullscreenAllowed } from './access/orb-policy.mjs';
import { stateDir } from './paths.mjs';
// wave 2 (design/WAVE2.md): presets, business rules, saved steps, Canva/Miro connectors
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { presenterFlag } from './paths.mjs';
import { presetById, builtinForAccess, defaultsPresets, presetsFor, presetUi, OPEN_PRESET } from './access/presets.mjs';
import { createPresetState } from './access/preset-state.mjs';
import { effectiveAccess } from './access/modes.mjs';
import { loadPolicies, policyDirs, needsReload } from './policy/load.mjs';
import { policySummary } from './policy/evaluate.mjs';
import { createMemoryStore } from './memory/store.mjs';
import { loadCatalog, reconcileTools, CATALOG_IDS } from './mcpc/catalog.mjs';
import { detectBridge, BRIDGE } from './mcpc/bridge.mjs';
import { signIn as connectorSignIn, signOut as connectorSignOut, signOutOperator, sweepOperators, signedIn as connectorSignedIn } from './mcpc/signin.mjs';
// HUB-PLAN-2026-12-24 Phase 4: push-to-talk and spoken results through OpenRouter
import { createSpeech, speechSettings } from './speech/index.mjs';
import { createLive, createDayStore, liveSettings } from './speech/live.mjs';
import { synthesize as ttsSynthesize, playWav as ttsPlayWav, espeak as ttsEspeak } from './speech/tts.mjs';
import { toWords } from './speech/numwords.mjs';
import { keyReader } from './providers/keyring.mjs';
import { readActivePort } from './cdp/discover.mjs';
import { isErpTarget } from './access/modes.mjs';
import { captureWindow } from './perceive/capture.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHostTools } from './desktop/commands.mjs';
import { validateRequest, MAX_GOAL_CHARS, STEER_MAX_CHARS } from './protocol.mjs';
// trace.v1 (Experiment A, maslowd r8 §7): observe only
import { createTracer, buildInfo, runStateOf, NOOP_TRACER } from './trace.mjs';

export const VERSION = '0.1.0';
// Hub, Voice and CLI peer checks live in server/peers.mjs (R2#12); re-exported for callers.
export { HUB_PROGRAMS, isHubPeer } from './server/peers.mjs';
// Dev-only files (providers/dev-script.mjs, eval-driver.mjs) are never imported
// statically, so a release tree without them still loads (UPSTREAM.md §4). The
// eval (eval/run.mjs, bin/hands-recipes) imports createEvalDriver from eval-driver.mjs.
/** Act failures the brain is told about; anything else coded ends the run. */
/** How long after start a desktop without a knowledge index starts building one (2026-12-26). */
export const KB_BUILD_DELAY_MS = 20_000;
const SOFT_ACT_CODES = new Set(['NO_TARGET', 'COVERED', 'INVALID_REQUEST']);
const TARGETED = new Set(['click', 'type', 'highlight']);
/** CSS px per scroll_at amount step on the CDP route. */
const WHEEL_CSS_PX = 100;
/** Label of the focused element (never a text field's value): aria-label, its <label>, title, a button's text. */
const FOCUSED_LABEL_EXPR = String.raw`(() => {
  let e = document.activeElement;
  while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement;
  if (!e || e === document.body || e === document.documentElement || e.tagName === 'IFRAME') return '';
  const role = (e.getAttribute('role') || '').toLowerCase();
  const pressable = ['BUTTON', 'A', 'SUMMARY'].includes(e.tagName) || /^(button|link|menuitem|tab|option|switch)$/.test(role);
  const t = e.getAttribute('aria-label') || (e.labels && e.labels[0] && e.labels[0].innerText)
    || e.getAttribute('title') || (pressable ? e.innerText : '')
    || (e.tagName === 'INPUT' && /^(submit|button|reset)$/i.test(e.type) ? e.value : '') || '';
  return String(t).replace(/\s+/g, ' ').trim().slice(0, 80);
})()`;
const MEDIA_EXPR = "[...document.querySelectorAll('video,audio')].some((m) => !m.paused && !m.muted && m.volume > 0)";

/**
 * Every origin that is the ERP (review 2026-12-21 #4): config/odoo.json's live origin (devOrigin
 * when set), its production host, and every apps.json origin marked `erp:true`. `known` is false
 * when none of them could be read: callers then refuse ERP-sensitive work (fail closed).
 * @param {{loadOdooConfig?:() => object, apps?:object|null}} o
 * @returns {{origins:string[], hosts:string[], known:boolean}}
 */
export function erpOriginsFrom({ loadOdooConfig, apps } = {}) {
  const origins = new Set();
  try {
    const c = loadOdooConfig?.();
    origins.add(erpOrigin(c));
    if (typeof c?.host === 'string' && c.host) origins.add(new URL(`https://${c.host}`).origin);
  } catch { /* missing or invalid config: apps.json may still say */ }
  for (const [o, r] of Object.entries(apps && typeof apps === 'object' ? apps : {})) {
    if (r?.erp !== true) continue;
    try {
      origins.add(new URL(o).origin);
    } catch { /* not an origin */ }
  }
  const list = [...origins].filter((o) => o && o !== 'null');
  const hosts = new Set();
  for (const o of list) {
    try {
      const u = new URL(o);
      hosts.add(u.host);
      hosts.add(u.hostname);
    } catch { /* skip */ }
  }
  return { origins: list, hosts: [...hosts], known: list.length > 0 };
}

/**
 * Hands Live's per-day stores (WIRING.md 7) under the Hands state dir: today's realtime spend
 * charged from cost events (`live-spend.json`, the budget) and the spend estimated but not yet
 * confirmed (`live-estimate.json`). Each holds `{day, usd}` (mode 0600) and starts again at local
 * midnight; a failed load starts at 0 and a failed save keeps the total in memory (createDayStore).
 * @param {{env?:object, clock?:{now():number}, fs?:{readFileSync:Function, writeFileSync:Function, mkdirSync:Function}}} [o]
 * @returns {{budget:{spent():number, charge(usd:number):void}, estimates:{get():number, add(usd:number):void}}}
 */
export function liveStores({ env = process.env, clock = Date, fs = { readFileSync, writeFileSync, mkdirSync } } = {}) {
  const dir = stateDir(env);
  const store = (name) => {
    const f = join(dir, name);
    return createDayStore({
      clock,
      load: () => JSON.parse(fs.readFileSync(f, 'utf8')),
      save: (v) => {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(f, JSON.stringify(v), { mode: 0o600 });
      },
    });
  };
  const spend = store('live-spend.json');
  const estimates = store('live-estimate.json');
  return { budget: { spent: () => spend.get(), charge: (usd) => spend.add(usd) }, estimates };
}

/** Longest CDP /json/list reply read (the tab list). */
const TABS_MAX_BYTES = 1024 * 1024;

/**
 * The Hands browser's open tabs (CDP `/json/list`, type `page`) for Hands Live's sensitiveScreen()
 * (WIRING.md 4): `[]` when no Hands browser is running (no DevToolsActivePort, or nothing listens on
 * it). Throws when the list cannot be read (the caller then says "unknown").
 * @param {{env?:object, fetch?:typeof fetch, readPort?:Function, timeoutMs?:number}} [o]
 * @returns {Promise<{url:string, title:string}[]>}
 */
export async function browserTabs({ env = process.env, fetch: fetchFn = globalThis.fetch, readPort = readActivePort, timeoutMs = 1000 } = {}) {
  const active = readPort(demoProfile(env));
  if (!active) return [];
  let res;
  try {
    res = await fetchFn(`http://127.0.0.1:${active.port}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    // a port file left behind by a browser that has quit: nothing is open there
    const code = e?.cause?.code ?? e?.code;
    if (code === 'ECONNREFUSED') return [];
    throw e;
  }
  if (!res.ok) throw new Error('tabs: bad reply');
  const text = await res.text();
  if (Buffer.byteLength(text) > TABS_MAX_BYTES) throw new Error('tabs: reply too large');
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error('tabs: not a list');
  return list.filter((t) => t?.type === 'page' && typeof t.url === 'string').map((t) => ({ url: t.url, title: typeof t.title === 'string' ? t.title : '' }));
}

/**
 * Hands Live's sensitiveScreen() (WIRING.md 4, final review: screen privacy by what is open now).
 * true: an ERP tab (any, focused or not), an ERP window (title or Chrome app class), or a tab of a
 * tainted or ERP run (the current one, else the last) is open; a tainted run that kept no pages
 * counts as still showing. null: cannot tell (no ERP origin known, the window list or the tabs
 * unreadable). false only when every check passed. ask_brain describes the screen only on false.
 * @param {{erp:() => {origins:string[], hosts:string[], known:boolean}, clients:() => Promise<unknown>,
 *          tabs:() => Promise<unknown>, access?:() => object, run:() => object|null}} d
 * @returns {Promise<boolean|null>}
 */
export async function sensitiveScreenFrom({ erp: erpOf, clients: clientsOf, tabs: tabsOf, access = () => null, run: runOf }) {
  let erp;
  try {
    erp = erpOf();
  } catch {
    return null;
  }
  if (!erp?.known) return null;
  let clients;
  let tabs;
  try {
    clients = await clientsOf();
    tabs = await tabsOf();
  } catch {
    return null;
  }
  if (!Array.isArray(clients) || !Array.isArray(tabs)) return null;
  const origin = (u) => {
    try {
      return new URL(u).origin;
    } catch {
      return null;
    }
  };
  if (tabs.some((t) => erp.origins.includes(origin(t?.url)))) return true;
  let acc = null;
  try {
    acc = access();
  } catch { /* the floor titles still apply */ }
  if (clients.some((c) => isErpTarget({ title: c?.title, cls: c?.class }, acc, { erpHosts: erp.hosts }))) return true;
  const last = runOf();
  if (last && (last.tainted || last.erpTouched)) {
    const urls = last.urls instanceof Set ? last.urls : null;
    // a page is its origin and path: another hash or query is still the page the run saw (review #9)
    const page = (u) => {
      try {
        const x = new URL(u);
        return x.origin + x.pathname;
      } catch {
        return typeof u === 'string' ? u : null;
      }
    };
    const seen = urls ? new Set([...urls].map(page)) : null;
    if (!seen || seen.size === 0 || tabs.some((t) => seen.has(page(t?.url)))) return true;
  }
  return false;
}

/** config/apps.json, per origin (Lane 2). */
export function loadApps({ fs = { readFileSync } } = {}) {
  const apps = JSON.parse(fs.readFileSync(configPath('apps.json'), 'utf8'));
  if (!apps || typeof apps !== 'object' || Array.isArray(apps)) throw new Error('apps.json: not an object');
  return apps;
}

/**
 * The execFile the desktop route hands to grim (perceive/capture.mjs runGrim awaits it for
 * `{stdout}`), so it must be the promise form. Desktop input (ydotool) takes the callback form.
 */
export const desktopExecFile = promisify(nodeExecFile);

/** How long a run waits for the window of a Hands browser it just launched (2026-12-25 first-run race). */
export const FRESH_WINDOW_WAIT_MS = 10_000;
const FRESH_WINDOW_STEP_MS = 250;
// pickTarget reasons a window that is still appearing gives: none on the workspace yet, or not matched to its tab yet
const FRESH_WAIT_REASONS = new Set(['no_demo_window', 'unmapped']);

/**
 * The per-run Chrome link used by RunManager (`openBrowser`). Every CDP piece
 * is a dependency so tests can check, without Chrome, that Guide and dry_run
 * never set up the actor (no Input.*, no navigation). One exception (2026-12-25, owner: desktop
 * is full control): a desktop Open Guide run (`guideNav`, decided by runs.mjs) gets an actor that
 * may only open a site (open_site, in the netgate's act window); it still never taps or types.
 *
 * `launcher` (cdp/launch.mjs) lets the desktop profile start its own Hands browser when a run
 * opens and none is up; `ensureBrowser` is that one step. A caller that brings its own
 * `gateCheck` and no `ensureBrowser` never launches anything.
 * @param {{env?:NodeJS.ProcessEnv, loadSettings:() => {settings:object}, launcher?:object, deps?:object}} opts
 * @returns {(o:{run:string, mode:string, onEnd:Function, onTouch:Function, onIdle:Function, taint:Function,
 *            onDialog?:Function}) => Promise<object>}
 */
export function createBrowserOpener({ env = process.env, loadSettings, launcher = createLauncher({ env }), deps = {} }) {
  const profileNow = () => profileOf(loadSettings().settings);
  const x = {
    gateCheck: () => gateCheck({ env, profile: profileNow(), launched: launcher.launched }),
    connect: (wsUrl) => CdpClient.connect(wsUrl),
    hypr: (cmd) => hyprQuery(cmd, { env }),
    mapWindows,
    pickTarget,
    snapshot: takeSnapshot,
    setupActor: actSetup,
    attachNetgate: netgateAttach,
    watchPointer: cdpWatchPointer,
    waitIdle: cdpWaitIdle,
    trackNetwork: cdpTrackNetwork,
    evaluate: (session, expr) => isolatedEval(session, expr),
    evaluateRef: (session, expr, objectGroup) => isolatedEval(session, expr, { returnByValue: false, objectGroup }),
    loadApps: () => loadApps(),
    loadAllowlist: () => odooAllowlist(),
    loadOdooConfig: () => odooConfig(),
    createOdooConnector,
    // audit lines go to this engine's state dir (an eval's private one), not process.env's
    appendAudit: (e) => logAppendAudit(e, { env }),
    captureChrome,
    cropCheck,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    ...deps,
  };
  x.ensureBrowser = deps.ensureBrowser ?? (deps.gateCheck ? x.gateCheck : () => launcher.ensure({ gate: x.gateCheck, profile: profileNow() }));

  return async function openBrowser({ mode, onEnd, onTouch, onIdle, taint, onDialog, anySite = false, guideNav = false }) {
    // a Guide run that may open a site (desktop Open only); its actor takes open_site and nothing else
    const navOnly = mode === 'guide' && guideNav === true;
    // wave 3 §1.1: the page text budget for this profile (or the owner's), same-site frames read
    // final judge F2: a free Groq brain gets a smaller page (settings.mjs snapshotBudget)
    const snapOpts = () => ({ viewportOnly: true, ...snapshotBudget(loadSettings().settings), frames: true });
    const g = await x.ensureBrowser();
    if (!g.ok) throw new HandsError('CDP_GATE', 'gate', { reason: g.reason });
    const undo = [];
    const unwind = async () => {
      for (const f of undo.splice(0).reverse()) {
        try {
          await f();
        } catch { /* best effort */ }
      }
    };
    const client = await x.connect(g.wsUrl);
    undo.push(() => client.close());
    try {
      // A Hands browser the launcher has just started (`fresh`, desktop profile only) answers on
      // its DevTools port before Hyprland lists its window or its title settles: wait for it
      // (bounded). A browser that was already up, and every kiosk, is picked once, as before.
      const until = g.fresh === true ? x.now() + FRESH_WINDOW_WAIT_MS : -Infinity;
      let pick;
      for (;;) {
        const active = await x.hypr('activeworkspace');
        const map = await x.mapWindows(client, { demoPid: g.pid, hypr: x.hypr });
        pick = x.pickTarget(map, { activeWorkspace: active?.id });
        if (pick.ok || !FRESH_WAIT_REASONS.has(pick.reason) || x.now() >= until) break;
        await x.sleep(FRESH_WINDOW_STEP_MS);
      }
      if (!pick.ok) throw new HandsError(pick.code, pick.reason, { reason: pick.reason });
      const win = pick.window;
      // wave 3 §1.3: `session` and what is bound to it (actor, netgate, network tracker, pointer
      // watch) move to a new tab when the run follows one (rebind below).
      let session = await client.attach(win.targetId);
      const first = session;
      undo.push(() => first.detach());
      undo.push(client.on('disconnected', (p) => onEnd(p?.code === 'CDP_OVERSIZE' ? 'CDP_OVERSIZE' : 'WINDOW_CLOSED')));

      const apps = x.loadApps();
      const rulesFor = (url) => appRulesFor(apps, url);
      // Redaction needs the allowlist; without it nothing is sent to a brain.
      const allowlist = x.loadAllowlist();
      const sensitive = sensitiveFields(allowlist);

      let backUrl = null;
      let last = null;
      let odoo = null;
      let lastShot = null;
      // Open mode (decisions.md 2026-12-23 12:35; runs.mjs passes it from the run's preset): any public site
      const allowUrl = (url) => originAllowed(url, loadSettings().settings, { cdpPort: g.port, anySite: anySite === true });
      // wave 3 §1.3: a new tab the gate allows is followed; one it does not is closed and the run goes on
      const follower = mode === 'do' ? createTabFollower({
        client,
        allow: allowUrl,
        taint: (url) => {
          const t = typeof taint === 'function' ? taint() : null;
          if (!t?.tainted || !t.origin) return false;
          try {
            return new URL(url).origin !== t.origin;
          } catch {
            return true;
          }
        },
        attach: (targetId) => client.attach(targetId),
        rebind: (next) => rebind(next),
        previous: () => ({ targetId: session.targetId, url: last?.url ?? win.url ?? '' }),
      }) : null;
      if (follower) undo.push(() => follower.close());

      let actor = null;
      let ng = null;
      let ngAttached = false;
      let watcher = null;
      /** Bind an actor (Do only), a netgate, the network tracker and the pointer watch to `sess`. */
      const bind = async (sess) => {
        // Guide and dry_run never get an actor: no Input.*, no navigation (§1 step 5); a navOnly
        // Guide run gets one for open_site only (act() refuses every other kind).
        const a = mode === 'do' || navOnly
          ? await x.setupActor(sess, {
            pointer: rulesFor(win.url)?.pointer, onEnd: (code) => onEnd(code), onDialog: (d) => onDialog?.(d),
            ...(follower ? { onNewTarget: (info) => follower.onNewTarget(info) } : {}),
          })
          : null;
        if (a) undo.push(() => a.close());
        let gate = null;
        gate = await x.attachNetgate(sess, {
          allow: allowUrl,
          apps,
          // A tab the run left keeps its gate (nothing it sends can write), but it ends nothing.
          onBlocked: (i) => {
            if (gate === ng) onEnd('NET_BLOCKED', i?.why);
          },
          taint,
          // wave 3 §2.1: the page the step runs on, for the quiet cross-site block
          pageOrigin: () => (taint?.()?.origin ?? last?.origin ?? null),
        });
        undo.push(() => {
          if (gate === ng) ngAttached = false;
          return gate.detach();
        });
        // Count requests from now on: the first act's RPC starts before its waitIdle runs.
        const net = await x.trackNetwork(sess);
        undo.push(() => net?.close?.());
        const w = await x.watchPointer(sess, () => onTouch(), {
          isOwnInput: a ? (t) => a.isOwnInput(t) : undefined,
          onIdle,
        });
        undo.push(() => w.close());
        return { a, gate, w };
      };
      ({ a: actor, gate: ng, w: watcher } = await bind(session));
      ngAttached = true;
      /** wave 3 §1.3: the run moves to a followed tab (the follower calls this inside an act window). */
      async function rebind(next) {
        undo.push(() => next.detach());
        const nb = await bind(next);
        const oldWatch = watcher;
        session = next;
        actor = nb.a;
        ng = nb.gate;
        ngAttached = true;
        watcher = nb.w;
        odoo = null;
        last = null;
        lastShot = null;
        try {
          oldWatch?.close();
        } catch { /* best effort */ }
      }
      /** R1-F7: never read or act on the old tab while the follower decides. */
      const settled = async () => {
        for (let k = 0; k < 4 && actor; k++) {
          const a = actor;
          await a.followSettled?.();
          if (a === actor) return;
        }
      };
      // wave 1: the demo Chrome as an access Target (WAVE1 §1.3) and its app adapter (Excalidraw).
      const winRect = { x: win.at?.[0] ?? 0, y: win.at?.[1] ?? 0, w: win.size?.[0] ?? 0, h: win.size?.[1] ?? 0 };
      const targetOf = (snap) => {
        const origin = snap?.origin ?? (() => { try { return new URL(win.url).origin; } catch { return ''; } })();
        let host = '';
        try { host = new URL(origin).host; } catch { /* none */ }
        return { w: 1, address: win.address, pid: g.pid, cls: win.class ?? '', title: win.title ?? '', workspace: win.workspace,
          monitor: '', rect: winRect, route: 'cdp', appId: `web:${origin}`, label: safeText(host || 'browser', 40) };
      };
      const adapters = createRouteRegistry({ adapters: [createExcalidrawAdapter({ apps })] });
      // review #4: the dev origin, the production host and every apps.json `erp:true` origin.
      const erpOrigins = () => erpOriginsFrom({ loadOdooConfig: () => x.loadOdooConfig(), apps });
      const cssOf = (snap, px, py) => {
        const shot = snap?.shot ?? lastShot;
        if (!shot) throw new HandsError('INVALID_REQUEST', 'no screenshot to aim at: call look first');
        if (px < 0 || py < 0 || px >= shot.w || py >= shot.h) throw new HandsError('INVALID_REQUEST', 'that point is off the screenshot');
        return toSpace(shot, { x: px, y: py });
      };
      const adapterCtx = (snap) => ({
        isolatedEval: async (expr) => (await x.evaluate(session, expr))?.value,
        actor: {
          clickSelector: async (sel) => {
            const r = await x.evaluate(session, `(() => { const e = document.querySelector(${JSON.stringify(String(sel))}); if (!e) return null; const b = e.getBoundingClientRect(); return {x: b.x + b.width / 2, y: b.y + b.height / 2}; })()`);
            const p = r?.value;
            if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new HandsError('NO_TARGET', 'control not found');
            return actor.clickAt(p.x, p.y, { rules: snap?.rules, url: snap?.url, viewport: snap?.viewport });
          },
          insertText: (t) => actor.insertText(t),
          keyCombo: (c) => actor.keyCombo(c),
        },
        wait: (ms) => new Promise((r) => setTimeout(r, ms)),
        toImage: (pt) => (snap?.shot ? fromSpace(snap.shot, pt) : pt),
      });

      const connector = () => {
        if (odoo) return odoo;
        const config = x.loadOdooConfig();
        if (!last || last.origin !== erpOrigin(config)) return null;
        odoo = x.createOdooConnector({
          transport: 'page',
          cdp: { session, netgateAttached: () => ngAttached },
          config,
          allowlist,
          deps: { settings: () => loadSettings().settings, lastTrustedTouchAt: () => watcher.lastTouchAt(), appendAudit: x.appendAudit },
        });
        return odoo;
      };

      /** One input on `a` (the actor of tab `sess`); errors the brain can fix come back soft. */
      const actOn = async (a, sess, action, snap, ctx, signal) => {
        try {
          const rules = { ctx, cdpPort: g.port };
          const o = { rules, url: snap?.url, viewport: snap?.viewport };
          switch (action.kind) {
            // wave 1 pixel steps (WAVE1 §3.2): screenshot px → CSS, hit-tested by the actor first
            case 'click_at': {
              const p = cssOf(snap, action.x, action.y);
              await a.clickAt(p.x, p.y, { ...o, button: action.button ?? 'left', count: action.double ? 2 : 1 });
              break;
            }
            case 'drag':
              await a.dragPath([action.from, ...(action.via ?? []), action.to].map((q) => cssOf(snap, q[0], q[1])), o);
              break;
            case 'scroll_at': {
              const p = cssOf(snap, action.x, action.y);
              const n = (action.amount ?? 3) * WHEEL_CSS_PX;
              const d = { up: [0, -n], down: [0, n], left: [-n, 0], right: [n, 0] }[action.dir];
              await a.scrollAt(p.x, p.y, d[0], d[1], o);
              break;
            }
            case 'press': await a.keyCombo(action.combo); break;
            case 'type_text': await a.insertText(action.text); break;
            case 'tool': {
              const a = adapters.adapterFor(targetOf(snap));
              if (!a) throw new HandsError('NOT_ALLOWED', 'no adapter here');
              const r = await a.call(action.name, action.args ?? {}, adapterCtx({ ...snap, rules }));
              await x.waitIdle(sess, { busySelectors: [], signal });
              return r?.ok === false ? { ok: false, error: safeText(r.error ?? 'the tool did not work', 80) } : { ok: true, ...(r?.note ? { note: safeText(r.note, 120) } : {}) };
            }
            case 'click': await a.press(action.i, snap); break;
            case 'type': await a.type(action.i, action.text, snap); break;
            case 'key': await a.key(action.key); break;
            case 'scroll': await a.scroll(action.dir, { snapshot: snap }); break;
            case 'navigate': await a.follow(action.link, snap, { ctx, cdpPort: g.port }); break;
            // wave 3 §1.3: an allowed site, loaded in this act window (the netgate decides it)
            case 'open_site': await a.openSite(action.url, rules); break;
            default: throw new HandsError('NOT_ALLOWED', 'not an input');
          }
          const idle = await x.waitIdle(sess, { busySelectors: rulesFor(snap?.url)?.busySelectors ?? [], signal });
          return idle?.idle === false ? { ok: true, note: 'page still busy' } : { ok: true };
        } catch (e) {
          if (SOFT_ACT_CODES.has(e?.code)) return { ok: false, error: safeText(e.message, 60) };
          throw e;
        }
      };

      return {
        workspace: win.workspace,
        windowAddress: win.address,
        route: 'cdp',
        get target() { return targetOf(last); },
        windowsAvailable: false,
        /** Adapter tool declarations for this page (Excalidraw), offered as extra tools. */
        toolDecls() {
          const a = last ? adapters.adapterFor(targetOf(last)) : null;
          return a ? a.tools() : [];
        },
        /** Risk of an adapter tool: its declared effect (code's own, never the brain's). */
        toolEffect(name) {
          const a = last ? adapters.adapterFor(targetOf(last)) : null;
          const effect = a?.tools().some((t) => t.name === name) ? a.effectOf(name) : null;
          return effect ? { effect } : null;
        },
        async observe({ look = false, imagesOk = false, maxEdge, som = true, keepPixels = false } = {}) {
          await settled();
          last = await x.snapshot(session, { ...snapOpts(), sensitive });
          try {
            const h = await session.send('Page.getNavigationHistory');
            backUrl = h?.entries?.[h.currentIndex - 1]?.url ?? null;
          } catch {
            backUrl = null;
          }
          // wave 1 (WAVE1 §2): add a screenshot when the page is mostly canvas, has few elements or
          // the brain asked (look), and only when this brain may see pixels (runs.mjs imagesOk).
          const ok = imagesOk === true || imagesOk?.ok === true;
          const target = targetOf(last);
          const adapter = adapters.adapterFor(target);
          const wide = { appLabel: target.label };
          let coverage = null;
          if (ok) {
            try {
              coverage = Number((await x.evaluate(session, PIXEL_COVERAGE_EXPR))?.value);
            } catch {
              coverage = null;
            }
          }
          const pick = adapters.choose(target, { snapshot: last, coverage, lookRequested: look, imagesOk });
          let shot = null;
          // ERP pixels never leave the machine (review #4): an ERP page by its rules or its origin,
          // or no way to tell which origins are the ERP, means no screenshot.
          const erp = erpOrigins();
          const erpPage = rulesFor(last?.url)?.erp === true || !erp.known || erp.origins.includes(last?.origin);
          if (pick.withImage && ok && erpPage) {
            wide.imageNote = erp.known ? 'screenshot refused: erp_origin' : 'screenshot refused: erp_unknown';
          } else if (pick.withImage && ok && last?.viewport && last.frame?.metrics) {
            try {
              shot = await x.captureChrome(session, {
                origin: last.origin, erpOrigins: erp.origins,
                viewport: { w: last.viewport.w, h: last.viewport.h, dpr: last.frame.metrics.dpr },
                maxEdge, marks: som ? (geo) => marksFromDom(last, geo) : null, redact: sensitiveRects(last), keepPixels,
              });
            } catch (e) {
              if (e?.code !== 'IMAGE_REFUSED') throw e;
              wide.imageNote = `screenshot refused: ${safeText(e.reason, 20)}`;
            }
          } else if (!ok && look) wide.imageNote = `screenshot not allowed: ${safeText(imagesOk?.reason ?? 'images off', 20)}`;
          if (shot) {
            lastShot = shot;
            wide.image = { mime: shot.mime, data: shot.data, w: shot.w, h: shot.h };
            wide.marksText = renderMarks(shot.marks ?? []);
          }
          Object.defineProperty(last, 'shot', { value: shot, enumerable: false, configurable: true });
          // review #16: the focused element's label, so a bare Enter on it is judged like a click (§4.4)
          if (!('focusedLabel' in last)) {
            try {
              const v = (await x.evaluate(session, FOCUSED_LABEL_EXPR))?.value;
              last.focusedLabel = typeof v === 'string' && v ? safeText(v, 80) : null;
            } catch {
              last.focusedLabel = null;
            }
          }
          if (adapter && mode === 'do') {
            try {
              const v = await adapter.observe(adapterCtx(last));
              if (v?.text) wide.adapterText = v.text;
            } catch { /* the adapter view is a bonus */ }
          }
          // never enumerable: a snapshot that is logged or serialised never carries the pixels
          Object.defineProperty(last, 'wide', { value: wide, enumerable: false, configurable: true });
          return last;
        },
        /** The press label (WAVE1 §4.3): the DOM hit-test, else the crop check. */
        async labelAt(action, snap, { verifyClicks = true, ask = null } = {}) {
          // The point is in the image the brain aimed at: this snapshot's, else the last one (a
          // fresh observe after Allow may carry none, review #14). The DOM hit-test is live.
          const shot = snap?.shot ?? lastShot;
          if (!actor || !shot) return null;
          if (action.kind === 'drag') {
            // review #3: where a drag ends (a share target, a trash can) is read too; no crop check
            const css = cssOf({ shot }, action.to[0], action.to[1]);
            const hit = await actor.hitTest(css.x, css.y).catch(() => null);
            return hit?.name ? { label: { source: 'dom', text: safeText(hit.name, 80) } } : null;
          }
          if (action.kind !== 'click_at') return null;
          const css = cssOf({ shot }, action.x, action.y);
          const hit = await actor.hitTest(css.x, css.y).catch(() => null);
          if (hit?.name) return { label: { source: 'dom', text: safeText(hit.name, 80) } };
          if (!verifyClicks || typeof ask !== 'function') return null;
          const c = cropAround(shot, shot.img, { x: action.x, y: action.y });
          if (!c) return null;
          const r = await x.cropCheck({ crop: c, ask });
          return r?.label ? { label: { source: 'crop', text: r.label } } : { unverified: true };
        },
        /** The Drop's place for a pixel step, panel px. */
        screenPoint(action, snap) {
          const metrics = snap?.frame?.metrics;
          if (!metrics) return null;
          try {
            const pt = action.kind === 'drag' ? cssOf(snap, action.from[0], action.from[1]) : cssOf(snap, action.x, action.y);
            const r = rectToScreen({ x: pt.x, y: pt.y, w: 0, h: 0 }, metrics, { at: win.at, size: win.size });
            return r ? { x: Math.round(r.x), y: Math.round(r.y) } : null;
          } catch {
            return null;
          }
        },
        riskInfo: (snap) => ({ appRules: rulesFor(snap?.url ?? win.url), cdpPort: g.port, backUrl }),
        targetRect(action, snap) {
          const i = TARGETED.has(action.kind) ? action.i : Number.isSafeInteger(action.link) ? action.link : undefined;
          const entry = i === undefined ? null : snap?._index?.get?.(i);
          if (!entry || !snap.frame?.metrics) return null;
          return rectToScreen(entry.rect, snap.frame.metrics, { at: win.at, size: win.size });
        },
        /**
         * Do only: scroll the target clear of the overlay's reserved rects (panel px) and
         * return its fresh panel rect (ux.md §3). Guide and dry_run never scroll: they get
         * the snapshot's rect.
         */
        async reveal(action, snap, reserved = []) {
          const i = TARGETED.has(action.kind) ? action.i : Number.isSafeInteger(action.link) ? action.link : undefined;
          const metrics = snap?.frame?.metrics;
          if (!actor || i === undefined || !metrics || !reserved.length) return this.targetRect(action, snap);
          const geom = { at: win.at, size: win.size };
          return actor.reveal(i, snap, { toScreen: (r) => rectToScreen(r, metrics, geom), avoid: reserved, band: REVEAL_BAND });
        },
        /**
         * §8.7: every Do step on the ERP needs a person at the screen and a live session.
         * runs.mjs calls this before reveal() scrolls the page or the pointer is drawn;
         * act() checks again, so neither can be skipped.
         */
        async readyToAct(snap) {
          if (!rulesFor(snap?.url)?.erp) return;
          if (!watcher.freshTouch?.()) throw new HandsError('ERP_NO_FRESH_TOUCH', 'tap the screen first');
          const c = connector();
          if (c) {
            const who = await c.sessionInfo().catch(() => null);
            if (!who?.ok) throw new HandsError('ERP_NO_FRESH_TOUCH', 'no ERP session');
          }
        },
        async act(action, { snapshot: snap, assessment, ctx, signal = null }) {
          await settled();
          if (!actor) throw new HandsError('NOT_ALLOWED', 'no input outside Do');
          if (navOnly && action?.kind !== 'open_site') throw new HandsError('NOT_ALLOWED', 'no input outside Do');
          await this.readyToAct(snap);
          // The act window belongs to this tab's actor and gate, even if the run follows a new tab.
          const a0 = actor;
          const n0 = ng;
          const s0 = session;
          n0.openWindow(assessment?.permit ?? null);
          let res;
          let tally = null;
          try {
            res = await actOn(a0, s0, action, snap, ctx, signal);
          } finally {
            // the act window closes when settle ends (§1 step 6)
            a0.endAct();
            tally = n0.closeWindow();
          }
          // wave 3 §2.1, R2-2: the window's network tally goes on the step line; a quiet block
          // that was not a Ping or CSP report may be a lost save, so the brain is told.
          if (tally && typeof tally === 'object' && res && typeof res === 'object') {
            res = { ...res, net: tally };
            if (tally.quietWrites > 0) {
              const n = tally.quietWrites;
              res.note = [res.note, `${n} write${n === 1 ? '' : 's'} to other sites ${n === 1 ? 'was' : 'were'} blocked; check the change was saved`].filter(Boolean).join('; ');
            }
          }
          return res;
        },
        /** wave 3 §1.5: wait for the page to settle, or for `text` to show (re-read every 500 ms). */
        async waitFor({ until = null, text = null, ms = 1000, signal = null } = {}) {
          await settled();
          const end = Date.now() + Math.max(0, ms);
          if (until !== 'text') {
            const idle = await x.waitIdle(session, { capMs: Math.max(0, ms), signal, busySelectors: rulesFor(last?.url)?.busySelectors ?? [] });
            return { idle: idle?.idle !== false };
          }
          const want = String(text ?? '').toLowerCase();
          for (;;) {
            if (signal?.aborted) return { found: false };
            const snap = await x.snapshot(session, { ...snapOpts(), sensitive });
            const words = [snap?.text ?? '', ...(snap?.elements ?? []).map((el) => (Array.isArray(el) ? el[2] : ''))].join('\n').toLowerCase();
            if (want && words.includes(want)) return { found: true };
            if (Date.now() + 500 > end) return { found: false };
            await new Promise((r) => setTimeout(r, 500));
          }
        },
        /** wave 3 §1.3: notes for the brain from the tab follower ("A new tab opened…"). */
        notes: () => follower?.notes() ?? [],
        async erpRead(read, ctx) {
          const c = connector();
          if (!c) return { ok: false, error: 'wrong_origin' };
          return c.read(read, ctx);
        },
        async actingAs() {
          const c = connector();
          if (!c) return null;
          const who = await c.sessionInfo();
          return who?.ok ? who.info?.name ?? null : null;
        },
        /** backendNodeId of the focused element (a key goes there), or null. */
        async focusKey() {
          const objectGroup = 'hands-focus';
          try {
            const r = await x.evaluateRef(session, 'document.activeElement', objectGroup);
            if (!r?.objectId) return null;
            const { node } = await session.send('DOM.describeNode', { objectId: r.objectId });
            return Number.isSafeInteger(node?.backendNodeId) ? node.backendNodeId : null;
          } finally {
            await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {});
          }
        },
        /** Visitor activity outside Chrome (overlay tap, voice answer): see watch.activity. */
        activity: (o) => watcher.activity?.(o),
        async mediaPlaying() {
          const r = await x.evaluate(session, MEDIA_EXPR);
          return r?.value === true;
        },
        async checkGate() {
          const now = await x.gateCheck();
          if (!now.ok) return now;
          if (now.port !== g.port || now.pid !== g.pid) return { ok: false, reason: 'stale_port' };
          return { ok: true };
        },
        async close({ erpReset = false } = {}) {
          // §8.7: Hands' own ERP sign-out, the one allowed use of RESET_PATH.
          if (erpReset && actor && !navOnly && last && rulesFor(last.url)?.erp) {
            ng.openResetWindow();
            try {
              await session.send('Page.navigate', { url: new URL(RESET_PATH, last.origin).href });
              await x.waitIdle(session, { capMs: 4000 });
            } catch { /* best effort */ } finally {
              ng.closeWindow();
            }
          }
          await unwind();
        },
      };
    } catch (e) {
      await unwind();
      throw e;
    }
  };
}

/**
 * Provider factory for a dev engine: a staged dev script (if any) becomes a
 * scripted provider for a public (or owner), non-subscription run; otherwise the normal
 * factory. Never used unless HANDS_DEV=1.
 * @param {{takeScript:() => null|Function[], create?:Function}} o
 */
export function devScriptedProvider({ takeScript, create = defaultCreateProvider }) {
  return (ps, d = {}) => {
    if ((d.audience === 'public' || d.audience === 'owner') && PROVIDER_INFO[ps?.name]?.billing !== 'subscription') {
      const calls = takeScript();
      if (calls) return createScriptedProvider({ model: 'scripted', calls });
    }
    return create(ps, d);
  };
}

/** Gate checks for status.browser are at most this often (status polls). */
const BROWSER_CHECK_MIN_MS = 15_000;
/** Gate reasons where demo Chrome (or its DevTools port) is simply not up. */
const BROWSER_NOT_RUNNING = new Set(['presenter_off', 'no_port', 'stale_port']);

/**
 * status.browser from a gate result (types.md Status).
 * @param {{ok:boolean, reason?:string}} g
 */
/** The orb's dock glide (300 ms) plus one orb poll (250 ms), WAVE3 §4.3. */
export const ORB_SETTLE_MS = 550;

/**
 * wave 3 §4.3: ORB_SETTLE_MS when the full-screen orb may be showing (allowed here and chosen in
 * orb.json), else 0. A missing or unreadable orb.json means the side orb: no wait.
 * @param {{env?:object, settings?:object, preset?:{id?:string, base?:string}|null, read?:(p:string)=>string}} o
 */
export function orbSettleMs({ env = process.env, settings = null, preset = null, read = (p) => readFileSync(p, 'utf8') } = {}) {
  const profile = profileOf(settings ?? {}, env);
  if (!orbFullscreenAllowed({ profile, presetId: preset?.id ?? null, presetBase: preset?.base ?? null, settings })) return 0;
  try {
    const o = JSON.parse(read(join(stateDir(env), 'orb.json')));
    return o?.view === 'fullscreen' ? ORB_SETTLE_MS : 0;
  } catch {
    return 0;
  }
}

/**
 * wave 3 §3.1: a brain's rate-limit reading as status shows it: numbers only, plus the brain's name.
 * @param {object} lim
 */
export function limitsView(lim) {
  const out = { name: safeText(lim?.name ?? '', 20), model: safeText(lim?.model ?? '', 128) };
  for (const [k, v] of Object.entries(lim ?? {})) if (/^[a-zA-Z]{1,40}$/.test(k) && Number.isFinite(v)) out[k] = v;
  return out;
}

export function browserStateOf(g) {
  if (g?.ok) return { state: 'connected' };
  const reason = typeof g?.reason === 'string' ? safeText(g.reason, 40) : 'gate_error';
  return { state: BROWSER_NOT_RUNNING.has(reason) ? 'not_running' : 'no_cdp', reason };
}

/**
 * Build the engine.
 * @param {{env?:NodeJS.ProcessEnv, deps?:{loadSettings?:Function, status?:object, router?:object,
 *          openBrowser?:Function, watchRun?:Function, peerOf?:Function, overlayExes?:string[],
 *          clock?:{now():number}, timers?:object, appendActivity?:Function, runLoop?:Function,
 *          routerDeps?:object, log?:{info:Function}}}} [opts]
 * @returns {{start():Promise<void>, stop():Promise<void>, handle:(conn:object, req:object) => Promise<object>,
 *            runs:RunManager, router:object, status:object}}
 */
export function createEngine({ env = process.env, deps = {} } = {}) {
  /** @type {RunManager} assigned below; closures above it read it lazily */
  let runs = null;
  const dev = env.HANDS_DEV === '1';
  const clock = deps.clock ?? Date;
  const log = deps.log ?? { info: logInfo };
  const loadSettings = deps.loadSettings ?? (() => loadSettingsFile({ env, dev }));
  // trace.v1 (lib/trace.mjs): runs, utterances and spoken replies, timed, observe only. The profile is
  // the engine's own (profileOf: the Omarchy kiosk flag, then settings); the person's words are kept
  // on the desktop (laptop) profile only. `deps.trace` replaces the writer, `false` turns it off.
  const tracer = deps.trace === false ? NOOP_TRACER : deps.trace ?? createTracer({
    env, clock,
    profile: () => profileOf(loadSettings().settings, env),
    build: buildInfo({ version: VERSION }),
    flags: () => ({ dev, live: liveHere() }),
    current: () => {
      const r = runs?.run;
      return r && !r.finished ? { id: r.id, state: runStateOf(r) } : null;
    },
  });
  const traceHead = (conn, req) => {
    if (conn === LISTEN_CONN) return 'ptt';
    if (conn === LIVE_CONN) return 'live';
    if (conn && conn === runs?.uiConn) return 'overlay';
    const by = req?.origin?.by ?? req?.by;
    return typeof by === 'string' ? by : 'socket';
  };
  /**
   * trace.v1: how a head's request was handled and what the run was doing when it came. `call` runs
   * exactly as without it (a sync result or throw stays sync, a promise is returned as it is).
   */
  const traced = (op, conn, req, call) => {
    let before = null;
    let t0 = 0;
    try {
      const r = runs?.run;
      before = r && !r.finished ? { id: r.id, state: runStateOf(r) } : null;
      t0 = performance.now();
    } catch { /* tracing is best effort */ }
    const done = (ok, res, e) => {
      try {
        tracer.handled({
          op, head: traceHead(conn, req), by: req?.origin?.by ?? req?.by, before, ok,
          code: ok ? undefined : typeof e?.code === 'string' && /^[A-Z_]{1,40}$/.test(e.code) ? e.code : 'ERROR',
          ms: Math.round(performance.now() - t0), run: res?.run,
          heard_ms: Number.isFinite(req?.heard_at) ? clock.now() - req.heard_at : undefined,
          // the Voice turn id, so a spoken answer pairs with its turn.final (an id, never words)
          turn: typeof req?.turn_id === 'string' ? req.turn_id : typeof req?.origin?.turn === 'string' ? req.origin.turn : undefined,
        });
      } catch { /* tracing is best effort */ }
    };
    let out;
    try {
      out = call();
    } catch (e) {
      done(false, null, e);
      throw e;
    }
    if (out && typeof out.then === 'function') {
      out.then((r) => done(true, r), (e) => done(false, null, e));
      return out;
    }
    done(true, out);
    return out;
  };
  // WAVE1 §1.2: the access mode (tmpfs, every boot starts at bootMode); Hub alone switches it.
  const access = deps.access ?? createAccessState({ env, settings: () => loadSettings().settings });
  const appendActivity = deps.appendActivity ?? ((e) => logAppendActivity(e, { env }));
  // WAVE2 §1.2: the operating-mode preset on top of the access mode (tmpfs; every boot starts at
  // presets.boot, which follows access.bootMode when settings name none). An engine given its own
  // access state (older tests) runs without presets, exactly as in wave 1.
  const presetSettings = () => {
    const s = loadSettings().settings ?? {};
    if (s.presets?.boot) return s;
    const profile = profileOf(s, env);
    const eff = effectiveAccess(s.access, profile);
    // 2026-12-25 (owner: desktop is full control): a desktop with no start preset boots Open, not
    // Whole desktop, whatever access.bootMode says (the old Hub desktop_defaults wrote "browser"
    // there on its own, so it is no owner choice); only a maxMode capped at the browser keeps
    // Browser only. A desktop that wants another start preset names it in presets.boot. A kiosk is
    // as before.
    const boot = profile === 'desktop' && eff.maxMode === 'full_desktop' ? OPEN_PRESET
      : builtinForAccess(eff.bootMode, profile)?.id ?? defaultsPresets(profile).boot;
    return { ...s, presets: { ...(s.presets ?? {}), boot } };
  };
  const presetState = deps.presets !== undefined ? deps.presets : deps.access ? null : createPresetState({
    env, settings: presetSettings, accessState: access, clock: () => clock.now(),
    onChange: (line) => {
      try {
        appendActivity(line);
      } catch { /* the switch stands; only its line is lost */ }
    },
  });
  const presets = presetState ? {
    current: () => {
      const s = presetSettings();
      return presetById(presetState.get().id, profileOf(s, env), s);
    },
    set: (id, o) => presetState.set(id, o),
    endStaff: () => presetState.endStaff(),
    list: () => {
      const s = presetSettings();
      return presetsFor(profileOf(s, env), s).map((p) => ({ ...presetUi(p), base: p.base, access: p.access, staff: p.staff, needsPresenter: p.needsPresenter }));
    },
  } : null;
  // WAVE2 §3.3: business rules, loaded at start, on `policies {reload}` and at a run start after a change.
  let policySet = null;
  const loadPolicySet = () => {
    try {
      policySet = (deps.loadPolicies ?? loadPolicies)({ dirs: policyDirs(env) });
    } catch {
      // the rule files could not be read at all: every write asks (a broken set)
      policySet = { rules: [], broken: [{ path: 'policies', errors: ['the rule folders could not be read'] }], digest: '', mtime: 0 };
    }
    return policySet;
  };
  const policies = deps.policies ?? {
    forRun() {
      let stale = !policySet;
      try {
        stale = stale || needsReload(policySet, { dirs: policyDirs(env) });
      } catch {
        stale = true;
      }
      return stale ? loadPolicySet() : policySet;
    },
    reload: loadPolicySet,
    summary: () => policySummary(policySet ?? loadPolicySet()),
  };
  // WAVE2 §2: saved steps in the state dir (0700/0600)
  const memory = deps.memory !== undefined ? deps.memory : createMemoryStore({ env, clock });
  // WAVE2 §4: the Canva/Miro connectors. The bridge is looked for at start and on `connector list`.
  let bridgeState = { ok: false, why: 'NOT_CHECKED' };
  const refreshBridge = async () => {
    try {
      bridgeState = await (deps.detectBridge ?? detectBridge)({ env });
    } catch {
      bridgeState = { ok: false, why: 'NOT_INSTALLED' };
    }
    return bridgeState;
  };
  let catalogCache = null;
  const catalog = () => {
    if (deps.catalog) return deps.catalog;
    try {
      catalogCache = catalogCache ?? loadCatalog();
    } catch {
      catalogCache = {};
    }
    return catalogCache;
  };
  /** The kiosk staff operator's connector tag: one per staff session, gone at staff end. */
  let connectorOp = null;
  const signIns = new Map(); // id → {state:'signing_in'|'done'|'failed', code?, why?, names?}
  const status = deps.status ?? createStatus({ path: statusPath(env), version: VERSION, clock, onError: (e) => log.info('status write failed', { error: e }) });
  // Dev only (HANDS_DEV=1, never in the unit file): a staged one-shot script
  // (providers/dev-script.mjs) replaces the public API brain for one run (H21).
  // Loaded with import() only here; start() waits for it, and a tree without the
  // file (a release build) just has no dev script.
  let devScriptMod = null;
  const devScriptLoad = dev && !deps.routerDeps?.createProvider && !deps.takeDevScript
    ? import('./providers/dev-script.mjs').then((m) => { devScriptMod = m; },
      (e) => log.info('dev script unavailable', { error: e }))
    : null;
  const devScripted = dev && !deps.routerDeps?.createProvider
    ? { createProvider: devScriptedProvider({ takeScript: deps.takeDevScript ?? (() => devScriptMod?.takeDevScript({ env }) ?? null) }) }
    : {};
  const router = deps.router ?? createRouter({
    loadSettings: () => loadSettings().settings,
    deps: { env, dev, clock: deps.clock, ...devScripted, ...(deps.routerDeps ?? {}), onChange: (st) => {
      status.update({ audience: st.audience, operator: st.operator, signedOut: st.lastSignOut ?? null, provider: providerStatus() });
      // WAVE1 §1.2: kiosk full desktop ends with the staff session.
      if (st.audience !== 'staff' && access) {
        // WAVE2 §1.2: a staff preset ends with it too (its own activity line), then the access mode.
        try {
          presets?.endStaff();
        } catch { /* the preset state fails closed on its own */ }
        access.endStaff();
        runs?.accessChanged();
        // WAVE2 §4.2: staff Done signs the operator out of every connector (kiosk)
        if (connectorOp && profileOf(loadSettings().settings, env) === 'kiosk') {
          const op = connectorOp;
          connectorOp = null;
          (deps.signOutOperator ?? signOutOperator)({ env, operator: op, kill: (id) => runs?.killConnector(id) }).catch(() => {});
        }
      }
      if (st.audience === 'staff' && !connectorOp) connectorOp = randomBytes(8).toString('hex');
    } },
  });
  // status.browser (types.md Status): from the gate, on start, on polls (at most every
  // BROWSER_CHECK_MIN_MS) and whenever a run opens the browser. H21: it was never updated.
  // HUB-PLAN Phase 2 item 7: a Hands browser this engine started counts (desktop profile only).
  const launcher = deps.launcher ?? createLauncher({ env });
  const checkGate = deps.gateCheck ?? (() => gateCheck({ env, profile: profileOf(loadSettings().settings), launched: launcher.launched }));
  let browserState = { state: 'not_running' };
  let browserCheckedAt = -Infinity;
  let browserChecking = null;
  const setBrowser = (b) => {
    if (JSON.stringify(b) === JSON.stringify(browserState)) return;
    browserState = b;
    status.update({ browser: b });
  };
  async function refreshBrowser({ force = false } = {}) {
    const now = clock.now();
    if (browserChecking || (!force && now - browserCheckedAt < BROWSER_CHECK_MIN_MS)) return browserChecking;
    browserCheckedAt = now;
    browserChecking = Promise.resolve()
      .then(() => checkGate())
      .then((g) => setBrowser(browserStateOf(g)), () => setBrowser({ state: 'no_cdp', reason: 'gate_error' }))
      .finally(() => { browserChecking = null; });
    return browserChecking;
  }
  // ---- wave 1 (design/WAVE1-FULL-PRODUCT.md): access modes, app grants, the desktop route,
  // knowledge and outside tools. Created here, used only inside runs.
  const grants = deps.grants ?? createGrants({
    env,
    scope: () => {
      const s = loadSettings().settings;
      const profile = profileOf(s, env);
      return grantScope({ appGrant: s?.access?.appGrant ?? 'per_session', profile, mode: access.get().mode, session: router.state().operator ?? null, run: runs?.run?.id ?? null });
    },
  });
  let desktopApps = null;
  let appsCache = null;
  const hints = deps.hints ?? ((t) => {
    try {
      desktopApps = desktopApps ?? loadDesktopApps();
      appsCache = appsCache ?? loadApps();
    } catch {
      desktopApps = desktopApps ?? {};
      appsCache = appsCache ?? {};
    }
    const origin = String(t?.appId ?? '').startsWith('web:') ? t.appId.slice(4) : undefined;
    return hintsFor({ origin, cls: t?.cls }, { apps: appsCache, desktopApps });
  });
  let atspi = null;
  const hyprRead = deps.hypr ?? ((cmd) => hyprQuery(cmd, { env }));
  // review #1/#13: the demo / Hands Chrome by its command line, gate or no gate
  const demoPidsOf = deps.demoPids ?? ((clients) => demoChromePids((Array.isArray(clients) ? clients : []).map((c) => Number(c?.pid)), { profile: demoProfile(env) }));
  // review #5/#13: ERP hosts for Chrome --app windows on the desktop route
  const erpHosts = deps.erpHosts ?? (() => {
    let apps = null;
    try {
      apps = loadApps();
    } catch { /* none */ }
    return erpOriginsFrom({ loadOdooConfig: () => odooConfig(), apps }).hosts;
  });
  // deps.createDesktopOpener: tests check the opener's wiring (desktop-execfile.test.mjs)
  const openDesktop = deps.openDesktop ?? (deps.createDesktopOpener ?? createDesktopOpener)({
    env, loadSettings,
    deps: {
      hypr: hyprRead,
      createInput: (o) => createDesktopInput({
        ...o, env, execFile: nodeExecFile, spawn: nodeSpawn,
        hypr: { read: hyprRead, dispatch: (k, a) => hyprDispatch(k, a, { env }) },
        calibration: loadCalibration({ env }),
      }),
      // AT-SPI is started lazily, on desktops only (Lane C), and kept for the engine's life.
      atspi: () => (atspi = atspi ?? createAtspi({ env })),
      execFile: desktopExecFile,
      hints,
      clock,
      demoPids: demoPidsOf,
      erpHosts,
    },
  });
  // connections v1: knowledge and preferences through one swappable backend (memory/backend.mjs);
  // `local` (kb.sqlite and preferences.json) is the only one, as before
  const memoryStore = deps.knowledge && deps.preferences !== undefined ? null
    : memoryBackend({ env, clock, log, path: kbFileOf(env), openKb, ensureKbIndex: deps.kbBuild ?? ensureKbIndex, createPreferences });
  const knowledge = deps.knowledge ?? memoryStore.knowledge;
  const preferences = deps.preferences !== undefined ? deps.preferences : memoryStore.preferences;
  let kbTimer = null;
  const mcp = deps.mcp ?? (({ audience, profile, settings, owner = false }) => {
    const servers = serversFor(wideSettings(settings).mcpServers, { audience, profile, owner });
    return servers.length ? createMcpRegistry({
      servers, audience, profile, owner, deps: { env },
      // connections v1: Maslow Connect entries start only through a verified launcher (dark today)
      connectState: servers.some((x) => x.source === 'connect') ? (deps.connectState ?? connectState)() : undefined,
      // WAVE2 §4.2: connectors start through the bridge with this operator's sign-in
      connectors: { catalog: catalog(), bridge: bridgeState, operator: profile === 'kiosk' ? connectorOp ?? undefined : undefined },
    }) : null;
  });

  const opener = deps.openBrowser ?? createBrowserOpener({ env, loadSettings, launcher });
  const openBrowser = async (o) => {
    try {
      const b = await opener(o);
      setBrowser({ state: 'connected' });
      return b;
    } catch (e) {
      if (e?.code === 'CDP_GATE') setBrowser(browserStateOf({ ok: false, reason: e.reason }));
      throw e;
    }
  };
  /**
   * The run's target (WAVE1 §1.3). `browser` mode: the demo Chrome over CDP, as before. `presenter`
   * and `full_desktop`: the focused window if the mode allows it, else the first window it allows;
   * the demo Chrome keeps the CDP route, any other window takes the desktop route.
   */
  const openTarget = async (o) => {
    const mode = ACCESS_MODES.includes(o.access?.mode) ? o.access.mode : 'browser';
    if (mode === 'browser') return openBrowser(o);
    const s = loadSettings().settings;
    const profile = profileOf(s, env);
    const [clients, monitors, workspaces, active] = await Promise.all([hyprRead('clients'), hyprRead('monitors'), hyprRead('workspaces'), hyprRead('activewindow').catch(() => null)]);
    const g = await checkGate().catch(() => ({ ok: false, reason: 'gate_error' }));
    // review #7: on a kiosk, the presenter and Hands switches hold for every route, not only CDP.
    if (profile === 'kiosk' && !g?.ok && (g?.reason === 'presenter_off' || g?.reason === 'hands_flag_off')) {
      throw new HandsError('CDP_GATE', 'gate', { reason: g.reason });
    }
    let demoPids = [];
    try {
      demoPids = demoPidsOf(clients) ?? [];
    } catch { /* none known; the kiosk-demo class still marks it */ }
    // review #1: a demo / Hands Chrome whose gate fails is refused, never driven by pixels.
    const activeClient = (Array.isArray(clients) ? clients : []).find((c) => c?.address === active?.address);
    if (!g?.ok && activeClient && isDemoClient(activeClient, demoPids)) {
      throw new HandsError('CDP_GATE', 'gate', { reason: safeText(g?.reason ?? 'gate_error', 40) });
    }
    // O2 review #2: only a run that says it is not Open (`open: false`) may reach the kiosk app
    const open = o.access?.open === false ? false : true;
    const targets = listTargets({ clients, monitors, workspaces }, { mode, profile, access: s?.access, open, demo: g?.ok ? { pid: g.pid } : null, demoPids })
      // WAVE2 §1.1: the preset's workspaces and apps narrow the windows of the access mode
      .filter((t) => {
        try {
          return !o.allowTarget || o.allowTarget(t)?.ok === true;
        } catch {
          return false;
        }
      });
    const pick = targets.find((t) => t.address === active?.address) ?? targets[0];
    // a desktop with nothing this mode may use (only a terminal open) starts its own Hands
    // browser; launcher.ensure starts nothing on a kiosk or with the kiosk flag. A preset that
    // would not take a Hands browser on the focused workspace keeps NO_TARGET.
    const presetTakesBrowser = () => {
      try {
        return !o.allowTarget || o.allowTarget({ route: 'cdp', workspace: active?.workspace?.id })?.ok === true;
      } catch {
        return false;
      }
    };
    // review of 3dbddb7 #2: a desktop Open run whose goal names a site (runs.mjs webStart) starts in
    // the Hands browser even over a focused native app; the desktop route has no open_site.
    if (o.webGoal === true && profile === 'desktop' && open && presetTakesBrowser()) return openBrowser(o);
    if (!pick && profile === 'desktop' && presetTakesBrowser()) return openBrowser(o);
    if (!pick) throw new HandsError('NO_TARGET', 'no window this mode allows');
    if (pick.route === 'cdp') return openBrowser(o);
    return openDesktop({ ...o, target: pick, access: { mode, profile, open } });
  };
  // R2#12: which program a socket peer is. `deps.isHubPeer` (older tests) still decides `hub`.
  const peerIsFor = (peer, role) => {
    if (deps.peerIs) return deps.peerIs(peer, role) === true;
    if (role === 'hub' && deps.isHubPeer) return deps.isHubPeer(peer) === true;
    return role === 'hub' ? isHubPeer(peer) : defaultPeerIs(peer, role);
  };
  /** Throw NOT_ALLOWED unless the connection's peer is `role` (§3.1 "Who"). */
  const requirePeer = async (conn, role, what) => {
    const peer = await (deps.peerOf ?? ((c) => c.peer()))(conn).catch(() => null);
    if (!peerIsFor(peer, role)) throw new HandsError('NOT_ALLOWED', what);
  };
  /** Is the connection's peer `role`? (no throw) */
  const isPeer = async (conn, role) => {
    const peer = await (deps.peerOf ?? ((c) => c.peer()))(conn).catch(() => null);
    return peerIsFor(peer, role);
  };
  /** Throw NOT_ALLOWED unless the peer is one of `roles`. */
  const requireAnyPeer = async (conn, roles, what) => {
    const peer = await (deps.peerOf ?? ((c) => c.peer()))(conn).catch(() => null);
    if (!roles.some((r) => peerIsFor(peer, r))) throw new HandsError('NOT_ALLOWED', what);
  };
  // HUB-PLAN-2026-12-24 Phase 4: push-to-talk (the overlay's `listen`) and spoken results, desktop only.
  /** A push-to-talk transcript: a new run by:"voice" in the settings' mode, or an instruction to the running one. */
  const voiceDeliver = async (text) => {
    const run = runs.run;
    if (run && !run.finished) {
      const req = { run: run.id, text: text.slice(0, STEER_MAX_CHARS).trim(), by: 'voice' };
      return traced('steer', LISTEN_CONN, req, () => runs.steer(LISTEN_CONN, req));
    }
    const v = validateRequest({ v: 1, op: 'start', goal: text.slice(0, MAX_GOAL_CHARS), mode: loadSettings().settings?.mode, origin: { by: 'voice' } });
    if (!v.ok) throw new HandsError('INVALID_REQUEST', 'not a goal');
    return traced('start', LISTEN_CONN, v.req, () => runs.start(LISTEN_CONN, v.req));
  };
  // Hands Live (lib/speech/live.mjs, WIRING.md 4): the realtime voice session. Created below; its
  // view is merged into status.speech next to push-to-talk's.
  /** @type {ReturnType<typeof createLive>|null} */
  let live = null;
  let liveView = { live: 'off' };
  /** status.speech: push-to-talk's view, plus the live state, its error and a confirmation waiting for a yes. */
  // `live` is there only while Hands Live is on in settings here (desktop, speech on, no kiosk flag)
  // or a session is still up: the overlay then takes taps; without it, hold-to-talk only, as before.
  const liveHere = () => {
    try {
      return liveSettings(loadSettings().settings, { env }).enabled === true;
    } catch {
      return false;
    }
  };
  const speechStatus = () => {
    const sp = speech.view();
    const v = liveView ?? {};
    const state = v.live ?? 'off';
    if (state === 'off' && !v.error && !liveHere()) return sp;
    return { ...sp, live: state, ...(v.error ? { error: v.error } : {}), ...(v.pending_confirm ? { pending_confirm: v.pending_confirm } : {}) };
  };
  const speech = deps.speech ?? createSpeech({
    settings: () => loadSettings().settings, env, log,
    trace: (ev, f) => tracer.ambient(ev, f),
    ...(deps.speechDeps ?? {}),
    deliver: voiceDeliver,
    onChange: () => status.update({ speech: speechStatus() }),
  });
  const openrouterKey = deps.readKey ?? keyReader(PROVIDER_INFO.openrouter.keyAccount);
  const appsOrNull = () => {
    try {
      return loadApps();
    } catch {
      return null;
    }
  };
  /** One picture of the focused monitor (desktop only; ask_brain with no run). JPEG, no pixels kept. */
  const captureDesktop = async () => {
    const mons = await hyprRead('monitors');
    const m = (Array.isArray(mons) ? mons : []).find((x) => x?.focused === true);
    if (!m) return null;
    const sc = Number(m.scale) > 0 ? Number(m.scale) : 1;
    const t90 = Number(m.transform) % 2 === 1;
    const w = (t90 ? m.height : m.width) / sc;
    const h = (t90 ? m.width : m.height) / sc;
    const shot = await captureWindow({ rect: { x: m.x, y: m.y, w, h }, cls: '', title: '' }, { maxEdge: 1280, keepPixels: false, execFile: desktopExecFile });
    return shot?.data ? { dataUrl: `data:${shot.mime};base64,${shot.data}` } : null;
  };
  const stores = deps.liveStores ?? liveStores({ env, clock });
  live = deps.live ?? createLive({
    settings: () => loadSettings().settings,
    // late bound: runs is assigned below; `run` is the real run object (live reads its taint flags)
    runs: {
      get run() { return runs.run; },
      get ui() { return runs.ui; },
      get uiConn() { return runs.uiConn; },
      // trace.v1: each call as it was, recorded as handled by the live head
      start: (c, r) => traced('start', c, r, () => runs.start(c, r)), steer: (c, r) => traced('steer', c, r, () => runs.steer(c, r)),
      stop: (c, r) => traced('stop', c, r, () => runs.stop(c, r)), pause: (c, r) => traced('pause', c, r, () => runs.pause(c, r)),
      resume: (c, r) => traced('resume', c, r, () => runs.resume(c, r)), answer: (c, r) => traced('answer', c, r, () => runs.answer(c, r)),
      latestShot: () => runs.latestShot(),
    },
    readKey: openrouterKey, env, clock, ...(deps.timers ? { timers: deps.timers } : {}), log,
    budget: stores.budget, estimates: stores.estimates,
    capture: captureDesktop,
    sensitiveScreen: () => sensitiveScreenFrom({
      erp: () => erpOriginsFrom({ loadOdooConfig: () => odooConfig(), apps: appsOrNull() }),
      clients: () => hyprRead('clients'),
      tabs: () => (deps.browserTabs ?? browserTabs)({ env }),
      access: () => loadSettings().settings?.access ?? null,
      run: () => runs.run ?? runs.lastRun,
    }),
    // review 4 #2: Hands speaks the confirmation itself, with its own TTS (never the realtime voice,
    // which page text can steer), numbers as words; espeak-ng when that fails; a throw when neither played
    confirmSpeak: async ({ text, words }) => {
      const said = typeof words === 'string' && words ? words : toWords(String(text ?? ''));
      const sp = speechSettings(loadSettings().settings, { env });
      let ok = false;
      try {
        const k = await openrouterKey();
        if (k?.state === 'ready' && k.key) {
          const wav = await ttsSynthesize({ text: said, model: sp.ttsModel, voice: sp.voice, key: k.key });
          ok = await ttsPlayWav({ wav, env }).done;
        }
      } catch {
        ok = false;
      }
      if (!ok) ok = await ttsEspeak({ text: said, env }).done;
      if (!ok) throw new Error('confirmation prompt not played');
    },
    onChange: (v) => {
      liveView = v;
      status.update({ speech: speechStatus() });
    },
    trace: (ev, f) => tracer.ambient(ev, f),
    ...(deps.liveDeps ?? {}),
  });
  /** Live turned off in settings clears a fallback and ends a paused session (voice-wire review #6). */
  const liveRecheck = () => {
    try {
      live.settingsChanged?.();
    } catch { /* the voice is best effort */ }
  };
  /** Overlay connections whose close cancels a recording. */
  const listenConns = new WeakSet();
  /** Overlay connections whose close pauses Hands Live. */
  const liveConns = new WeakSet();
  /** Speak the short line of a finished run or a question (never the answer: it may quote the page). */
  const speakEvent = (msg) => {
    // Hands Live gets every run event (the end event too, while runs.run is still the run: its taint)
    try {
      live.onRunEvent(msg);
    } catch { /* the voice is best effort */ }
    // while live holds the session the realtime voice says it: nothing is spoken twice
    if (live.active()) return;
    if (msg?.type !== 'done' && msg?.type !== 'failed' && msg?.type !== 'question') return;
    Promise.resolve().then(() => speech.speak(msg.say)).catch(() => {});
  };
  // eslint-disable-next-line prefer-const
  runs = new RunManager({
    loadSettings,
    router,
    openBrowser,
    openTarget: deps.openTarget ?? openTarget,
    access,
    grants,
    knowledge,
    preferences,
    mcp,
    hints,
    // 2026-12-26 (owner): background commands and direct app launch; runs.mjs offers them to desktop-profile runs only
    commands: deps.commands ?? createHostTools({ env, hypr: hyprRead }),
    // wave 2
    presets,
    policies,
    memory,
    appendAudit: deps.appendAudit,
    watchRun: deps.watchRun ?? ((cb) => watchDuringRun(cb, { env })),
    peerOf: deps.peerOf ?? ((conn) => conn.peer()),
    peerIs: (peer, role) => peerIsFor(peer, role),
    overlayExes: deps.overlayExes,
    status,
    dev,
    clock: deps.clock,
    timers: deps.timers,
    // activity lines go to this engine's state dir (an eval's private one), not process.env's
    appendActivity,
    env,
    runLoop: deps.runLoop,
    log,
    onEvent: speakEvent,
    trace: tracer,
    // wave 3 §4.3: how long a run waits for a full-screen orb to dock before its first look
    orbSettleMs: deps.orbSettleMs ?? (() => orbSettleMs({ env, settings: loadSettings().settings, preset: presets?.current?.() ?? null })),
  });
  let server = null;
  let lastCheck = -Infinity;
  let providerState = { state: 'unchecked', checkedAt: null };

  function providerStatus() {
    const st = router.state();
    // the row of the brain that actually runs (router.runSettings), not a guess from settings
    const p = router.runSettings?.() ?? providerFor(loadSettings().settings, st.audience) ?? {};
    const name = st.audience === 'staff' && st.provider ? st.provider : p.name ?? '';
    // wave 3 §3.5, §3.1: the fast-step brain a non-ERP run would split to, and the last limits read
    let step = null;
    try {
      const r = router.splitSettings?.({ erpTarget: false }) ?? null;
      if (r?.name) step = { name: r.name, model: safeText(r.model ?? '', 128) };
    } catch { /* none */ }
    const lim = runs?.lastLimits ?? null;
    // owner 2026-12-26: the latest owner run took the backup brain, and why (gone once the plan runs again)
    const fb = st.audience === 'owner' ? router.lastFallback?.() ?? null : null;
    const fallback = fb ? { to: safeText(fb.to, 20), model: safeText(fb.model ?? '', 128), reason: safeText(fb.reason, 30), at: fb.at } : null;
    return { name, model: p.model ?? '', ...providerState, ...(step ? { step } : {}), ...(lim ? { limits: limitsView(lim) } : {}), ...(fallback ? { fallback } : {}) };
  }

  async function checkProvider() {
    // A subscription brain is one CLI per staff session: checking it mid-run would close the run's view.
    if (runs.run) throw new HandsError('HANDS_BUSY', 'a run is active');
    const now = clock.now();
    if (now - lastCheck < CHECK_PROVIDER_MIN_S * 1000) throw new HandsError('HANDS_RATE', 'once per 30 s');
    lastCheck = now;
    let state = 'error';
    let p = null;
    try {
      p = await router.providerForRun();
      state = await p.check();
    } catch (e) {
      state = e?.code === 'BRAIN_NOT_ALLOWED' || e?.code === 'PROVIDER_UNAVAILABLE' ? 'unavailable' : 'error';
    } finally {
      await p?.close().catch(() => {});
    }
    providerState = { state, checkedAt: new Date(clock.now()).toISOString() };
    status.update({ provider: providerStatus() });
    return { state };
  }

  async function setAudience(req) {
    if (runs.run) throw new HandsError('HANDS_BUSY', 'a run is active');
    try {
      const st = await router.setAudience(req);
      return { audience: st.audience, operator: st.operator, provider: st.provider };
    } catch (e) {
      throw new HandsError(typeof e?.code === 'string' ? e.code : 'INTERNAL', safeText(e?.error ?? '', 40));
    }
  }

  /**
   * `sign_in_env` (decisions.md R1#15): Hub only, staff audience with a
   * subscription brain, or the owner audience (a desktop, 2026-12-26) whose brain is one.
   * Returns where and how Hub runs the vendor CLI's own sign-in; Hands never sees what is typed there.
   */
  async function signInEnv(conn) {
    await requirePeer(conn, 'hub', 'Hub only');
    const audience = router.state().audience;
    if (audience !== 'staff' && audience !== 'owner') throw new HandsError('NOT_ALLOWED', 'no staff session');
    if (audience === 'owner') await router.prepareOwner?.();
    const out = router.signInEnv?.() ?? null;
    if (!out) throw new HandsError('NOT_ALLOWED', 'no subscription sign-in for this session');
    return out;
  }

  // ---- wave 2 ops (WAVE2.md §7), Hub only

  /** `memory {action}`: Hub's Saved steps (list, Save, Discard, Forget). */
  function memoryOp(req) {
    if (!memory) throw new HandsError('NOT_ALLOWED', 'saved steps are not available');
    try {
      switch (req.action) {
        case 'list': return { procedures: memory.list({ appId: req.appId, status: req.status }) };
        case 'save': return { procedure: memory.save(req.id) ?? null };
        case 'discard': return { removed: memory.discard(req.id) ?? null };
        case 'forget': return { removed: memory.forget(req.id ?? { appId: req.appId }) ?? null };
        default: throw new HandsError('INVALID_REQUEST', 'unknown memory action');
      }
    } catch (e) {
      if (e instanceof HandsError) throw e;
      throw new HandsError('INVALID_REQUEST', safeText(e?.message ?? 'memory', 60));
    }
  }

  /**
   * `preferences {action}` (2026-12-26): Hub's preference list: get, set (all), add, remove, and
   * accept / reject for a rule Hands suggested (review: a suggestion reaches no prompt until accepted).
   */
  function preferencesOp(req) {
    if (!preferences) throw new HandsError('NOT_ALLOWED', 'preferences are not available');
    try {
      switch (req.action) {
        case 'get': return { v: 1, rules: preferences.list() };
        case 'set': return { v: 1, rules: preferences.set(req.rules, { source: 'user' }) };
        case 'add': {
          const { rule, replaced } = preferences.add({ when: req.when, use: req.use, note: req.note }, { source: 'user' });
          return { rule, replaced, rules: preferences.list() };
        }
        case 'remove': return { removed: preferences.remove(req.id).id, rules: preferences.list() };
        case 'accept': return { accepted: preferences.accept(req.id).id, rules: preferences.list() };
        case 'reject': return { rejected: preferences.reject(req.id).id, rules: preferences.list() };
        default: throw new HandsError('INVALID_REQUEST', 'unknown preferences action');
      }
    } catch (e) {
      if (e instanceof HandsError) throw e;
      if (e instanceof PrefError) throw new HandsError('INVALID_REQUEST', safeText(e.message, 60));
      throw new HandsError('INTERNAL', 'preferences');
    }
  }

  /** `policies {reload?}`: the rules Hub shows (read only) and their errors. */
  function policiesOp(req) {
    if (req.reload) policies.reload();
    const s = loadSettings().settings;
    return { enabled: wideSettings(s).policies.enabled, ...policies.summary() };
  }

  const connectorProfile = () => profileOf(loadSettings().settings, env);
  const connectorWho = () => {
    const profile = connectorProfile();
    return { profile, operator: profile === 'kiosk' ? connectorOp ?? undefined : undefined };
  };
  /** `connector {action}`: Canva/Miro sign-in state, sign in (in the background), sign out. */
  async function connectorOp_(req) {
    const cat = catalog();
    const s = loadSettings().settings;
    const servers = wideSettings(s).mcpServers;
    if (req.action === 'list') {
      await refreshBridge();
      const who = connectorWho();
      return {
        bridge: bridgeState.ok ? { ok: true, version: safeText(bridgeState.version ?? BRIDGE.version, 20) } : { ok: false, why: safeText(bridgeState.why ?? 'NOT_INSTALLED', 30) },
        connectors: CATALOG_IDS.filter((id) => cat[id]).map((id) => {
          const spec = servers.find((x) => x?.catalog === id) ?? null;
          let isIn = false;
          try {
            isIn = (deps.connectorSignedIn ?? connectorSignedIn)(spec?.id ?? id, { env, ...who });
          } catch {
            isIn = false;
          }
          const si = signIns.get(id) ?? null;
          const out = { id, label: safeText(cat[id].label ?? id, 40), added: !!spec, serverId: spec?.id ?? null, enabled: spec?.enabled === true, signedIn: isIn };
          if (si) {
            out.signIn = { state: si.state, ...(si.code ? { code: si.code } : {}) };
            // after a sign-in, the tools the vendor lists, classed by the catalog's patterns; Hub saves them
            if (si.state === 'done' && spec && Array.isArray(si.names)) {
              try {
                out.reconciled = reconcileTools(spec, si.names, { entry: cat[id] });
              } catch { /* Hub keeps what it has */ }
            }
          }
          return out;
        }),
      };
    }
    const entry = cat[req.id];
    if (!entry) throw new HandsError('INVALID_REQUEST', 'not a connector');
    const who = connectorWho();
    if (who.profile === 'kiosk' && router.state().audience !== 'staff') throw new HandsError('BRAIN_NOT_ALLOWED', 'connectors are for staff');
    if (req.action === 'sign_out') {
      // WAVE2 §4.2: sign-out stops the running run's bridge first, then deletes the token folder
      const r = await (deps.connectorSignOut ?? connectorSignOut)(req.id, { env, ...who, kill: (id) => runs?.killConnector(id) }).catch(() => ({ removed: false }));
      signIns.delete(req.id);
      return { id: req.id, removed: r?.removed === true };
    }
    // sign_in: runs in the background (up to 5 minutes); `connector list` shows how it went
    if (signIns.get(req.id)?.state === 'signing_in') return { id: req.id, state: 'signing_in' };
    await refreshBridge();
    if (!bridgeState.ok) throw new HandsError('SIGN_IN_FAILED', 'NO_BRIDGE');
    signIns.set(req.id, { state: 'signing_in' });
    Promise.resolve()
      .then(() => (deps.connectorSignIn ?? connectorSignIn)(req.id, { entry, env, bridge: bridgeState, ...who }))
      .then((r) => {
        signIns.set(req.id, r?.ok
          ? { state: 'done', names: Array.isArray(r.names) ? r.names.filter((n) => typeof n === 'string').slice(0, 200) : [] }
          : { state: 'failed', code: r?.code === 'SIGN_IN_TIMEOUT' ? 'SIGN_IN_TIMEOUT' : 'SIGN_IN_FAILED', why: safeText(r?.why ?? r?.code ?? '', 30) });
      }, () => signIns.set(req.id, { state: 'failed', code: 'SIGN_IN_FAILED' }));
    return { id: req.id, state: 'signing_in' };
  }

  /** One request from the socket (§3.1). */
  async function handle(conn, req) {
    switch (req.op) {
      case 'start':
        return traced('start', conn, req, async () => {
          // wave 3 §6 (typed-goal): a typed goal is a person at the screen, so it is never refused as a
          // voice start; only the overlay, Hub and the Hands CLI may say so.
          if (req.origin?.by === 'typed' && conn !== runs.uiConn) await requireAnyPeer(conn, ['hub', 'cli'], 'typed goals come from the screen');
          // HUB-PLAN Phase 4.3: a voice start comes from the engine's own push-to-talk (voiceDeliver, never
          // this socket path) or from the patched Voice daemon (the kiosk orb). Hub, the CLI, MCP, the
          // overlay and anything else that claims voice is refused.
          if (req.origin?.by === 'voice') await requirePeer(conn, 'voice', 'voice starts come from push-to-talk or Voice');
          // connections v1 (H6): only a start from Hub's own shell (or the overlay, which runs checks
          // itself) may get the owner's Maslow Connect servers. Two walls: the socket peer is Hub's
          // helper, and the helper said `owner` (hands.py start sends it only when hub_caller(): its
          // parent is Hub's Quickshell, not an agent that ran maslow-hubctl itself)
          return runs.start(conn, req, { fromHub: conn !== runs.uiConn && req.origin?.by === 'typed' && req.owner === true && await isPeer(conn, 'hub') });
        });
      // wave 3 §1.6: add an instruction to the running task (runs checks who)
      case 'steer': return traced('steer', conn, req, () => runs.steer(conn, req));
      case 'answer': return traced('answer', conn, req, () => runs.answer(conn, req));
      case 'pause': return traced('pause', conn, req, () => runs.pause(conn, req));
      case 'resume': return traced('resume', conn, req, () => runs.resume(conn, req));
      case 'stop': return traced('stop', conn, req, () => runs.stop(conn, req));
      // trace.v1 (Experiment A): what Voice heard (turn.final) and said, fire and forget. The reply is
      // always {} and never waits for the write; the person's words are kept only from the Voice
      // daemon peer, on the desktop profile. An older engine answers INVALID_REQUEST, which Voice ignores.
      case 'trace': {
        let fromVoice = false;
        if (req.text !== undefined) {
          fromVoice = await Promise.resolve().then(() => (deps.peerOf ?? ((c) => c.peer()))(conn))
            .then((p) => peerIsFor(p, 'voice'), () => false).catch(() => false);
        }
        voiceTrace(req, fromVoice);
        return {};
      }
      case 'subscribe': return runs.subscribe(conn, req);
      case 'kill': return runs.kill(conn, req);
      // Polls read; only changes write status.json.
      case 'status': {
        if (!runs.run) refreshBrowser().catch(() => {}); // a later poll sees the result
        liveRecheck();
        // speech.enabled also follows the Omarchy kiosk flag, which sends no reload: a flip is a change
        const sp = speechStatus();
        if (status.get().speech?.enabled !== sp.enabled) status.update({ speech: sp });
        return status.view({ ...runs.statusFields(), provider: providerStatus(), browser: browserState, speech: sp });
      }
      case 'reload': {
        // §3.1: reload clears a Hub kill, so only Hub may send it (R2#12).
        await requirePeer(conn, 'hub', 'Hub only');
        runs.reload();
        // wave 3 §4.3: a settings change (orb.kioskFullscreen, the profile) reaches voice.json now
        try {
          presetState?.refreshVoice?.();
        } catch { /* voice.json stays as it was */ }
        const s = loadSettings();
        liveRecheck();
        // speech.enabled is a setting too: Hub reads it from status.json (hub/hands.py), not the socket
        status.update({ ...runs.statusFields(), provider: providerStatus(), speech: speechStatus() });
        return { revision: s.revision };
      }
      case 'check_provider': return checkProvider();
      case 'audience':
        // staff sign-in and sign-out go through Hub only (R2#12)
        await requirePeer(conn, 'hub', 'Hub only');
        return setAudience(req);
      case 'sign_in_env': return signInEnv(conn);
      // wave 1 (WAVE1 §1.2, §4.1): Hub only
      case 'access':
        await requirePeer(conn, 'hub', 'Hub only');
        return runs.setAccess(req, { staff: router.state().audience === 'staff', presenterOn: presenterOn() });
      // wave 2 (WAVE2 §7): Hub only
      case 'preset':
        await requirePeer(conn, 'hub', 'Hub only');
        return runs.setPreset(req, { staff: router.state().audience === 'staff', presenterOn: presenterOn() });
      case 'memory':
        await requirePeer(conn, 'hub', 'Hub only');
        return memoryOp(req);
      case 'policies':
        await requirePeer(conn, 'hub', 'Hub only');
        return policiesOp(req);
      case 'preferences':
        await requirePeer(conn, 'hub', 'Hub only');
        return preferencesOp(req);
      case 'connector':
        await requirePeer(conn, 'hub', 'Hub only');
        return connectorOp_(req);
      case 'grants':
        await requirePeer(conn, 'hub', 'Hub only');
        if (req.forget) grants.forget(req.forget);
        return { apps: grants.list(), mode: access.get().mode };
      case 'ui': return runs.uiNotice(conn, req);
      // HUB-PLAN Phase 4.3: push-to-talk, only on the overlay's ui connection; speech says whether it is on here
      case 'listen':
        if (!conn || conn !== runs.uiConn) throw new HandsError('NOT_OVERLAY', 'overlay only');
        liveRecheck();
        if (req.action === 'start' && !listenConns.has(conn)) {
          // an overlay that goes away mid-press never leaves the microphone open
          listenConns.add(conn);
          conn.onClose?.(() => {
            if (speech.view().state === 'listening') speech.listen('cancel');
          });
        }
        // Hands Live: while the session is on, hold-to-talk feeds its buffer (push returns false when it is off)
        if ((req.action === 'start' || req.action === 'stop') && live.push(req.action)) return { state: speech.view().state, live: live.view().live };
        // while live holds the session (connecting, paused with its socket, or a push it refused) a
        // hold never falls through to a plain recording: that would be a second, unseen task (review2 N1)
        if ((req.action === 'start' || req.action === 'stop') && live.active()) return { state: speech.view().state, live: live.view().live };
        // a cancel closes the session's gate (turn "push", review #3) and any plain recording still going
        if (req.action === 'cancel' && live.push('cancel') && speech.view().state !== 'listening') return { state: speech.view().state, live: live.view().live };
        return speech.listen(req.action);
      // Hands Live (WIRING.md 4): the realtime voice session, only on the overlay's ui connection
      case 'live':
        if (!conn || conn !== runs.uiConn) throw new HandsError('NOT_OVERLAY', 'overlay only');
        if (!liveConns.has(conn)) {
          // an overlay that goes away never leaves the microphone open: the voice pauses (a run goes on)
          liveConns.add(conn);
          conn.onClose?.(() => {
            try {
              live.overlayGone?.();
            } catch { /* already off */ }
          });
        }
        return live.action(req.action, conn);
      default:
        throw new HandsError('INVALID_REQUEST', 'unknown op');
    }
  }

  /** trace.v1: one `trace` request from Voice into the trace of whatever is going on (never throws). */
  function voiceTrace(req, fromVoice) {
    try {
      const { op: _op, id: _id, ev, text, heard_at: heardAt, ...rest } = req;
      tracer.ambient(ev, {
        head: 'voice', ...rest,
        ...(Number.isFinite(heardAt) ? { heard_ms: clock.now() - heardAt } : {}),
        ...(typeof text === 'string' ? (fromVoice ? { text } : { chars: rest.chars ?? Array.from(text).length, unverified: true }) : {}),
      });
    } catch { /* tracing is best effort */ }
  }

  /** The presenter toggle (WAVE2 §1.2): Hands reads it and never runs kiosk-presenter. */
  function presenterOn() {
    try {
      return (deps.presenterOn ?? (() => existsSync(presenterFlag(env))))() === true;
    } catch {
      return false;
    }
  }

  return {
    runs,
    router,
    status,
    handle,
    refreshBrowser,
    /** The profile now (settings and the kiosk flag): install-watch restarts desktops only. */
    profile: () => profileOf(loadSettings().settings, env),
    /** Hands Live (tests and the eval arm L.mjs). */
    live,
    /** True while a run is active, Voice is listening, transcribing or speaking, or Hands Live is talking (no restart then). */
    busy() {
      const r = runs.run;
      if (r && !r.finished) return true;
      try {
        // Hands Live: a session talking or rotating its socket is busy too (paused is not)
        if (['live', 'rotating'].includes(live.view().live)) return true;
        return ['listening', 'transcribing', 'speaking'].includes(speech.view().state);
      } catch {
        return true;
      }
    },
    async start() {
      await devScriptLoad;
      await router.start();
      // WAVE2 §3.3, §4.2: rules at start; connector helper; a kiosk clears operator sign-ins a crash left
      loadPolicySet();
      await refreshBridge();
      if (profileOf(loadSettings().settings, env) === 'kiosk') {
        try {
          (deps.sweepOperators ?? sweepOperators)({ env, keep: [] });
        } catch { /* nothing to clear */ }
      }
      status.update({ ...runs.statusFields(), audience: router.state().audience, operator: null, provider: providerStatus(), browser: browserState, speech: speechStatus() });
      // 2026-12-26: a desktop without a knowledge index gets one, a while after start (low priority)
      const s0 = loadSettings().settings;
      if (profileOf(s0, env) === 'desktop' && wideSettings(s0).knowledge.enabled && knowledge.ensure) {
        kbTimer = setTimeout(() => {
          kbTimer = null;
          try {
            knowledge.ensure();
          } catch { /* lookup stays off */ }
        }, deps.kbBuildDelayMs ?? KB_BUILD_DELAY_MS);
        kbTimer.unref?.();
      }
      await refreshBrowser({ force: true }).catch(() => {});
      server = await serve({ path: socketPath(env), handle, log });
      log.info('engine listening');
      try {
        tracer.engineStart();
      } catch { /* tracing is best effort */ }
    },
    async stop() {
      if (kbTimer) clearTimeout(kbTimer);
      kbTimer = null;
      speech.close();
      // Hands Live first: its tools call runs, and it must not outlive the run manager
      await live.shutdown().catch(() => {});
      await runs.shutdown();
      await router.close().catch(() => {});
      await server?.close();
      server = null;
      status.close();
      // trace.v1: the last lines reach the disk, waiting at most a moment
      try {
        tracer.engineStop();
        await Promise.race([Promise.resolve(tracer.flush()).catch(() => {}), new Promise((r) => setTimeout(r, 500).unref?.())]);
      } catch { /* tracing is best effort */ }
    },
    /** trace.v1 writer (tests). */
    tracer,
  };
}
