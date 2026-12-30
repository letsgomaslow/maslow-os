// RunManager: one run at a time, its events, cards and the overlay link
// (DESIGN.md §1, §2 Lane 6, §3, §7, §8.1, §8.3, §8.7, §8.9).
//
// What this file guarantees, whatever the brain or a client says:
// - Mode is enforced here, not by the model: Guide gets an act that can only
//   highlight, dry_run an act that always throws; only Do reaches browser.act.
// - A confirm is answered by touch only on the one `ui:true` connection with the
//   card's nonce, by voice only for categories in settings.confirmByVoice and
//   only with a fresh turn, by `cli` only in a dev engine in dry_run settings.
//   Nothing else (MCP, brains, `by:"touch"` on another socket) can approve.
// - Focus on workspace 1 ends the run at once; another workspace pauses it.
// - The overlay gets a full `ui` snapshot on every change and every 2 s while
//   not idle, so its 6 s silence watchdog only fires when the engine is stuck.
//
// The browser is a dependency (`openBrowser`), wired to CDP in engine.mjs and
// faked in tests.

import {
  V, MODES, STOP_BY, CONFIRM_TIMEOUT_S, PAUSE_TIMEOUT_S, QUESTION_TIMEOUT_S, GUIDE_WAIT_S,
  UI_HEARTBEAT_MS, RUN_HARD_CAP_S, VOICE_ANSWER_MAX_WORDS, CATEGORY_LABELS,
  ERROR_CODES, QUESTION_FIXED_OPTIONS, QUESTION_TITLES, newRunId, newNonce,
  DEFAULT_GLIDE_MS, GLIDE_SETTLE_MS, PIXEL_KINDS, PROVIDER_INFO, VOICE_AREAS_MAX_AGE_MS,
} from '../protocol.mjs';
import { VOICE_MAX, TOUCH_ONLY, erpTierOk, accountTierOk } from '../risk/floor.mjs';
import { CATEGORY_RANK } from '../risk/categories.mjs';
import { assess as defaultAssess } from '../risk/policy.mjs';
import { originAllowed, providerFor, wideSettings } from '../settings.mjs';
import { budgetsFor, isWider, effectiveAccess, isErpTarget } from '../access/modes.mjs';
import { appIdOf, grantCard } from '../access/grants.mjs';
import { desktopStepLine, hostStepLine } from '../access/audit.mjs';
import { imagesAllowed } from '../perceive/policy.mjs';
import { CROP_PROMPT } from '../perceive/crop-check.mjs';
import { appendStep as defaultAppendStep } from '../log.mjs';
import { runLoop as defaultRunLoop } from '../agent/loop.mjs';
import { match as defaultInstant } from '../instant/match.mjs';
import { safeText, appendActivity as defaultAppendActivity } from '../log.mjs';
import { runStateOf } from '../trace.mjs';
import { HandsError } from './socket.mjs';
import { isStartPage } from '../cdp/follow.mjs';
// wave 2 (design/WAVE2.md): presets, business rules, saved steps
import { PRESET_LABEL_MAX, uiResultTail } from '../protocol.mjs';
import { presetAllowsStart, presetAllowsTarget, presetRaise, presetBrainSlot, presetUi, builtinForAccess, isNarrowerOrEqual, presetOpen } from '../access/presets.mjs';
import { presetLine } from '../access/preset-state.mjs';
import { factsFor } from '../policy/facts.mjs';
import { evaluate as policyEvaluate, applyPolicy } from '../policy/evaluate.mjs';
import { cardFor, elementAt } from '../risk/policy.mjs';
import { createRecorder } from '../memory/record.mjs';
import { createReplayBrain } from '../memory/replay.mjs';
import { memoryOf } from '../settings.mjs';
// wave 3 (design/WAVE3.md §1.6, §2, §7)
import { idleStopMs, runsPerHour } from '../access/profile-defaults.mjs';
import { gateProfile, stepPermit } from '../access/write-gate.mjs';
import { createSteerQueue, steeredEvent } from '../agent/steer.mjs';
import { answerShare, capAnswer } from '../agent/answer.mjs';
import { KIOSK_LOOKUP_KINDS } from '../agent/tools.mjs';
import { accountGate, keepAccountGate } from '../connect/taint.mjs';
import { isConnectName } from '../connect/connect.mjs';
import { GROQ_BUSY_SAY, GROQ_TOO_LARGE_SAY, GROQ_WAIT_SAY } from '../providers/groq.mjs';

/** Recent run events replayed to a subscriber that arrives after `start` returned. */
export const BACKLOG = 50;
/** How long the overlay shows the result before going idle. */
export const RESULT_MS = 3000;
/** Workspaces whose focus ends a run outright (§8.1). */
export const ENDING_WORKSPACES = Object.freeze(['1']);
/** Rough length of the spoken card prompt, for ANSWER_STALE (§3.1). */
export const PROMPT_MS_BASE = 600;
export const PROMPT_MS_PER_WORD = 350;
/** Executables that may hold the overlay role (§3.1; verified path on NYC: /usr/bin/quickshell, `qs` links to it). */
export const OVERLAY_EXES = Object.freeze(['/usr/bin/quickshell', '/usr/bin/qs']);
/**
 * HUB-PLAN-2026-12-24 Phase 4.3: the engine's own push-to-talk path (lib/speech). It is never a
 * socket connection, so no client can be it; `steer` from it is `by:"voice"` without a peer check.
 */
export const LISTEN_CONN = Object.freeze({ id: 'listen', listen: true, closed: false });
/**
 * Hands Live (lib/speech/live.mjs; WIRING.md 3): the realtime voice session's own connection. Like
 * LISTEN_CONN it is never a socket, so no client can be it: the person at the screen spoke, and
 * live.mjs checked the turn (authority per reply chain, confirmations). Its answers keep every
 * voice check but the peer lookup, and must carry Hands' own word count of the turn.
 */
export const LIVE_CONN = Object.freeze({ id: 'live', live: true, closed: false });
/** At most this many page addresses are kept per run for Hands Live's screen check (run.urls). */
export const RUN_URLS_MAX = 50;

const say = Object.freeze({
  CDP_GATE: "I can't reach the demo browser.",
  NOT_A_DEMO_WINDOW: 'I only work in a demo window.',
  NO_TARGET: "I can't find that window.",
  WINDOW_CLOSED: 'The window closed, so I stopped.',
  CDP_OVERSIZE: 'That page is too big for me.',
  NET_BLOCKED: "That would have saved something I wasn't allowed to.",
  BLOCKED_FILE_CHOOSER: "I can't open files here.",
  NEW_TARGET: 'That tried to open a new window, so I stopped.',
  SITE_NOT_ALLOWED: "I'm not allowed to work on this site.",
  PROVIDER: "I couldn't reach my brain.",
  BRAIN_NOT_ALLOWED: "That brain isn't available here.",
  PROVIDER_UNAVAILABLE: "That brain isn't available here.",
  HANDS_OFF: 'Hands is switched off.',
  ERP_NO_FRESH_TOUCH: 'Please tap the screen first.',
  ERP_TIER: "I can't work on the ERP with this brain.",
  NOT_IN_MODE: "That window isn't allowed in this mode.",
  TARGET_CHANGED: 'The screen changed, so I stopped.',
  // wave 2
  PRESET_LIMIT: "That isn't allowed in this mode.",
  CONNECTOR_SIGNED_OUT: 'That outside tool needs signing in again.',
});
/** Line on the overlay while a saved procedure drives the run (WAVE2 §2.2); Protocol.js has the same words. */
export const REPLAY_SAY = 'Using saved steps';
/** Hub's preset errors (WAVE2 §1.2): canSwitch/set reasons → protocol codes; Hub reads the message. */
const PRESET_ERROR = Object.freeze({ needs_staff: 'BRAIN_NOT_ALLOWED', unknown: 'INVALID_REQUEST', not_hub: 'NOT_ALLOWED' });
/** Wave 1 kinds that show the Drop at a point before the input (pixel steps; `click` on the desktop route). */
const POINT_KINDS = new Set(['click_at', 'drag', 'scroll_at']);
/** Kinds that write a desktop audit line (WAVE1 §4.9). */
const AUDIT_KINDS = new Set([...PIXEL_KINDS, 'focus_window', 'tool']);
/** How long a finished run's events stay available to a late `subscribe` (instant runs end before Voice subscribes). */
export const FINISHED_REPLAY_MS = 10_000;
/** The `blocked` line when Hands dismisses a page's alert/confirm dialog. */
const DIALOG_SAY = 'I closed a pop-up on the page.';
/** A fallback run's spoken line (owner 2026-12-26): the plan's brain could not start, the backup works. */
const FALLBACK_SAY = 'Using the backup brain for this one.';
const sayFor = (code) => say[code] ?? 'I had to stop.';
/** How a NOT_ALLOWED peer check names the program it expected (final judge F4). */
const PEER_NAMES = Object.freeze({ voice: 'Voice', hub: 'Hub', cli: 'the Hands CLI' });
/** Plain lines for PROVIDER failures whose reason the person can act on (wave 3; final judge F1, F2). */
export const PROVIDER_REASON_SAY = Object.freeze({
  rate_limited: GROQ_BUSY_SAY,
  too_large: GROQ_TOO_LARGE_SAY,
  cloud_model: "That model runs in Ollama's cloud, not on this computer, so I won't use it.",
});
/** The run ends here when the person does not allow the app it would read (review #6). */
const APP_REFUSED_SAY = "Okay, I won't use that app.";
/** Guide step text when the target sits under the overlay's bar, card or orb (ux.md §3, §5.3). */
export const GUIDE_SCROLL_SAY = 'Scroll down a little';

/** True when point (x, y) lies inside rect r (panel px). */
const inRect = (x, y, r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
/** True when the centre of rect `t` lies inside any of `rects`. */
export const centreCovered = (t, rects) => !!t && (rects ?? []).some((r) => inRect(t.x + t.w / 2, t.y + t.h / 2, r));

/** What the overlay told the engine in its hello and `ui` notices (§3.4). */
// voice: the Voice orb's last areas report with its arrival time ({monitor, w, h, rects, at}), or null
const overlayDefaults = () => ({ hello: false, glideMs: DEFAULT_GLIDE_MS, reserved: [], screen: null, reducedMotion: false, voice: null });

const fold = (s) => safeText(s, 80).toLowerCase();

/**
 * The question card for a model's `ask` (decisions.md R2#10). Each option keeps
 * its id but shows only a name from the current page snapshot (the page's own
 * text, as the snapshot holds it) or a word from QUESTION_FIXED_OPTIONS. Options
 * that match neither are dropped; fewer than 2 left → null (refused). The title
 * is fixed text, never the model's `say`. Mixing page names and fixed words is
 * allowed (e.g. two records and Cancel).
 * @param {{id:string, text:string}[]|undefined} options
 * @param {{elements?:Array<[number, string, string, object?]>}|null|undefined} snapshot
 * @returns {{title:string, options:{id:string, text:string}[]}|null}
 */
export function questionCard(options, snapshot) {
  const names = new Map();
  for (const el of snapshot?.elements ?? []) {
    const name = Array.isArray(el) ? el[2] : null;
    if (typeof name !== 'string') continue;
    const shown = safeText(name, 40);
    if (shown && !names.has(fold(shown))) names.set(fold(shown), shown);
  }
  const fixed = new Map(QUESTION_FIXED_OPTIONS.map((w) => [w.toLowerCase(), w]));
  const out = [];
  const seen = new Set();
  let fromPage = false;
  for (const o of options ?? []) {
    const k = fold(o?.text);
    if (!k || seen.has(k)) continue;
    const text = names.get(k) ?? fixed.get(k);
    if (!text) continue;
    if (names.has(k)) fromPage = true;
    seen.add(k);
    out.push({ id: o.id, text });
  }
  if (out.length < 2) return null;
  return { title: fromPage ? QUESTION_TITLES.page : QUESTION_TITLES.fixed, options: out };
}

/** An error with a protocol code; anything else becomes INTERNAL. */
const codeOf = (e) => (typeof e?.code === 'string' && ERROR_CODES.includes(e.code) ? e.code : null);
/**
 * Open mode without restrictions (decisions.md 2026-12-23 12:45): an Open run shows no Allow card
 * unless the owner turned the confirmation floor back on (`settings.openAsk: true`, Hub
 * `kiosk-option open-ask on`). Every other preset keeps its cards.
 * On the desktop profile (owner floor, 2026-12-25) the floor is on unless the owner turned it off:
 * Open skips the cards only with `settings.openAsk: false`, so a desktop moved to Open (the
 * one-time migration, the derived boot) still asks before it sends, deletes, pays or publishes.
 */
export const openNoAsk = (run, settings) => presetOpen(run?.preset)
  && (run?.profile === 'desktop' ? settings?.openAsk === false : settings?.openAsk !== true);

/** A Guide run that may open a site: the desktop profile under an Open preset (2026-12-25). */
export const guideNav = (run) => run?.mode === 'guide' && run?.profile === 'desktop' && presetOpen(run?.preset);
// Hosts a goal names without a scheme: a dotted name ending in a common web top-level domain, so
// "en.wikipedia.org" counts and "notes.txt" or "report.pdf" do not.
const SCHEME_URL_RE = /\bhttps?:\/\/[^\s"'<>]+/i;
const BARE_HOST_RE = /(?:^|[\s("'<])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|edu|gov|mil|int|io|ai|co|uk|us|ca|de|fr|es|it|nl|eu|au|in|jp|info|biz|app|dev|me|tv|news|wiki|online|site|xyz|ly|gg)(?=$|[\s/:)"'.,;!?>])/i;

/** Does a goal name a web address (a scheme URL or a bare host such as en.wikipedia.org)? */
export function goalNamesSite(goal) {
  const g = typeof goal === 'string' ? goal : '';
  return SCHEME_URL_RE.test(g) || BARE_HOST_RE.test(g);
}

/**
 * 2026-12-25 (owner: desktop is full control; review of 3dbddb7 #2): a desktop run under an Open
 * preset whose goal names a site starts in the Hands browser (engine openTarget `webGoal`), since
 * the desktop route has no open_site. The kiosk never takes this path.
 */
export const webStart = (run, goal) => (run?.mode === 'do' || run?.mode === 'guide') && run?.profile === 'desktop'
  && presetOpen(run?.preset) && goalNamesSite(goal);
const words = (s) => String(s ?? '').trim().split(/\s+/).filter(Boolean).length;

/**
 * @typedef {object} Browser  One run's view of the pinned demo tab (engine.mjs).
 * @property {() => Promise<object>} observe  redacted Snapshot
 * @property {(snapshot:object) => {appRules:object|null, cdpPort:number|null, backUrl:string|null}} riskInfo
 * @property {(action:object, o:{snapshot:object, assessment:object, ctx:object}) => Promise<object>} [act]  Do only
 * @property {(action:object, snapshot:object) => {x:number,y:number,w:number,h:number}|null} [targetRect]  panel px
 * @property {(action:object, snapshot:object, reserved:object[]) => Promise<{x:number,y:number,w:number,h:number}|null>} [reveal]
 *   Do only: scroll the target clear of the overlay's reserved rects; its fresh panel rect
 * @property {(read:object, ctx:{run:string, audience:string}) => Promise<object>} [erpRead]
 * @property {() => Promise<{ok:boolean, reason?:string}>} checkGate
 * @property {() => Promise<boolean>} [mediaPlaying]
 * @property {() => Promise<string|null>} [actingAs]
 * @property {() => Promise<number|null>} [focusKey]  backendNodeId of the focused element
 * @property {(o?:{presence?:boolean}) => void} [activity]  visitor activity outside Chrome (re-arms the 90 s reset)
 * @property {number} [workspace]  workspace of the pinned window
 * @property {string} [windowAddress]
 * @property {(o:{erpReset:boolean}) => Promise<void>} close
 */

/**
 * @typedef {object} RunDeps
 * @property {() => {settings:object, error:string|null, enabled:boolean, revision:number|null}} loadSettings
 * @property {{providerForRun():Promise<object>, touch():void, state():{audience:string},
 *             runSettings?:() => ({name:string, model?:string, dataTier?:string}|null)}} router
 * @property {(o:{run:string, mode:string, onEnd:(code:string, reason?:string) => void,
 *             onTouch:() => void, onIdle:() => void,
 *             taint:() => {tainted:boolean, origin:string|null}, onDialog?:(d:{type:string}) => void}) => Promise<Browser>} openBrowser
 * @property {(cb:(ev:object) => void) => {close():void}} [watchRun]  gate.watchDuringRun
 * @property {(conn:object) => Promise<{pid:number, exe:string}|null>} [peerOf]
 * @property {string[]} [overlayExes]
 * @property {(peer:object|null, role:'voice'|'cli'|'hub') => boolean} [peerIs]  server/peers.mjs (R2#12);
 *   without it no `by:"voice"` or `by:"cli"` request is accepted
 * @property {Function} [assess]  risk.assess
 * @property {{run:Function, launch:Function, apps:() => object[]}} [commands]  desktop/commands createHostTools
 *   (2026-12-26): run_command and launch_app for desktop-profile runs only
 * @property {Function} [instant]  instant.match
 * @property {Function} [runLoop]
 * @property {Function} [appendActivity]  default: log.appendActivity into `env`'s state dir
 * @property {NodeJS.ProcessEnv} [env]  the engine's env: where the default activity line goes
 *   (an eval engine's private MASLOW_HANDS_STATE_DIR, never the live log)
 * @property {{update(p:object):void, runActive(on:boolean):void}} [status]
 * @property {{now():number}} [clock]
 * @property {{setTimeout:Function, clearTimeout:Function, setInterval:Function, clearInterval:Function}} [timers]
 * @property {boolean} [dev]  HANDS_DEV=1 (only enables `by:"cli"` answers in dry_run settings)
 * @property {string} [appHints]
 * @property {{info:Function}} [log]
 * @property {(msg:object) => void} [onEvent]  every run event after it is sent (the engine speaks some)
 * @property {object} [trace]  lib/trace.mjs createTracer (trace.v1, observe only); none: nothing is traced
 */

export class RunManager {
  /** @param {RunDeps} deps */
  constructor(deps) {
    this.d = deps;
    this.clock = deps.clock ?? Date;
    this.t = deps.timers ?? { setTimeout, clearTimeout, setInterval, clearInterval };
    this.assessFn = deps.assess ?? defaultAssess;
    this.runLoop = deps.runLoop ?? defaultRunLoop;
    this.overlayExes = deps.overlayExes ?? OVERLAY_EXES;
    /** @type {object|null} the current run */
    this.run = null;
    /** @type {Promise<void>|null} resolves when the current run has fully ended */
    this.running = null;
    this.starts = [];
    this.killed = false;
    /** The connection holding the overlay (`ui:true`) role. */
    this.uiConn = null;
    /** The overlay's hello and reserved rects; reset when it disconnects. */
    this.overlay = overlayDefaults();
    /** `subscribe{run:"*"}` connections (CLI watch, Hub). */
    this.allSubs = new Set();
    this.ui = { seq: 0, run: null, mode: null, phase: 'idle', step: null, cursor: null, target: null, card: null, result: null, answered: null, actingAs: null,
      // wave 1 (WAVE1 §1.4, §3.3): the access chip, the shot flag (overlay hides its Drop) and the catcher switch
      access: null, shot: false, catcher: null,
      // wave 2 (WAVE2 §2.2): {n, of} while saved steps drive the run
      replay: null,
      // wave 3 (WAVE3 §1.6): {pending} while added instructions wait for the brain
      steer: null };
    this.heartbeat = null;
    this.idleTimer = null;
    /** The last finished run's events, for a `subscribe` that arrives just after it ended. */
    this.lastRun = null;
    /** wave 3 §3.1: the last rate-limit reading of a run's brain (Groq), or null. */
    this.lastLimits = null;
  }

  // ------------------------------------------------------------ requests

  /**
   * Start a run (§3.1 `start`). Returns at once; the run continues in the background.
   * @param {object} conn
   * @param {{goal:string, mode:string, origin:{by:string, session?:string, turn?:string}}} req
   * @param {{fromHub?:boolean}} [o]  set by the engine only, after it checked the socket peer is
   *   Hub's helper (connections v1, H6); never read from the request
   * @returns {{run:string, mode:string}}
   */
  start(conn, req, { fromHub = false } = {}) {
    const s = this.d.loadSettings();
    if (s.error) throw new HandsError('HANDS_DISABLED', 'settings are invalid');
    if (!s.enabled || this.killed) throw new HandsError('HANDS_OFF', 'Hands is switched off');
    const mode = effectiveMode(req.mode, s.settings.mode);
    if (this.run) throw new HandsError('HANDS_BUSY', 'a run is active');
    // wave 2 (WAVE2 §1.1): the preset decides which Hands modes may start, and whether by voice.
    const preset = this.#preset();
    if (this.d.presets) {
      const ok = presetAllowsStart({ mode, source: req.origin.by }, preset);
      if (!ok.ok) throw new HandsError('PRESET_LIMIT', ok.reason, { reason: ok.reason });
    }
    const now = this.clock.now();
    this.starts = this.starts.filter((t) => now - t < 3600_000);
    // wave 3 §2.3: 30 an hour on a kiosk, 120 on a desktop
    if (this.starts.length >= runsPerHour(wideSettings(s.settings).profile)) throw new HandsError('HANDS_RATE', 'too many runs this hour');
    this.starts.push(now);

    const run = {
      id: newRunId(), mode, origin: req.origin, source: req.origin.by, startedAt: now,
      ac: new AbortController(), end: null, step: 0, state: 'working',
      confirm: null, question: null, pause: null, nConfirm: 0, nQuestion: 0, touchWaiters: [],
      backlog: [], subs: new Set(), browser: null, timers: [],
      tainted: false, pinnedOrigin: null, taintOrigin: null, erpTouched: false, category: null, lastCategory: null, host: null,
      // wave 1: the access mode and profile this run started under, knowledge hits it may cite, outside tools
      accessMode: this.d.access?.get().mode ?? 'browser', profile: wideSettings(s.settings).profile,
      cites: new Map(), kb: null, mcp: null, lastAnswerBy: null, budgets: null,
      // wave 2: the preset this run started under, the staff session, the brain slot, rules, saved steps
      preset, staff: this.#staffNow(), audience: 'public', policies: null,
      recorder: null, replay: null, replayId: null, lastSnap: null,
      // wave 3 (§1.6): instructions added mid-run; a steered run is never recorded as saved steps
      steer: createSteerQueue(), steered: false,
      // Hands Live (WIRING.md 4): the page addresses this run looked at, for sensitiveScreen()
      urls: new Set(),
      // connections v1: the owner's Maslow Connect servers only for a desktop run the owner started
      // from Hub or the overlay (never voice, the CLI, `hands mcp` or another agent: H6); after a
      // Connect read the run is `accountRead` (connect/taint.mjs), and a run that used one is
      // never saved as steps
      ownerAccounts: wideSettings(s.settings).profile === 'desktop' && (fromHub === true || (!!conn && conn === this.uiConn)),
      accountRead: false, accountOrigin: null, connectUsed: false,
    };
    run.audience = this.#audience(run);
    this.run = run;
    // trace.v1: the run's trace opens before its first event (the goal itself is never traced)
    this.#trace((t) => t.begin(run.id, 'run', { profile: run.profile, source: run.source, mode, preset: preset?.id ?? null,
      turn: req.origin.turn, session: req.origin.session, surface: req.origin.surface }));
    this.running = this.#execute(run, req.goal);
    return { run: run.id, mode };
  }

  /**
   * Answer a confirm or a question (§3.1, §8.3). The engine decides `by`
   * from the connection: a client's `by:"touch"` is ignored.
   */
  async answer(conn, req) {
    const run = this.#current(req.run);
    if (req.question) {
      if (conn === LIVE_CONN && !(Number.isInteger(req.utterance_words) && req.utterance_words >= 1)) throw new HandsError('ANSWER_STALE', 'no transcript of the answer');
      if (req.by === 'voice' && conn !== this.uiConn && conn !== LIVE_CONN) await this.#requirePeer(conn, 'voice');
      return this.#answerQuestion(this.#current(req.run), conn, req);
    }
    const c = run.confirm;
    if (!c || c.id !== req.confirm) throw new HandsError('NO_PENDING_PROMPT', 'no such card');
    const s = this.d.loadSettings().settings;

    let by;
    if (conn && conn === this.uiConn) {
      if (req.nonce !== c.nonce) throw new HandsError('BAD_NONCE', 'wrong nonce');
      // WAVE1 §3.3: an answer while Hands injects input, or just after, could be our own click.
      if (this.#inputGuard(run)) throw new HandsError('NOT_ALLOWED', 'input in flight');
      by = 'touch';
    } else if (req.by === 'voice') {
      // Hands Live's own connection is the engine's (no peer); every other voice check stays
      if (conn !== LIVE_CONN) await this.#requirePeer(conn, 'voice');
      // Open mode (decisions.md 2026-12-23 12:35): the card itself says a spoken yes may answer it
      // (risk/policy openVoice: off the ERP, not the app card, not after an ERP read)
      const allowedByVoice = c.confirmBy === 'touch_or_voice'
        && ((Array.isArray(s.confirmByVoice) && s.confirmByVoice.includes(c.category)
          && VOICE_MAX.includes(c.category) && !TOUCH_ONLY.includes(c.category))
          || (c.openVoice === true && presetOpen(run.preset) && c.category !== 'appAccess'));
      if (!allowedByVoice) throw new HandsError('TOUCH_ONLY', 'this needs a tap');
      const promptMs = PROMPT_MS_BASE + PROMPT_MS_PER_WORD * words(`${c.title} ${c.detail}`);
      if (req.heard_at <= c.emittedAt + promptMs) throw new HandsError('ANSWER_STALE', 'heard before the question ended');
      if (run.origin.turn && req.turn_id === run.origin.turn) throw new HandsError('ANSWER_STALE', 'same turn as the request');
      if (req.utterance_words !== undefined && req.utterance_words > VOICE_ANSWER_MAX_WORDS) throw new HandsError('ANSWER_STALE', 'answer too long');
      if (conn === LIVE_CONN && !(Number.isInteger(req.utterance_words) && req.utterance_words >= 1)) throw new HandsError('ANSWER_STALE', 'no transcript of the answer');
      if (await run.browser?.mediaPlaying?.().catch(() => true)) throw new HandsError('MEDIA_PLAYING', 'the page is playing audio');
      if (run.confirm !== c) throw new HandsError('NO_PENDING_PROMPT', 'card closed');
      by = 'voice';
    } else if (req.by === 'cli') {
      if (!this.d.dev || s.mode !== 'dry_run' || run.mode !== 'dry_run') throw new HandsError('NOT_ALLOWED', 'cli answers are dev only');
      await this.#requirePeer(conn, 'cli');
      if (run.confirm !== c) throw new HandsError('NO_PENDING_PROMPT', 'card closed');
      by = 'cli';
    } else {
      throw new HandsError('NOT_OVERLAY', 'only the overlay answers by touch');
    }
    this.#resolveConfirm(run, req.allow === true, by);
    return { id: c.id, allow: req.allow === true, by };
  }

  /**
   * Add an instruction to the running task (WAVE3 §1.6, the `typed-goal` extension point). Who:
   * the overlay (`touch`, or `typed` from its text field), Hub (`typed`), Voice (`voice`) and the
   * CLI (`cli`), each checked by its peer. An open card or question is answered no (denying never
   * needs a touch), and the brain reads the instruction at its next turn.
   * A paused run resumes only for the overlay or Voice, the same as `resume` (final judge F4): a
   * Hub or CLI instruction waits in the queue until someone at the screen resumes (`paused:true`
   * in the reply). The overlay is refused while input is in flight, like answer, pause and resume.
   * @returns {{pending:number, n:number, paused?:true}}
   */
  async steer(conn, req) {
    const run = this.#current(req.run);
    let by;
    const fromUi = !!conn && conn === this.uiConn;
    if (fromUi) {
      by = req.by === 'typed' ? 'typed' : 'touch';
      if (this.#inputGuard(run)) throw new HandsError('NOT_ALLOWED', 'input in flight');
    } else if (conn === LISTEN_CONN || conn === LIVE_CONN) {
      // the engine's push-to-talk (engine.mjs voiceDeliver) or Hands Live: the person at the screen spoke
      by = 'voice';
    } else if (req.by === 'voice') {
      await this.#requirePeer(conn, 'voice');
      by = 'voice';
    } else if (req.by === 'typed') {
      await this.#requirePeer(conn, 'hub');
      // connections v1 (H6): a run with the owner's accounts takes Hub's instructions only from
      // Hub's own shell (hands.py steer sends `owner` only then), never from an agent running the helper
      if (run.ownerAccounts === true && req.owner !== true) throw new HandsError('NOT_ALLOWED', 'this task uses your accounts: steer it from Hub or the overlay');
      by = 'typed';
    } else {
      await this.#requirePeer(conn, 'cli');
      // H6: the CLI is any program on this machine (another agent too): never into an accounts run
      if (run.ownerAccounts === true) throw new HandsError('NOT_ALLOWED', 'this task uses your accounts: steer it from Hub or the overlay');
      by = 'cli';
    }
    if (run.finished || this.run !== run) throw new HandsError('NO_RUN', 'no such run');
    const r = run.steer.push({ text: req.text, by });
    if (!r.ok) throw new HandsError(r.code === 'STEER_FULL' ? 'STEER_FULL' : 'INVALID_REQUEST', 'instructions are already waiting');
    run.steered = true;
    if (run.confirm) this.#resolveConfirm(run, false, 'steer');
    if (run.question) this.#resolveQuestion(run, null, 'steer');
    if (run.pause && (fromUi || by === 'voice')) {
      run.browser?.activity?.({ presence: fromUi });
      this.#resume(run);
    }
    const { type, run: _r, ...ev } = steeredEvent(run.id, { by, n: r.n, text: req.text });
    this.#event(run, { type, ...ev });
    this.#setUi({ steer: { pending: run.steer.pending() } });
    return { pending: run.steer.pending(), n: r.n, ...(run.pause ? { paused: true } : {}) };
  }

  /**
   * Hands Live's ask_brain (WIRING.md 3, review finding 1): the screenshot of the current run, for
   * the voice to have described. null: no run at all (live may capture the desktop) or no pixels
   * yet; {blocked:true}: the run is tainted or touched the ERP (the answerShare rule), so neither its
   * screenshot nor a fresh capture of that screen may be described.
   * @returns {{dataUrl:string}|{blocked:true}|null}
   */
  latestShot() {
    const run = this.run;
    if (!run) return null;
    if (run.tainted || run.erpTouched) return { blocked: true };
    const img = run.lastSnap?.wide?.image;
    return img?.data ? { dataUrl: `data:${img.mime};base64,${img.data}` } : null;
  }

  /** Pause (§3.1): anyone may pause. A card already waiting is left as it is. */
  pause(conn, req) {
    const run = this.#current(req.run);
    if (run.confirm || run.question) return { state: 'waiting' };
    if (conn && conn === this.uiConn && this.#inputGuard(run)) throw new HandsError('NOT_ALLOWED', 'input in flight');
    if (conn && conn === this.uiConn) run.browser?.activity?.({ presence: true });
    this.#pause(run, this.#by(conn, req));
    return { state: 'paused' };
  }

  /**
   * R2#12 (§3.1, §8.3): a request that says `by:"voice"` or `by:"cli"` must come
   * from that program (server/peers.mjs); else NOT_ALLOWED.
   */
  async #requirePeer(conn, role) {
    let peer = null;
    try {
      peer = this.d.peerOf ? await this.d.peerOf(conn) : null;
    } catch { /* unknown peer */ }
    if (!this.d.peerIs || this.d.peerIs(peer, role) !== true) throw new HandsError('NOT_ALLOWED', `not ${PEER_NAMES[role] ?? role}`);
  }

  /** Resume: only the overlay or Voice. */
  async resume(conn, req) {
    const run = this.#current(req.run);
    if (conn !== this.uiConn && req.by !== 'voice') throw new HandsError('NOT_ALLOWED', 'only the overlay or Voice may resume');
    if (conn !== this.uiConn && conn !== LIVE_CONN) await this.#requirePeer(conn, 'voice');
    if (!run.pause) return { state: run.state };
    if (conn === this.uiConn && this.#inputGuard(run)) throw new HandsError('NOT_ALLOWED', 'input in flight');
    run.browser?.activity?.({ presence: conn === this.uiConn });
    this.#resume(run);
    return { state: 'working' };
  }

  /** Stop the run (§3.1): anyone may stop. */
  stop(conn, req) {
    const run = this.#current(req.run);
    this.#stop(run, this.#by(conn, req));
    return { stopping: true };
  }

  /**
   * Hub kill (§3.1): abort, release input, clear the overlay. New runs are
   * refused until `reload` (Hub writes the kill-switch flag first anyway).
   */
  kill(conn, req = {}) {
    this.killed = true;
    const run = this.run;
    if (run) this.#stop(run, 'hub');
    this.#clearUi();
    this.#statusUpdate();
    return { stopped: !!run, reason: safeText(req.reason ?? 'hub', 40) };
  }

  /**
   * The overlay's `ui {reserved}` notice (§3.4): only its own connection, and
   * only the rects (validated in protocol.mjs). 2026-12-28: also `voice`, the Voice orb's areas
   * (null withdraws them), kept with the time they came.
   */
  uiNotice(conn, req = {}) {
    if (!conn || conn !== this.uiConn) throw new HandsError('NOT_OVERLAY', 'overlay only');
    if (Array.isArray(req.reserved)) this.overlay = { ...this.overlay, reserved: req.reserved };
    if (req.voice !== undefined) this.overlay = { ...this.overlay, voice: req.voice ? { ...req.voice, at: this.clock.now() } : null };
    return {};
  }

  /**
   * The Voice orb's areas for a run's press check and fallback capture (modes.mjs voiceLayerRects):
   * only for a desktop run (a kiosk keeps the whole Voice layer covering, as before) and only while
   * the report is at most VOICE_AREAS_MAX_AGE_MS old (the overlay repeats it every second while the
   * orb reports). Else null: the whole layer covers.
   * @param {string} profile the run's profile
   */
  voiceAreasFor(profile) {
    const v = this.overlay.voice;
    if (profile !== 'desktop' || !v) return null;
    const age = this.clock.now() - v.at;
    return age >= 0 && age <= VOICE_AREAS_MAX_AGE_MS ? v : null;
  }

  /** True while the run's input is injecting or within INJECT_GUARD_MS of it (WAVE1 §3.3). */
  #inputGuard(run) {
    try {
      return run?.browser?.inputGuard?.(this.clock.now()) === true;
    } catch {
      return true;
    }
  }

  /**
   * Hub's `access {mode}` (WAVE1 §1.2; the engine checked the Hub peer). A narrower mode stops
   * the run now; a wider one applies from the next run.
   * @param {{mode:string}} req
   * @param {{staff?:boolean}} [o]
   */
  setAccess(req, { staff = false, presenterOn = false } = {}) {
    if (!this.d.access) throw new HandsError('NOT_ALLOWED', 'access modes are not available');
    if (this.d.presets) {
      // wave 2 (WAVE2 §1.2): `access {mode}` is an alias for the built-in preset with that access mode.
      const p = builtinForAccess(req.mode, wideSettings(this.d.loadSettings().settings).profile);
      if (!p) throw new HandsError('NOT_ALLOWED', 'above_max');
      const prev = this.d.access.get().mode;
      const r = this.setPreset({ id: p.id, unlocked: req.unlocked !== false }, { staff, presenterOn });
      return { mode: this.d.access.get().mode, prev, narrowed: r.narrowed };
    }
    const r = this.d.access.set(req.mode, { by: 'hub', staff });
    if (!r.ok) throw new HandsError(r.error === 'needs_staff' ? 'BRAIN_NOT_ALLOWED' : 'NOT_ALLOWED', r.error);
    this.accessChanged();
    this.#statusUpdate();
    return { mode: r.mode, prev: r.prev, narrowed: r.narrowed };
  }

  /**
   * Hub's `preset {id}` (WAVE2 §1.2; the engine checked the Hub peer). Narrowing works with the Hands
   * page locked, widening needs it unlocked; a narrowing switch stops the run. One activity line.
   * @param {{id:string, unlocked?:boolean}} req
   * @param {{staff?:boolean, presenterOn?:boolean}} [o]
   */
  setPreset(req, { staff = false, presenterOn = false } = {}) {
    const ps = this.d.presets;
    if (!ps) throw new HandsError('NOT_ALLOWED', 'presets are not available');
    const r = ps.set(req.id, { by: 'hub', staff, unlocked: req.unlocked === true, presenterOn });
    if (!r.ok) throw new HandsError(PRESET_ERROR[r.error] ?? 'NOT_ALLOWED', safeText(r.error, 40), { reason: safeText(r.error, 40) });
    this.#activity(presetLine({ from: r.prev, to: req.id, by: 'hub', staff, at: new Date(this.clock.now()).toISOString() }));
    const run = this.run;
    // A run keeps the preset it started under, so it goes on only when the new preset allows its
    // Hands mode and reaches at least as far on every other dimension (review wave 2 #9): a
    // narrowing switch, or one to a preset that is neither wider nor narrower (other sites, other
    // apps), stops it.
    const now = this.#preset();
    const covered = run?.preset && now && isNarrowerOrEqual({ ...run.preset, handsModes: [run.mode] }, now);
    if (run && (r.narrowed || (run.preset && !covered))) this.#stop(run, 'hub');
    this.accessChanged();
    return { id: req.id, prev: r.prev, narrowed: r.narrowed };
  }

  /** The current preset, resolved for this device (null without presets: wave-1 engines and tests). */
  #preset() {
    try {
      return this.d.presets?.current?.() ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The audience this run's brain, risk context and outside tools use now: the router's, narrowed by
   * the preset's brains (WAVE2 §1.1 presetBrainSlot). Read live, so a staff session that ends mid-run
   * narrows the run at once.
   */
  #audience(run) {
    let audience = 'public';
    try {
      const a = this.d.router.state().audience;
      audience = a === 'staff' || a === 'owner' ? a : 'public';
    } catch { /* public */ }
    return run?.preset ? presetBrainSlot(run.preset, { audience, staff: audience === 'staff' }) : audience;
  }

  #staffNow() {
    try {
      return this.d.router.state().audience === 'staff';
    } catch {
      return false;
    }
  }

  #activity(line) {
    try {
      (this.d.appendActivity ?? ((e) => defaultAppendActivity(e, { env: this.d.env })))(line);
    } catch (e) {
      this.d.log?.info?.('activity write failed', { error: e });
    }
  }

  /** `ui.access` (WAVE1 §1.4, WAVE2 §6): the access words, the app, and the preset's chip label. */
  #accessUi(run, app = null) {
    const out = { mode: run.accessMode, app };
    const label = run.preset ? presetUi(run.preset).label : '';
    if (label && Array.from(label).length <= PRESET_LABEL_MAX) out.presetLabel = label;
    return out;
  }

  /** The access mode may have narrowed (Hub, staff end, settings): stop a run that is now wider. */
  accessChanged() {
    const run = this.run;
    const now = this.d.access?.get().mode;
    if (run && now && isWider(run.accessMode, now)) this.#stop(run, 'hub');
    // wave 2: a staff preset ended under the run (staff Done, idle, 4 h): the run stops too.
    if (run && run.preset?.staff && this.#preset()?.id !== run.preset.id) this.#stop(run, 'hub');
    // review wave 2 #1: a run staff started ends with the staff session, whatever its preset. Its
    // outside tools (staff-only servers, the operator's connectors) close now, so no bridge keeps
    // the operator's sign-in and no later tap approves a step on the operator's account.
    if (run && run.staff && !this.#staffNow()) {
      this.#stop(run, 'hub');
      Promise.resolve(run.mcp?.close?.()).catch(() => {});
    }
    this.#statusUpdate();
  }

  /**
   * A connector was signed out (Hub Disconnect, staff Done): stop its bridge in the running run
   * now, and never start it again there (WAVE2 §4.2, review wave 2 #2). Returns the ids stopped.
   * @param {string} id  the connector's server or catalog id
   */
  async killConnector(id) {
    const run = this.run;
    if (!run?.mcp?.stopServer) return [];
    try {
      return await run.mcp.stopServer(id);
    } catch {
      return [];
    }
  }

  /** Clear a kill (Hub `reload`). */
  reload() {
    this.killed = false;
    this.#statusUpdate();
  }

  /**
   * Subscribe (§3.1). `ui:true` is the overlay role: first one wins while it is
   * connected, and the peer must be the quickshell binary.
   */
  async subscribe(conn, req) {
    if (req.ui) {
      if (this.uiConn && this.uiConn !== conn && !this.uiConn.closed) throw new HandsError('UI_TAKEN', 'the overlay role is taken');
      const peer = await (this.d.peerOf ? this.d.peerOf(conn) : null);
      if (!peer || !this.overlayExes.includes(peer.exe)) throw new HandsError('NOT_OVERLAY', 'not the overlay');
      if (this.uiConn && this.uiConn !== conn && !this.uiConn.closed) throw new HandsError('UI_TAKEN', 'the overlay role is taken');
      this.uiConn = conn;
      this.overlay = overlayDefaults();
      if (req.hello) {
        const h = req.hello;
        this.overlay = {
          ...overlayDefaults(),
          hello: true,
          glideMs: h.glide_ms ?? DEFAULT_GLIDE_MS,
          reserved: h.reserved ?? [],
          screen: h.screen ?? null,
          reducedMotion: h.reduced_motion === true,
        };
      }
      conn.keep();
      conn.onClose(() => {
        if (this.uiConn === conn) {
          this.uiConn = null;
          this.overlay = overlayDefaults();
        }
      });
      // after the reply: the overlay gets the current state straight away
      setImmediate(() => this.#sendUi());
      return { ui: true, seq: this.ui.seq };
    }
    conn.keep();
    if (req.run === '*') {
      this.allSubs.add(conn);
      conn.onClose(() => this.allSubs.delete(conn));
      return { run: this.run?.id ?? null };
    }
    const done = this.lastRun;
    if (done && done.id === req.run && (!this.run || this.run.id !== req.run) && this.clock.now() - done.at <= FINISHED_REPLAY_MS) {
      // The run already ended (an instant command, a fast refusal): replay its events, then close.
      setImmediate(() => {
        for (const m of done.backlog) conn.send(m);
        conn.close();
      });
      return { run: done.id };
    }
    const run = this.#current(req.run);
    run.subs.add(conn);
    conn.onClose(() => run.subs.delete(conn));
    const backlog = [...run.backlog];
    setImmediate(() => {
      for (const m of backlog) conn.send(m);
    });
    return { run: run.id };
  }

  /** Engine status (§4.2) fields owned by runs. */
  statusFields() {
    const run = this.run;
    const s = this.d.loadSettings();
    let state = 'idle';
    if (s.error) state = 'error';
    else if (this.killed || s.settings.killSwitch?.engaged) state = 'killed';
    else if (!s.enabled) state = 'disabled';
    if (run) state = run.pause ? 'paused' : run.confirm || run.question || run.awaitingTouch ? 'waiting' : 'working';
    const preset = this.d.presets ? this.#preset() : null;
    return {
      state,
      access: this.d.access ? { mode: this.d.access.get().mode, profile: wideSettings(s.settings).profile, ...(this.d.presets ? { preset: presetUi(preset) } : {}) } : undefined,
      settingsRevision: s.revision,
      settingsError: s.error,
      run: run ? {
        id: run.id, source: run.source, mode: run.mode, step: run.step,
        awaiting: run.confirm ? 'confirm' : run.question ? 'question' : run.awaitingTouch ? 'touch' : null,
        summary: run.lastCategory ? CATEGORY_LABELS[run.lastCategory] ?? null : null,
        ...(run.preset ? { preset: run.preset.id } : {}),
        ...(run.replay ? { memory: (({ replayed, healed }) => ({ replayed, healed }))(run.replay.stats()) } : {}),
        ...(run.brainFallback ? { brain: { ...run.brainFallback, fallback: true } } : {}),
      } : null,
    };
  }

  /** Stop any run and wait for it to end (engine shutdown). */
  async shutdown() {
    if (this.run) this.#stop(this.run, 'hub');
    await this.running?.catch(() => {});
    this.#stopHeartbeat();
    if (this.idleTimer) this.t.clearTimeout(this.idleTimer);
  }

  // ------------------------------------------------------------ the run

  async #execute(run, goal) {
    let result;
    let watcher = null;
    let provider = null;
    this.#event(run, { type: 'accepted', mode: run.mode });
    this.#setUi({ run: run.id, mode: run.mode, phase: 'working', step: null, cursor: null, target: null, card: null, result: null, answered: null, actingAs: null,
      access: this.#accessUi(run), shot: false, catcher: null, replay: null, steer: null });
    this.d.status?.runActive(true);
    this.#statusUpdate();
    const cap = this.t.setTimeout(() => this.#stop(run, 'cap'), RUN_HARD_CAP_S * 1000);
    cap?.unref?.();
    run.timers.push(cap);
    run.capTimer = cap;
    try {
      watcher = this.d.watchRun?.((ev) => this.#onWatch(run, ev)) ?? null;
      run.browser = await (this.d.openTarget ?? this.d.openBrowser)({
        run: run.id, mode: run.mode,
        // Open mode: the Hands browser's netgate and tab follower take any public site (engine.mjs)
        anySite: presetOpen(run.preset),
        // 2026-12-25 (owner: desktop is full control): a desktop Open Guide run may open a site
        ...(guideNav(run) ? { guideNav: true } : {}),
        // review of 3dbddb7 #2: a desktop Open run naming a site starts in the Hands browser
        ...(webStart(run, goal) ? { webGoal: true } : {}),
        // wave 1: the access mode decides which window (WAVE1 §1); the desktop route reports the person's mouse
        // O2 review #2: `open` keeps an Open run off the kiosk app (modes.mjs outsideReason)
        access: { mode: run.accessMode, profile: run.profile, open: presetOpen(run.preset) },
        onPersonMoved: () => {
          if (!run.confirm && !run.question) this.#pause(run, 'touch');
        },
        setShot: (on) => {
          if (this.run === run) this.#setUi({ shot: on === true });
        },
        cardOpen: () => !!(run.confirm || run.question || run.pause),
        overlayRects: () => this.overlay.reserved,
        // 2026-12-28: the Voice orb's own rects, so its full-screen layer does not cover every window
        voiceAreas: () => this.voiceAreasFor(run.profile),
        // review #6: a window's title reaches the brain only once its app is allowed
        granted: (t) => this.#hasGrant(t),
        // wave 2 (WAVE2 §1.1): the preset's workspaces and apps narrow the windows Hands may use
        allowTarget: run.preset ? (t) => presetAllowsTarget(t, run.preset) : undefined,
        onEnd: (code, reason) => this.#force(run, code, reason),
        onTouch: () => this.#onTouch(run),
        // only the visitor-idle reset signs the ERP out (§8.7), not a pause timeout. wave 3 §2.3: no
        // idle stop on a desktop (the hard cap and the card timeout still apply).
        onIdle: idleStopMs({ profile: run.profile }) === null ? undefined : () => this.#stop(run, 'idle', { erpReset: true }),
        taint: () => ({ tainted: run.tainted, origin: run.taintOrigin ?? run.pinnedOrigin }),
        onDialog: () => this.#event(run, { type: 'blocked', say: DIALOG_SAY, category: 'standardInput' }),
      });
      if (run.ac.signal.aborted) throw new HandsError('INTERNAL', 'ended');
      // wave 3 §3.5: a split brain stays off unless the run is known not to start on the ERP
      provider = await this.d.router.providerForRun({ slot: run.audience, erpTarget: this.#startsOnErp(run) });
      this.#trace((t) => t.event(run.id, 'brain', { name: provider?.name, model: provider?.model }));
      if (run.ac.signal.aborted) throw new HandsError('INTERNAL', 'ended');
      // review 2026-12-27: the row of the brain that started this run, kept for the whole run, so
      // switching settings.provider mid-run never changes the tier the running brain is judged by
      run.brainRow = provider?.row ?? this.d.router.runSettings?.({ slot: run.audience }) ?? providerFor(this.d.loadSettings().settings, run.audience) ?? null;
      this.#noteFallback(run, provider);
      await this.#wideSetup(run, provider);
      if (run.ac.signal.aborted) throw new HandsError('INTERNAL', 'ended');
      const brain = this.#memorySetup(run, goal, provider);
      // wave 3 §4.3 (O1 note): a full-screen orb glides to the side once status.json says working
      // (300 ms move + one 250 ms poll); the first screenshot or input waits for it.
      const settle = Number(this.d.orbSettleMs?.() ?? 0);
      if (settle > 0) await this.#sleep(run, Math.min(settle, 2000));
      if (run.ac.signal.aborted) throw new HandsError('INTERNAL', 'ended');
      this.#trace((t) => t.event(run.id, 'setup.done', { route: run.browser?.route }));
      result = await this.runLoop({ goal, mode: run.mode, deps: this.#loopDeps(run, brain) });
    } catch (e) {
      const code = codeOf(e) ?? 'INTERNAL';
      result = { ok: false, code, reason: typeof e?.reason === 'string' ? e.reason : typeof e?.error === 'string' || typeof e?.error === 'number' ? String(e.error) : undefined, say: sayFor(code) };
      // the abort sentinel (HandsError INTERNAL 'ended') is not a failure: run.end says why it ended
      if (code === 'INTERNAL' && !run.end) this.d.log?.info?.('run failed', { run: run.id, error: e });
    } finally {
      for (const t of run.timers.splice(0)) this.t.clearTimeout(t);
      this.#clearPrompts(run);
      try {
        watcher?.close();
      } catch { /* already closed */ }
      try {
        // wave 3 §3.1: the brain's last rate-limit reading (Groq), for status and Hub
        const lim = typeof provider?.limits === 'function' ? provider.limits() : null;
        if (lim && typeof lim === 'object') this.lastLimits = { name: provider.name, model: provider.model ?? '', ...lim };
      } catch { /* status only */ }
      try {
        await provider?.close();
      } catch { /* best effort */ }
      try {
        await run.mcp?.close();
      } catch { /* best effort */ }
      try {
        run.kb?.close();
      } catch { /* best effort */ }
      try {
        // §8.7: an idle reset signs the ERP tab out if this run worked on it (Do only).
        await run.browser?.close({ erpReset: run.end?.erpReset === true && run.erpTouched && run.mode === 'do' });
      } catch { /* best effort */ }
    }
    this.#finish(run, result);
  }

  /**
   * Owner 2026-12-26: the owner's subscription brain could not take this run (router.mjs
   * FALLBACK_REASONS) and the backup brain does. The run's gates judge the backup's row from now
   * on, and a `state` event (and status run.brain) says which brain and why.
   */
  #noteFallback(run, provider) {
    const fb = provider?.fallback;
    if (!fb || typeof fb !== 'object') return;
    run.brainRow = provider.row ?? null;
    run.brainFallback = { from: safeText(fb.from, 20), to: safeText(fb.to, 20), model: safeText(fb.model ?? '', 128), reason: safeText(fb.reason, 30) };
    this.#event(run, { type: 'state', state: 'working', brain: { ...run.brainFallback, fallback: true }, say: FALLBACK_SAY });
    this.#statusUpdate();
  }

  /**
   * The settings row of the brain this run uses: the one recorded when its provider was made (the
   * fallback's when it fell back); live settings only before a provider exists.
   */
  #brainRow(run, settings) {
    if (run.brainRow !== undefined) return run.brainRow;
    return this.d.router.runSettings?.({ slot: run.audience }) ?? providerFor(settings, run.audience);
  }

  /** Wave 1 run setup (WAVE1 §2.4, §4.6, §5): vision caps, budgets, knowledge, outside tools, hints, ui. */
  async #wideSetup(run, provider) {
    const s = this.d.loadSettings().settings;
    const w = wideSettings(s);
    const b = run.browser;
    if (w.perception.images && typeof provider.visionCaps === 'function') {
      try {
        await provider.visionCaps();
      } catch { /* caps stay unknown: no images */ }
    }
    run.caps = PROVIDER_INFO[provider.name]?.billing === 'subscription' ? { images: w.perception.subscriptionImages } : provider.caps ?? { images: false };
    // review #15: a kiosk in Browser only keeps the DOM budgets (25 steps / 60k / 600 s), images or not.
    const kioskBrowser = run.profile !== 'desktop' && run.accessMode === 'browser' && b.route !== 'desktop';
    const route = b.route === 'desktop' ? 'desktop' : !kioskBrowser && this.#imagesOk(run).ok ? 'pixels' : 'dom';
    run.budgets = budgetsFor({ profile: run.profile, route, settings: s });
    if (run.budgets.hardCapS !== RUN_HARD_CAP_S) {
      this.t.clearTimeout(run.capTimer);
      const cap = this.t.setTimeout(() => this.#stop(run, 'cap'), run.budgets.hardCapS * 1000);
      cap?.unref?.();
      run.timers.push(cap);
    }
    if (w.knowledge.enabled && this.d.knowledge) {
      try {
        run.kb = this.d.knowledge.open() ?? null;
      } catch {
        run.kb = null;
      }
      // 2026-12-26: a desktop with no index yet starts one in the background, for the next run
      if (!run.kb && run.profile === 'desktop') {
        try {
          this.d.knowledge.ensure?.();
        } catch { /* lookup stays off */ }
      }
    }
    // 2026-12-26 (owner): the person's preferences reach the brain's first prompt, before it picks an app
    run.preferences = [];
    // 2026-12-26 review: only rules the person accepted; a suggestion from Hands never reaches a prompt
    if (run.profile === 'desktop' && this.d.preferences) {
      try {
        run.preferences = (this.d.preferences.list() ?? []).filter((r) => r && r.status !== 'suggested');
      } catch { /* none */ }
    }
    // wave 2 (WAVE2 §1.1, §3.3): business rules for this run, reloaded when a policy file changed
    if (w.policies.enabled && this.d.policies) {
      try {
        run.policies = this.d.policies.forRun() ?? null;
      } catch {
        run.policies = null;
      }
    }
    // the preset's outside tools: `off` none, `staff` only in a staff session, `on` as the settings say
    const mcpOk = !run.preset || run.preset.mcp === 'on' || (run.preset.mcp === 'staff' && run.staff);
    if (run.mode !== 'guide' && this.d.mcp && mcpOk) {
      try {
        run.mcp = this.d.mcp({ audience: run.audience, profile: run.profile, settings: s, owner: run.ownerAccounts === true }) ?? null;
        await run.mcp?.start();
      } catch (e) {
        this.d.log?.info?.('mcp start failed', { error: e });
      }
    }
    const t = b.target ?? null;
    if (t && this.d.hints) {
      try {
        run.appHints = this.d.hints(t)?.hints || undefined;
      } catch { /* no hints */ }
    }
    this.#setUi({ access: this.#accessUi(run, t ? safeText(t.label, 40) || null : null), catcher: b.route === 'desktop' ? false : null });
  }

  /**
   * Saved steps (WAVE2 §2): in a Do run whose preset allows it, a saved procedure for this request in
   * this app drives the run as a brain (the loop, risk gate and every Allow card stay the same), and
   * the run is recorded for review. Returns the brain the loop uses.
   */
  #memorySetup(run, goal, provider) {
    const store = this.d.memory;
    const m = memoryOf(this.d.loadSettings().settings);
    const level = run.preset ? run.preset.memory : 'record';
    if (!store || run.mode !== 'do' || !m.enabled || level === 'off') return provider;
    const b = run.browser;
    const appId = typeof b?.target?.appId === 'string' && b.target.appId ? b.target.appId : null;
    if (!appId) return provider;
    if (level === 'record') {
      try {
        run.recorder = createRecorder({ appId, request: goal, route: b.route === 'desktop' ? 'desktop' : 'dom', clock: this.clock });
      } catch {
        run.recorder = null;
      }
    }
    let hit = null;
    try {
      hit = store.find(appId, goal);
    } catch {
      hit = null;
    }
    // connections v1: steps that called a Maslow Connect tool are never replayed
    if (hit && (hit.procedure?.steps ?? []).some((st) => st?.kind === 'tool' && isConnectName(st.args?.tool))) hit = null;
    if (!hit) return provider;
    run.replayId = hit.procedure.id;
    run.replay = createReplayBrain({
      procedure: hit.procedure, params: hit.params, fallback: provider,
      lastSnapshot: () => run.lastSnap,
      onEvent: (e) => {
        if (this.run !== run) return;
        this.#setUi({ replay: e.type === 'handover' ? null : { n: e.n, of: e.of } });
        this.#statusUpdate();
      },
    });
    return run.replay;
  }

  /** Run end: keep the recorded procedure for review (or save it, review `self`) and count the replay. */
  #memoryFinish(run, outcome) {
    const store = this.d.memory;
    if (!store) return;
    try {
      // wave 3 §1.6: a steered run is not recorded (its steps follow two requests, not the goal)
      const p = run.steered || run.connectUsed ? null : run.recorder?.finish({ ok: outcome === 'done', code: null, mode: run.mode }) ?? null;
      // A run the saved steps drove start to end taught nothing new; a healed one goes back to review.
      const st = run.replay?.stats();
      const plainReplay = !!st && st.healed === 0 && !st.handedOver;
      if (p && !plainReplay) {
        if (run.replay?.stats().healed > 0) p.heals = 1;
        const sum = store.addPending(p);
        if (memoryOf(this.d.loadSettings().settings).review === 'self' && sum && !sum.unchanged && sum.id) store.save(sum.id);
      }
    } catch (e) {
      this.d.log?.info?.('memory record failed', { error: e });
    }
    try {
      if (run.replayId) store.touch(run.replayId, { ok: outcome === 'done', healed: (run.replay?.stats().healed ?? 0) > 0 });
    } catch { /* best effort */ }
  }

  /**
   * Outermost wins (WAVE2 §3.3, §1.1): after the built-in assess, the business rules, then the preset.
   * Both only raise. A Guide highlight takes only a rule's block (it never shows a card).
   */
  #raise(run, action, snapshot, a, ctx, extra) {
    let out = a;
    if (run.policies) {
      try {
        const i = ['click', 'type', 'highlight'].includes(action.kind) ? action.i : Number.isSafeInteger(action.link) ? action.link : undefined;
        const facts = factsFor(action, {
          ...ctx, assessment: a, snapshot, element: i === undefined ? null : elementAt(snapshot, i),
          label: extra?.label ?? ctx.label ?? null, focusedLabel: snapshot?.focusedLabel ?? null,
          preset: run.preset ?? null, accessMode: run.accessMode, profile: run.profile, clock: this.clock,
          audience: this.#audience(run), mcpTool: action.kind === 'tool' ? run.mcp?.resolve?.(action.name) ?? undefined : undefined,
        });
        const v = policyEvaluate(facts, run.policies);
        if (action.kind !== 'highlight' || v?.level === 'block') out = applyPolicy(out, v, { cardFor });
      } catch {
        // a rule engine fault fails safe: a non-read step asks
        if (out.level === 'auto' && action.kind !== 'highlight' && !['look', 'lookup', 'erp_read'].includes(action.kind)) {
          out = { ...out, level: 'confirm', confirmBy: 'touch_only', card: out.card ?? cardFor(out.category) };
        }
      }
    }
    if (run.preset) out = presetRaise(out, run.preset, { staff: this.#staffNow() });
    return out;
  }

  /**
   * May this run's brain see a screenshot now? (WAVE1 §2.4: perception.images AND imagesAllowed.)
   * `erpTarget` (review #4): the pinned window or the last page is the ERP; the openers refuse ERP
   * captures themselves too.
   */
  #imagesOk(run, { snapshot = null } = {}) {
    const s = this.d.loadSettings().settings;
    if (!wideSettings(s).perception.images) return { ok: false, reason: 'images_off' };
    const audience = this.#audience(run);
    const brainRow = this.#brainRow(run, s);
    const b = run.browser;
    let erpTarget = false;
    try {
      const info = b?.riskInfo?.(snapshot) ?? {};
      erpTarget = info.appRules?.erp === true
        || (b?.route === 'desktop' && !!b.target && isErpTarget(b.target, effectiveAccess(s?.access, run.profile), { erpHosts: info.erpHosts ?? [] }));
    } catch {
      erpTarget = false;
    }
    return imagesAllowed({ brainRow, providerCaps: run.caps ?? { images: false }, audience, tainted: run.tainted, erpTarget });
  }

  /** Is the app grant held for this target? (WAVE1 §4.1; the demo Chrome in `browser` mode needs none.) */
  /** Whether the run starts on the ERP, for the split brain (fails closed: unknown is true). */
  #startsOnErp(run) {
    const b = run.browser;
    try {
      const info = b?.riskInfo?.(null);
      if (!info) return true;
      if (b.route === 'desktop') {
        if (!b.target) return true;
        const s = this.d.loadSettings().settings;
        return isErpTarget(b.target, effectiveAccess(s?.access, run.profile), { erpHosts: info.erpHosts ?? [] });
      }
      return info.appRules?.erp === true;
    } catch {
      return true;
    }
  }

  #hasGrant(t, origin) {
    if (!t) return false;
    const run = this.run;
    if (t.route === 'cdp' && run?.accessMode === 'browser') return true;
    // Open mode (decisions.md 2026-12-23 12:35): no first-use app card; the access mode, the floor
    // deny lists and every step's own card still apply (an ERP window is never driven by pixels)
    if (presetOpen(run?.preset)) return true;
    return this.d.grants?.has(appIdOf(t, { origin: t.route === 'cdp' ? origin : undefined })) === true;
  }

  /**
   * review #6: before anything of a desktop window goes to a brain (its AT-SPI text, a screenshot),
   * its app must be allowed by a real tap: "Let Hands use <app>?". A refusal ends the run.
   */
  async #grantBeforeRead(run) {
    const b = run.browser;
    if (b?.route !== 'desktop' || !b.target || !this.d.grants) return;
    const t = b.target;
    if (this.#hasGrant(t)) return;
    const s = this.d.loadSettings().settings;
    if (s?.policy?.appAccess === 'block') {
      run.appRefused = 'policy';
      throw new HandsError('NOT_ALLOWED', 'app access blocked by policy', { reason: 'app_access' });
    }
    // wave 2: the preset decides who may approve (none; staff only without a staff session)
    const gate = run.preset ? presetRaise({ level: 'confirm', category: 'appAccess' }, run.preset, { staff: this.#staffNow() }) : null;
    if (gate?.level === 'block') {
      run.appRefused = 'policy';
      throw new HandsError('NOT_ALLOWED', 'app access needs approval this preset does not allow', { reason: gate.reason });
    }
    let label = t.label;
    try {
      label = this.d.hints?.(t)?.label || t.label;
    } catch { /* the target's own label */ }
    const allowed = await this.#confirm(run, {
      level: 'confirm', category: 'appAccess', reason: 'app_grant', needsGrant: true, confirmBy: 'touch_only', permit: null,
      card: grantCard(t, label),
    });
    if (run.ac.signal.aborted) throw new HandsError('INTERNAL', 'ended');
    if (!allowed || run.lastAnswerBy !== 'touch') {
      run.appRefused = 'touch';
      throw new HandsError('NOT_ALLOWED', 'the person did not allow this app', { reason: 'app_not_allowed' });
    }
    this.d.grants.grant(appIdOf(t), { by: 'touch' });
  }

  /** The access mode narrowed under the run (Hub, staff end, settings): stop it. */
  #checkAccess(run) {
    const now = this.d.access?.get().mode;
    if (now && isWider(run.accessMode, now)) {
      this.#stop(run, 'hub');
      throw new HandsError('NOT_IN_MODE', 'access mode narrowed');
    }
  }

  /** One activity line per desktop or pixel step (WAVE1 §4.9); never typed text, images or tool results. */
  #auditStep(run, action, assessment, label, by = null, net = null) {
    try {
      const target = run.browser?.target ?? null;
      const line = desktopStepLine({
        run: run.id, n: run.step, route: run.browser?.route === 'desktop' ? 'desktop' : 'cdp', target, action, assessment,
        labelSource: label?.source ?? assessment?.labelSource ?? 'none',
        by: by ?? (run.lastAnswerBy && assessment?.level === 'confirm' ? run.lastAnswerBy : 'auto'),
        profile: run.profile,
      });
      // wave 3 §2.1: the act window's network tally (counts only)
      if (net && typeof net === 'object') line.net = net;
      (this.d.appendAudit ?? ((e) => defaultAppendStep(e, { env: this.d.env })))(line);
    } catch (e) {
      this.d.log?.info?.('audit write failed', { error: e });
    }
  }

  /** One activity line per run_command / launch_app (access/audit hostStepLine): never the output. */
  #auditHost(run, action, result, assessment = { level: 'auto' }) {
    try {
      const line = hostStepLine({ run: run.id, n: run.step, action, result, assessment });
      (this.d.appendAudit ?? ((e) => defaultAppendStep(e, { env: this.d.env })))(line);
    } catch (e) {
      this.d.log?.info?.('audit write failed', { error: e });
    }
  }

  /** One audit line per preference Hands suggested (2026-12-26): the rule's words, capped; never page text. */
  #auditPreference(run, rule, replaced) {
    try {
      const line = { run: run.id, n: Number.isSafeInteger(run.step) ? run.step : null, route: 'host', kind: 'remember_preference',
        id: rule.id, when: safeText(rule.when, 120), use: safeText(rule.use, 120), replaced: replaced === true, status: 'suggested', by: 'auto' };
      (this.d.appendAudit ?? ((e) => defaultAppendStep(e, { env: this.d.env })))(line);
      this.d.log?.info?.('preference remembered', { run: run.id, id: rule.id });
    } catch (e) {
      this.d.log?.info?.('audit write failed', { error: e });
    }
  }

  #loopDeps(run, provider) {
    const b = run.browser;
    const settingsNow = () => {
      const s = this.d.loadSettings();
      // risk.assess reads `enabled`: the effective switch (flag file, kill switch) decides.
      return { ...s.settings, enabled: s.enabled && !s.error && !this.killed };
    };
    // The settings row of the brain that runs: the ERP tier gate must judge that one (§13).
    const brainRow = (settings) => this.#brainRow(run, settings);
    let lastSnap = null;
    const grants = this.d.grants ?? null;
    // WAVE1 §4.1: allowed sites in the demo Chrome in `browser` mode need no app card, as today.
    const grantedFor = (t, snapshot) => this.#hasGrant(t, snapshot?.origin);
    const toolRisk = (name) => {
      const m = run.mcp?.resolve?.(name);
      if (m) return { mcp: true, category: m.category, level: m.level, label: m.label, tool: m.tool, source: m.source ?? 'local' };
      return b.toolEffect?.(name) ?? null;
    };
    const ctxFor = (snapshot) => {
      const info = b.riskInfo(snapshot);
      const settings = settingsNow();
      const target = b.target ?? null;
      return {
        // wave 1 (risk/policy assessWide)
        route: b.route === 'desktop' ? 'desktop' : 'cdp', target, granted: grantedFor(target, snapshot),
        focusedLabel: snapshot?.focusedLabel ?? null, focusedPassword: snapshot?.focusedPassword === true,
        focusedKnown: snapshot?.focusedKnown === true, focusedMultiLine: snapshot?.focusedMultiLine === true,
        erpHosts: info.erpHosts ?? [],
        toolRisk, appLabel: target?.label,
        mode: run.mode, settings, appRules: info.appRules ?? null,
        tainted: run.tainted, pinnedOrigin: run.taintOrigin ?? run.pinnedOrigin ?? snapshot?.origin ?? '',
        erp: !!info.appRules?.erp, cdpPort: info.cdpPort ?? null,
        audience: this.#audience(run), backUrl: info.backUrl ?? null,
        brain: brainRow(settings) ?? null,
        // Open mode (decisions.md 2026-12-23 12:35): the preset this run started under, never settings
        open: presetOpen(run.preset),
        // 2026-12-25: the device profile (a desktop Open Guide run may open a site)
        profile: run.profile,
        // 2026-12-26 review: the profile now (the kiosk flag may have appeared since the run started)
        liveProfile: wideSettings(settings).profile,
        // connections v1 (connect/taint.mjs): the run read account data, and on which page
        accountRead: run.accountRead === true, accountOrigin: run.accountOrigin ?? null, snapshot,
      };
    };

    const observe = async ({ look = false } = {}) => {
      await this.#waitUnpaused(run);
      this.#checkAccess(run);
      await this.#grantBeforeRead(run);
      const w = wideSettings(this.d.loadSettings().settings);
      const snap = await b.observe({ look, imagesOk: this.#imagesOk(run, { snapshot: lastSnap }), maxEdge: w.perception.maxEdge, som: w.perception.som, keepPixels: w.perception.verifyClicks });
      run.lastSnap = snap;
      if (typeof snap?.url === 'string' && snap.url && run.urls.size < RUN_URLS_MAX) run.urls.add(snap.url);
      // wave 2: the window must still be one the preset allows (focus_window, a new page)
      const pa = run.preset && b.target ? presetAllowsTarget(b.target, run.preset) : { ok: true };
      if (!pa.ok) throw new HandsError('NOT_IN_MODE', pa.reason, { reason: pa.reason });
      if (b.route === 'desktop') {
        run.host = run.host ?? snap?.origin ?? null;
        lastSnap = snap;
        return snap;
      }
      lastSnap = snap;
      // 2026-12-25 (owner: desktop is full control): on the desktop profile a blank page (a fresh
      // Hands browser's start page, a new tab) holds no site, so it passes in every preset and pins
      // nothing; where the run goes from it is checked as before (open_site, the netgate). A kiosk
      // keeps refusing it.
      if (run.profile === 'desktop' && isStartPage(snap?.url)) return snap;
      const settings = settingsNow();
      if (!originAllowed(snap?.url ?? '', settings, { cdpPort: b.riskInfo(snap).cdpPort ?? null, anySite: presetOpen(run.preset) })) {
        throw new HandsError('SITE_NOT_ALLOWED', 'site not allowed');
      }
      if (b.riskInfo(snap).appRules?.erp && !erpTierOk(brainRow(settings)?.dataTier)) {
        // decisions.md: ERP pages never go to a brain that is not paid/no-retention (or local, wave 3), in any mode.
        throw new HandsError('ERP_TIER', 'ERP data needs a paid brain');
      }
      if (!run.pinnedOrigin) run.pinnedOrigin = snap.origin;
      run.host = run.host ?? snap.origin;
      if (b.riskInfo(snap).appRules?.erp) {
        run.tainted = true;
        // taint is about the ERP's data, so it pins the ERP origin, not whatever page came first
        run.taintOrigin = run.taintOrigin ?? snap.origin;
        if (this.ui.actingAs === null && b.actingAs) {
          b.actingAs().then((name) => {
            if (name && this.run === run) this.#setUi({ actingAs: safeText(name, 40) });
          }).catch(() => {});
        }
      }
      return snap;
    };

    const assess = (action, snapshot, extra = null) => {
      const ctx = ctxFor(snapshot);
      if (extra?.label) ctx.label = extra.label;
      if (extra?.unverified) ctx.unverified = true;
      if (action.kind === 'focus_window') {
        ctx.focusTarget = b.windowAt?.(action.w) ?? null;
        ctx.granted = grantedFor(ctx.focusTarget, snapshot);
      }
      // connections v1: after an account read the gate raises first, and what it set survives the
      // rules and the preset (they only raise); on the desktop no MCP card skips its card in Open
      let a = keepAccountGate(this.#raise(run, action, snapshot, accountGate(action, this.assessFn(action, snapshot, ctx), ctx), ctx, extra));
      if (action.kind === 'tool' && a.level === 'confirm' && run.profile === 'desktop' && run.mcp?.resolve?.(action.name)) a = { ...a, noOpenSkip: true };
      // wave 3 §2.1 (R2-6): on the desktop profile (or a kiosk that opted in) an approved non-ERP
      // app may write to its own site during any step; the ERP and refused steps are unchanged.
      if (a.permit && ctx.route === 'cdp') {
        a.permit = stepPermit(a.permit, {
          // Open mode: the same-site gate of a desktop, on a kiosk too (no app card: every app is granted)
          gate: presetOpen(run.preset) ? 'same_site' : gateProfile({ profile: run.profile, settings: ctx.settings }), erp: ctx.erp === true,
          granted: ctx.granted === true, origin: run.pinnedOrigin ?? snapshot?.origin ?? '',
        });
      }
      // 2026-12-26: a refused command (kiosk, sudo, a secret path) gets its activity line here; one
      // that ran gets it from runCommand / launchApp with its exit code and duration
      if (a.level !== 'auto' && (action.kind === 'run_command' || action.kind === 'launch_app')) this.#auditHost(run, action, null, a);
      // WAVE2 §3.3 (review wave 2 #10): a step a business rule refused never reaches act, so its
      // activity line (with `rule`) is written here, once per step and rule.
      if (a.level === 'block' && a.rule?.id && run.mode !== 'guide') {
        const key = `${run.step}:${a.rule.id}`;
        if (run.ruleBlockLine !== key) {
          run.ruleBlockLine = key;
          this.#auditStep(run, action, a, extra?.label ?? null, 'blocked');
        }
      }
      if (a.level !== 'auto' || a.category !== 'standardInput') {
        run.lastCategory = a.category;
        if (!run.category || (CATEGORY_RANK[a.category] ?? 0) > (CATEGORY_RANK[run.category] ?? 0)) run.category = a.category;
      }
      return a;
    };

    const showTarget = (action, snapshot, phase, rect) => {
      const r = rect !== undefined ? rect : b.targetRect?.(action, snapshot) ?? null;
      const label = safeText(action.say, 60);
      this.#setUi({
        phase,
        target: r ? { ...r, label } : null,
        cursor: r ? { x: Math.round(r.x + r.w / 2), y: Math.round(r.y + r.h / 2), visible: true } : this.ui.cursor,
      });
      return r;
    };

    let act;
    if (run.mode === 'do') {
      act = async (action, { snapshot, assessment, label }) => {
        // connections v1 (connect/taint.mjs): the owner tapped Allow on "Type here after reading your
        // accounts?" for this page; later input on the same origin needs no card. A step reaches act
        // with that card only after a touch (touch only, no Open shortcut).
        if (run.accountRead && assessment?.accountTaint === true && typeof assessment.accountPage === 'string') run.accountOrigin = assessment.accountPage;
        if (action.kind === 'highlight') {
          showTarget(action, snapshot, 'working');
          return { ok: true };
        }
        if (action.kind === 'tool' && run.mcp?.resolve?.(action.name)) {
          // An owner-allowlisted MCP tool (WAVE1 §5.3): the result is data, capped and fenced by the loop.
          const connect = run.mcp.resolve(action.name)?.source === 'connect';
          if (connect) {
            // connections v1: the kiosk flag may have appeared; then every Connect server stops now
            if (!stillDesktop()) {
              await run.mcp.stopConnect?.().catch(() => {});
              return { ok: false, refused: 'desktop_only', error: 'refused: this machine is a kiosk now' };
            }
            // whatever comes back is account data: the rest of the run is gated (connect/taint.mjs)
            run.accountRead = true;
            run.connectUsed = true;
          }
          const r = await run.mcp.call(action.name, action.args ?? {}, { signal: run.ac.signal });
          this.#auditStep(run, action, assessment, null);
          const note = r?.images?.length ? 'the tool sent an image, which is not shown' : undefined;
          return r?.isError ? { ok: false, error: 'the tool reported an error', data: String(r?.text ?? '') }
            : { ok: true, data: String(r?.text ?? ''), ...(note ? { note } : {}) };
        }
        if (PIXEL_KINDS.includes(action.kind) || action.kind === 'focus_window' || action.kind === 'tool' || b.route === 'desktop') {
          const ctx = ctxFor(snapshot);
          const p = POINT_KINDS.has(action.kind) || (b.route === 'desktop' && action.kind === 'click') ? b.screenPoint?.(action, snapshot) ?? null : null;
          if (p) {
            this.#setUi({ phase: 'reaching', target: null, cursor: { x: p.x, y: p.y, visible: true, ...(p.monitor ? { monitor: p.monitor } : {}) } });
            if (this.overlay.hello && this.uiConn) await this.#sleep(run, this.overlay.glideMs + GLIDE_SETTLE_MS);
            if (run.ac.signal.aborted) throw new HandsError('INTERNAL', 'ended');
            if (action.kind !== 'scroll_at') this.#sendPress(run, { x: p.x, y: p.y, ...(p.monitor ? { monitor: p.monitor } : {}) });
          }
          try {
            const res = await b.act(action, { snapshot, assessment, ctx, signal: run.ac.signal });
            if (AUDIT_KINDS.has(action.kind) || b.route === 'desktop') this.#auditStep(run, action, assessment, label, null, res?.net ?? null);
            if (action.kind === 'focus_window' && res?.ok !== false) this.#setUi({ access: this.#accessUi(run, safeText(b.target?.label ?? '', 40) || null) });
            return res;
          } finally {
            if (this.run === run) this.#setUi({ phase: 'working', target: null });
          }
        }
        const ctx = ctxFor(snapshot);
        if (ctx.erp) run.erpTouched = true;
        // §8.7: the ERP fresh-touch and session check comes before anything reaches the page:
        // no scroll (reveal), no pointer and no press mark for a step that will be refused.
        if (b.readyToAct) {
          await b.readyToAct(snapshot);
          if (run.ac.signal.aborted) throw new HandsError('INTERNAL', 'ended');
        }
        // ux.md §3: scroll the target clear of the overlay's bar, card and orb first (Do only).
        let rect;
        if (b.reveal) {
          try {
            rect = await b.reveal(action, snapshot, this.overlay.reserved);
          } catch {
            rect = undefined; // the act's own point() reports a missing target
          }
          if (run.ac.signal.aborted) throw new HandsError('INTERNAL', 'ended');
        }
        const r = showTarget(action, snapshot, 'reaching', rect);
        const shownAt = this.clock.now();
        // ux.md §5.1: the pointer lands (glide_ms + 80 ms, as the overlay's hello said) before the input.
        if (r && this.overlay.hello && this.uiConn) await this.#sleep(run, this.overlay.glideMs + GLIDE_SETTLE_MS);
        if (run.ac.signal.aborted) throw new HandsError('INTERNAL', 'ended');
        if (r) {
          // H21: the pointer-to-tap lead time, a number only (no page data).
          this.d.log?.info?.('press', { run: run.id, leadMs: this.clock.now() - shownAt, glideMs: this.overlay.hello ? this.overlay.glideMs : null });
          this.#sendPress(run, { x: Math.round(r.x + r.w / 2), y: Math.round(r.y + r.h / 2) });
        }
        try {
          const res = await b.act(action, { snapshot, assessment, ctx, signal: run.ac.signal });
          // WAVE2 §3.3: a DOM step a business rule raised gets an activity line too, with `rule`.
          // wave 3 §2.1: so does a step whose act window wrote, blocked or sent socket frames.
          const net = res?.net && typeof res.net === 'object' && Object.values(res.net).some((v) => v > 0) ? res.net : null;
          if (assessment?.rule?.id || net) this.#auditStep(run, action, assessment, label, null, net);
          if (res && typeof res === 'object' && 'net' in res) {
            const { net: _n, ...rest } = res;
            return rest;
          }
          return res;
        } finally {
          if (this.run === run) this.#setUi({ phase: 'working', target: null });
        }
      };
    } else if (run.mode === 'guide') {
      // Guide touches nothing: highlight and wait for the visitor's own trusted tap.
      act = async (action, { snapshot, assessment, label }) => {
        // 2026-12-25: a desktop Open Guide run opens a site in an act window, as Do does (the
        // netgate and act.openSite check it); nothing else reaches the page.
        if (action.kind === 'open_site' && guideNav(run) && b.route !== 'desktop') {
          try {
            const res = await b.act(action, { snapshot, assessment, ctx: ctxFor(snapshot), signal: run.ac.signal });
            const net = res?.net && typeof res.net === 'object' && Object.values(res.net).some((v) => v > 0) ? res.net : null;
            if (net) this.#auditStep(run, action, assessment, label ?? null, null, net);
            if (res && typeof res === 'object' && 'net' in res) {
              const { net: _n, ...rest } = res;
              return rest;
            }
            return res;
          } finally {
            if (this.run === run) this.#setUi({ phase: 'working', target: null });
          }
        }
        if (action.kind !== 'highlight') throw new HandsError('NOT_ALLOWED', 'guide mode');
        // Guide never scrolls (§1 step 5). A target under the overlay's bar, card or orb cannot
        // take the visitor's tap, so ask them to scroll it up instead, then look again.
        const r = b.targetRect?.(action, snapshot) ?? null;
        const covered = centreCovered(r, this.overlay.reserved);
        if (covered) this.#setUi({ phase: 'waiting', target: null, step: { n: run.step, say: GUIDE_SCROLL_SAY } });
        else showTarget(action, snapshot, 'waiting', r);
        run.awaitingTouch = true;
        this.#statusUpdate();
        this.#trace((t) => t.event(run.id, 'waiting.touch', { covered: !!covered }));
        try {
          const touched = await this.#waitTouch(run, GUIDE_WAIT_S * 1000);
          this.#trace((t) => t.event(run.id, 'waiting.touch_end', { touched: touched === true }));
          if (covered) {
            return touched
              ? { ok: false, error: 'it was under the Hands bar; the visitor scrolled, look again' }
              : { ok: false, error: 'it is under the Hands bar and the visitor has not scrolled' };
          }
          return touched ? { ok: true, note: 'the visitor tapped' } : { ok: false, error: 'the visitor has not tapped yet' };
        } finally {
          run.awaitingTouch = false;
          if (this.run === run) this.#setUi({ phase: 'working', target: null });
        }
      };
    } else {
      act = async () => {
        throw new HandsError('NOT_ALLOWED', 'dry run sends no input');
      };
    }

    // A brain that hangs must not hold a stopped run open: next() loses the race to abort.
    const brain = {
      name: provider.name,
      model: provider.model,
      check: () => provider.check(),
      close: () => provider.close(),
      next: (input) => untilAborted(provider.next(input), run.ac.signal),
    };

    const w0 = wideSettings(this.d.loadSettings().settings);
    // 2026-12-26 review: the kiosk flag appearing mid-run takes the desktop-only tools away at the
    // next tool call (loadSettings reads the flag: its profile is kiosk while the flag exists)
    const stillDesktop = () => {
      try {
        return wideSettings(this.d.loadSettings().settings).profile === 'desktop';
      } catch {
        return false;
      }
    };
    // 2026-12-26: run_command / launch_app only for a desktop-profile run outside Guide (never a kiosk)
    const host = this.d.commands ?? null;
    const hostOk = !!host && run.profile === 'desktop' && run.mode !== 'guide';
    // 2026-12-26: remember_preference on the desktop profile only, in Do and dry_run (review: never Guide)
    const prefs = this.d.preferences ?? null;
    const prefsOk = !!prefs && run.profile === 'desktop' && run.mode !== 'guide';
    const hostApps = () => {
      try {
        return hostOk ? host.apps() ?? [] : [];
      } catch {
        return [];
      }
    };
    const notDesktop = { ok: false, refused: 'desktop_only', error: 'refused: this machine is a kiosk now' };
    return {
      provider: brain,
      observe,
      assess,
      act,
      // the loop's INTERNAL / soft-failure catch-alls write one safe journal line through it
      log: this.d.log,
      // wave 1
      budgets: run.budgets ?? undefined,
      toolScope: () => {
        const ok = this.#imagesOk(run, { snapshot: lastSnap }).ok;
        const desk = (hostOk || prefsOk) && stillDesktop();
        // connections v1: once the kiosk flag appears, every Maslow Connect server of the run stops
        if (run.mcp?.stopConnect && !run.connectStopped && !stillDesktop()) {
          run.connectStopped = true;
          Promise.resolve(run.mcp.stopConnect()).catch(() => {});
        }
        return {
          route: b.route === 'desktop' ? 'desktop' : 'dom',
          images: ok && !!lastSnap?.wide?.image,
          look: ok,
          windows: b.windowsAvailable === true,
          lookup: !!run.kb,
          // connections v1 (H3): Connect tools only while this is a desktop and the brain may hold
          // account data (floor.accountTierOk: paid, local, or the owner's Claude Code plan, owner
          // 2026-12-27); risk/policy refuses a call otherwise too
          extra: run.mode === 'guide' ? [] : [...(b.toolDecls?.() ?? []),
            ...(run.mcp?.decls?.({ connect: stillDesktop() && accountTierOk(brainRow(settingsNow()), { audience: this.#audience(run), profile: run.profile }) }) ?? [])],
          commands: hostOk && desk,
          apps: hostOk && desk ? hostApps() : [],
          prefs: prefsOk && desk,
        };
      },
      labelFor: b.labelAt ? (action, snap) => b.labelAt(action, snap, {
        verifyClicks: w0.perception.verifyClicks,
        // the crop check goes to the same tier-allowed brain, never another (WAVE1 §4.3)
        ask: this.#imagesOk(run).ok && typeof provider.vision === 'function'
          ? (image, prompt = CROP_PROMPT, o = {}) => provider.vision(image, prompt, { signal: o.signal ?? run.ac.signal }) : null,
      }) : undefined,
      grant: async (action) => {
        if (run.lastAnswerBy !== 'touch' || !grants) return;
        const t = action.kind === 'focus_window' ? b.windowAt?.(action.w) ?? null : b.target ?? null;
        if (t) grants.grant(appIdOf(t, { origin: t.route === 'cdp' ? lastSnap?.origin : undefined }), { by: 'touch' });
      },
      lookup: run.kb ? async (query, kind) => {
        let hits;
        // 2026-12-26 review: a kiosk run (or a desktop run once the kiosk flag is on) searches the
        // kiosk kinds only, never the person's notes, saved pages or extra folders
        const kioskNow = run.profile !== 'desktop' || !stillDesktop();
        if (kioskNow && kind !== undefined && kind !== null && !KIOSK_LOOKUP_KINDS.includes(kind)) return { ok: false, error: 'that kind is not available here' };
        try {
          hits = run.kb.search(query, { kind, limit: 5, ...(kioskNow ? { kinds: KIOSK_LOOKUP_KINDS } : {}) });
          if (kioskNow) hits = hits.filter((h) => KIOSK_LOOKUP_KINDS.includes(h.kind));
        } catch {
          return { ok: false, error: 'the knowledge base is not available' };
        }
        for (const h of hits) run.cites.set(h.id, { kind: h.kind, title: h.title });
        return { ok: true, hits };
      } : undefined,
      confirm: (assessment, action) => {
        // WAVE1 §5.1: "Rule: <policy title>" only for policy ids lookup returned in this run; the title is the index's.
        // WAVE2 §3.3: a matched business rule's title wins, so a citation adds nothing then.
        const rule = assessment.rule ? null : (action?.cite ?? []).map((id) => run.cites.get(id)).find((c) => c?.kind === 'policy');
        const a = rule && assessment.card
          ? { ...assessment, card: { ...assessment.card, detail: [`Rule: ${safeText(rule.title, 50)}`, assessment.card.detail].filter(Boolean).join(' · ') } }
          : assessment;
        return this.#confirm(run, a);
      },
      ask: (action, snapshot) => this.#ask(run, action, snapshot),
      // trace.v1: whether #ask would refuse this card (R2#10), so the brain turn is traced as refused
      askOk: (action, snapshot) => questionCard(action?.options, snapshot) !== null,
      // R2#13: erp_read is offered only to a brain this audience may give ERP data (paid tier).
      erpTools: !!b.erpRead && erpTierOk(brainRow(settingsNow())?.dataTier),
      erpRead: b.erpRead ? async (read) => {
        run.tainted = true;
        run.erpTouched = true;
        return b.erpRead(read, { run: run.id, audience: this.#audience(run), brain: brainRow(settingsNow()) ?? null });
      } : undefined,
      // wave 2 (WAVE2 §2.1): every settled step goes to the recorder (it keeps typed text only until finish)
      onStep: run.recorder ? ({ action, snapshot, assessment, label, result }) => {
        // connections v1 (M1): a Connect step is never recorded, and its run is never saved as steps
        if (action?.kind === 'tool' && (isConnectName(action.name) || run.mcp?.resolve?.(action.name)?.source === 'connect')) {
          run.connectUsed = true;
          return;
        }
        run.recorder.step({ action, snapshot, label, assessment, ok: result?.ok !== false && !result?.dry_run });
      } : undefined,
      beforeAct: async () => {
        await this.#waitUnpaused(run);
        this.#checkAccess(run);
        const g = await b.checkGate();
        if (!g.ok && ['NOT_IN_MODE', 'WINDOW_CLOSED', 'TARGET_CHANGED'].includes(g.code)) throw new HandsError(g.code, 'window', { reason: g.reason });
        if (!g.ok) throw new HandsError('CDP_GATE', 'gate', { reason: g.reason });
        const s = this.d.loadSettings();
        if (s.settings.killSwitch?.engaged) return; // the loop's killSwitch check stops it next
        if (!s.enabled || s.error || this.killed) throw new HandsError('HANDS_OFF', 'Hands is switched off');
      },
      focusKey: b.focusKey ? () => b.focusKey() : undefined,
      instant: this.d.instant ?? defaultInstant,
      emit: (ev) => this.#onLoopEvent(run, ev),
      killSwitch: () => this.killed || this.d.loadSettings().settings.killSwitch?.engaged === true,
      signal: run.ac.signal,
      clock: this.clock,
      appHints: run.appHints ?? this.d.appHints,
      // wave 3 (WAVE3 §1, §3.5)
      profile: run.profile,
      steers: () => {
        const items = run.steer.drain();
        if (items.length && this.run === run) this.#setUi({ steer: { pending: run.steer.pending() } });
        if (items.length) this.#trace((t) => t.steersDelivered(run.id, items.length));
        return items;
      },
      // trace.v1: one brain turn's time, and whether it read an added instruction (observe only)
      onTurn: (x) => this.#trace((t) => t.event(run.id, 'brain.turn', x)),
      steerPending: () => run.steer.pending() > 0,
      notes: () => (typeof b.notes === 'function' ? b.notes() : []),
      allowedSites: () => settingsNow().allowedSites ?? [],
      // Open mode: open_site takes any public address or a web search, and the prompt says so
      open: () => presetOpen(run.preset),
      wait: b.waitFor ? (w) => b.waitFor(w) : undefined,
      // final judge F6: a run that has read ERP data counts as on the ERP for the split brain, so a
      // free step brain never gets that history (not only because a tainted run cannot leave the ERP).
      // Connections v1 (H3): so does a run that read the owner's accounts (only a paid or local step
      // brain, stepErpOk, may take its turns)
      erpPage: (snap) => (run.tainted || run.accountRead ? true : b.route === 'desktop' ? undefined : b.riskInfo(snap).appRules?.erp === true),
      // final judge F2: the free Groq plan waits for its per-minute limit; the bar says so
      providerWait: () => {
        if (this.run === run && !run.finished) this.#setUi({ step: { n: run.step ?? 0, say: GROQ_WAIT_SAY } });
      },
      preferences: run.preferences ?? [],
      ...(prefsOk ? {
        rememberPreference: (rule) => {
          if (!stillDesktop()) return { ok: false, error: 'preferences are not kept on a kiosk' };
          // stored as a suggestion: no prompt carries it until the person accepts it
          const r = prefs.add(rule, { source: 'hands' });
          if (!r.unchanged) this.#auditPreference(run, r.rule, r.replaced);
          return { ok: true, replaced: r.replaced, unchanged: r.unchanged === true };
        },
      } : {}),
      // 2026-12-26 (owner): background commands and direct app launch, desktop profile only
      ...(hostOk ? {
        runCommand: async (req) => {
          if (!stillDesktop()) return notDesktop;
          const r = await host.run(req, { signal: run.ac.signal });
          this.#auditHost(run, { kind: 'run_command', ...req }, r);
          return r;
        },
        launchApp: async (req) => {
          if (!stillDesktop()) return notDesktop;
          const r = await host.launch(req, { signal: run.ac.signal });
          this.#auditHost(run, { kind: 'launch_app', ...req }, r);
          return r;
        },
      } : {}),
    };
  }

  #onLoopEvent(run, ev) {
    if (ev.type === 'step') {
      run.step = ev.n;
      this.#setUi({ step: { n: ev.n, say: safeText(ev.say, 80) } });
      this.d.router.touch?.();
      this.#statusUpdate();
    }
    if (ev.type === 'blocked' && ev.category) {
      run.category = ev.category;
      run.lastCategory = ev.category;
    }
    this.#event(run, ev);
  }

  #finish(run, r) {
    let ev;
    let outcome;
    const end = run.end;
    if (end?.kind === 'forced') {
      ev = { type: 'failed', code: end.code, say: sayFor(end.code), ...(end.reason ? { reason: safeText(end.reason, 40) } : {}) };
      outcome = 'failed';
    } else if (end?.kind === 'stop') {
      ev = { type: 'stopped', by: end.by, say: end.by === 'cap' ? 'That took too long, so I stopped.' : 'Stopped.' };
      outcome = 'stopped';
    } else if (r.stopped) {
      ev = { type: 'stopped', by: r.stopped === 'kill_switch' ? 'kill_switch' : r.stopped === 'cap' ? 'cap' : 'hub', say: r.say || 'Stopped.' };
      outcome = 'stopped';
    } else if (r.control === 'stop') {
      ev = { type: 'stopped', by: STOP_BY.includes(run.source) ? run.source : 'cli', say: 'Stopped.' };
      outcome = 'stopped';
    } else if (r.declined) {
      // the brain finished, but a step needing approval was cancelled or timed out: nothing written
      ev = { type: 'failed', code: 'NOT_ALLOWED', say: r.say || "I didn't make that change." };
      outcome = 'blocked';
    } else if (r.control || r.ok) {
      ev = { type: 'done', say: r.say ?? '' };
      outcome = 'done';
      // wave 3 §2.2: the full answer; it reaches Voice only from a run that never touched the ERP
      const answer = capAnswer(r.answer ?? '');
      if (answer) ev = { ...ev, answer, answerShare: answerShare({ erpTouched: run.erpTouched, erpSeen: run.tainted }) };
    } else if (r.blocked) {
      // the loop already sent the `blocked` event with its spoken line
      ev = { type: 'failed', code: 'NOT_ALLOWED', say: r.say };
      outcome = 'blocked';
    } else if (run.appRefused === 'touch' && r.code === 'NOT_ALLOWED') {
      // review #6: the person said no to "Let Hands use …?" before anything was read
      ev = { type: 'stopped', by: 'touch', say: APP_REFUSED_SAY };
      outcome = 'stopped';
    } else if (r.code) {
      // wave 3 §3.1: a free-tier brain out of requests says so plainly
      const busy = r.code === 'PROVIDER' ? PROVIDER_REASON_SAY[r.reason] ?? null : null;
      ev = { type: 'failed', code: r.code, say: run.appRefused ? APP_REFUSED_SAY : busy || r.say || sayFor(r.code), ...(r.reason ? { reason: safeText(r.reason, 40) } : {}) };
      outcome = 'failed';
    } else if (r.reason === 'cancelled') {
      ev = { type: 'stopped', by: 'touch', say: r.say || 'Okay, I stopped there.' };
      outcome = 'stopped';
    } else {
      ev = { type: 'failed', code: 'ACT_FAILED', say: r.say || "I couldn't do that.", ...(r.reason ? { reason: safeText(r.reason, 40) } : {}) };
      outcome = 'failed';
    }
    // wave 3 §2.2: a failed run may carry an answer too (caption only, never shared to Voice)
    if (ev.type === 'failed' && r.answer && !ev.answer) {
      const answer = capAnswer(r.answer);
      if (answer) ev = { ...ev, answer };
    }
    run.end = run.end ?? { kind: 'done' };
    run.finished = true;
    this.#event(run, ev);
    this.#trace((t) => t.end(run.id, { outcome, ...(ev.code ? { code: ev.code } : {}), ...(ev.by ? { by: ev.by } : {}),
      end: run.end?.kind, n_steps: run.step, source: run.source, mode: run.mode }));
    try {
      (this.d.appendActivity ?? ((e) => defaultAppendActivity(e, { env: this.d.env })))({
        run: run.id, source: run.source, mode: run.mode, category: run.category,
        host: run.host ?? undefined, n_steps: run.step, outcome,
        ...(outcome === 'failed' && ev.code ? { code: ev.code } : {}),
        ...(run.preset ? { preset: run.preset.id } : {}),
        ...(run.replay ? { memory: (({ replayed, healed }) => ({ replayed, healed }))(run.replay.stats()) } : {}),
      });
    } catch (e) {
      this.d.log?.info?.('activity write failed', { error: e });
    }
    this.#memoryFinish(run, outcome);
    // Hands Live (WIRING.md 3, 4): the finished run's taint, and its pages, outlive it for sensitiveScreen()
    this.lastRun = { id: run.id, backlog: [...run.backlog], at: this.clock.now(),
      tainted: run.tainted === true, erpTouched: run.erpTouched === true, urls: new Set(run.urls ?? []) };
    for (const c of run.subs) c.close();
    run.subs.clear();
    if (this.run === run) this.run = null;
    this.d.status?.runActive(false);
    this.#statusUpdate();
    this.d.router.touch?.();
    if (!this.killed) {
      this.#setUi({ phase: ev.type === 'done' ? 'done' : 'stopped', card: null, target: null, replay: null, steer: null,
        result: { ok: ev.type === 'done', say: safeText(ev.say, 80), ...(ev.answer ? { answer: ev.answer } : {}),
          // ORB-HORIZON §4.3: which event ended the run and at which step (the orb's result cards)
          ...uiResultTail(ev.type, run.step) } });
      if (this.idleTimer) this.t.clearTimeout(this.idleTimer);
      this.idleTimer = this.t.setTimeout(() => {
        this.idleTimer = null;
        if (!this.run) this.#clearUi();
      }, RESULT_MS);
      this.idleTimer?.unref?.();
    }
  }

  // ------------------------------------------------------------ ending

  /** End the run as stopped by `by` (first end wins). `erpReset`: the visitor-idle reset (§8.7). */
  #stop(run, by, { erpReset = false } = {}) {
    if (run.finished) return;
    this.#trace((t) => t.event(run.id, 'stop.requested', { by, first: !run.end, run_state: runStateOf(run) }));
    if (!run.end) run.end = { kind: 'stop', by, erpReset };
    this.#clearPrompts(run);
    run.ac.abort();
  }

  /** End the run as failed with `code` (NET_BLOCKED, CDP_GATE, WINDOW_CLOSED …). */
  #force(run, code, reason) {
    if (run.finished) return;
    const known = ERROR_CODES.includes(code);
    if (!known && !run.end) this.d.log?.info?.('forced end: unknown code', { run: run.id, code: typeof code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(code) ? code : typeof code });
    this.#trace((t) => t.event(run.id, 'forced', { code: known ? code : 'INTERNAL', reason: typeof reason === 'string' ? reason : undefined, first: !run.end }));
    if (!run.end) run.end = { kind: 'forced', code: known ? code : 'INTERNAL', reason };
    this.#clearPrompts(run);
    run.ac.abort();
  }

  #clearPrompts(run) {
    if (run.confirm) this.#resolveConfirm(run, false, null);
    if (run.question) this.#resolveQuestion(run, null, null);
    if (run.pause) {
      this.t.clearTimeout(run.pause.timer);
      const w = run.pause.waiters;
      run.pause = null;
      for (const f of w) f();
    }
    for (const f of run.touchWaiters.splice(0)) f(false);
  }

  /** Workspace and flag events while a run is active (§8.1). */
  #onWatch(run, ev) {
    if (run.finished) return;
    if (ev.kind === 'hypr') {
      const ws = workspaceOf(ev);
      if (ws !== null) {
        // WAVE1 §4.8: on a desktop, workspace 1 is an ordinary workspace.
        if (ENDING_WORKSPACES.includes(ws) && run.profile !== 'desktop') return this.#stop(run, 'workspace');
        const pinned = run.browser?.workspace;
        if (pinned !== undefined && ws !== String(pinned) && !run.pause && !run.confirm && !run.question) this.#pause(run, 'workspace');
      } else if (ev.event === 'closewindow' && run.browser?.windowAddress
        && String(ev.data).replace(/^0x/, '') === String(run.browser.windowAddress).replace(/^0x/, '')) {
        this.#force(run, 'WINDOW_CLOSED');
      }
      return undefined;
    }
    // review #7: on a kiosk the presenter and Hands switches stop every run, desktop route included.
    if (ev.kind === 'flag' && ev.present === false && (run.browser?.route !== 'desktop' || run.profile !== 'desktop')) {
      return this.#force(run, 'CDP_GATE', ev.flag === 'presenter' ? 'presenter_off' : 'hands_flag_off');
    }
    if (ev.kind === 'error') {
      // Without socket2 the workspace-1 rule cannot hold: end the run.
      if (ev.what === 'hypr') return this.#force(run, 'CDP_GATE', 'no_hyprland');
      run.browser?.checkGate().then((g) => {
        if (!g.ok) this.#force(run, 'CDP_GATE', g.reason);
      }).catch(() => this.#force(run, 'CDP_GATE', 'gate_error'));
    }
    return undefined;
  }

  #onTouch(run) {
    this.d.router.touch?.();
    for (const f of run.touchWaiters.splice(0)) f(true);
  }

  /** Wait `ms`, or less if the run ends. */
  #sleep(run, ms) {
    return new Promise((resolve) => {
      if (run.ac.signal.aborted) return resolve();
      const done = () => {
        this.t.clearTimeout(t);
        run.ac.signal.removeEventListener('abort', done);
        resolve();
      };
      const t = this.t.setTimeout(done, ms);
      t?.unref?.();
      run.ac.signal.addEventListener('abort', done, { once: true });
      return undefined;
    });
  }

  #waitTouch(run, ms) {
    return new Promise((resolve) => {
      if (run.ac.signal.aborted) return resolve(false);
      const t = this.t.setTimeout(() => {
        run.touchWaiters = run.touchWaiters.filter((f) => f !== done);
        resolve(false);
      }, ms);
      t?.unref?.();
      const done = (v) => {
        this.t.clearTimeout(t);
        resolve(v);
      };
      run.touchWaiters.push(done);
      return undefined;
    });
  }

  // ------------------------------------------------------------ pause

  #pause(run, by) {
    if (run.pause || run.finished) return;
    const expires = this.clock.now() + PAUSE_TIMEOUT_S * 1000;
    const timer = this.t.setTimeout(() => this.#stop(run, 'idle'), PAUSE_TIMEOUT_S * 1000);
    timer?.unref?.();
    run.pause = { by, timer, waiters: [] };
    run.state = 'paused';
    this.#trace((t) => t.event(run.id, 'run.paused', { by }));
    this.#event(run, { type: 'state', state: 'paused' });
    this.#setUi({ phase: 'paused', card: { kind: 'paused', by, expires_at: expires } });
    this.#statusUpdate();
  }

  #resume(run) {
    const p = run.pause;
    if (!p) return;
    this.t.clearTimeout(p.timer);
    run.pause = null;
    run.state = 'working';
    this.#trace((t) => t.event(run.id, 'run.resumed', { by: p.by }));
    this.#event(run, { type: 'state', state: 'working' });
    this.#setUi({ phase: 'working', card: null });
    this.#statusUpdate();
    for (const f of p.waiters) f();
  }

  async #waitUnpaused(run) {
    while (run.pause && !run.ac.signal.aborted) {
      await new Promise((r) => run.pause.waiters.push(r));
    }
  }

  // ------------------------------------------------------------ cards

  #confirm(run, a) {
    if (run.ac.signal.aborted) return Promise.resolve(false);
    // Open mode without restrictions (decisions.md 2026-12-23 12:45): no Allow card; the step goes
    // ahead as if allowed, with the same permit an allowed card gives. settings.openAsk true puts
    // the cards back (the confirmation floor of 12:35). The trust layer still shows every step.
    // connections v1: never for a card that must be seen (an MCP call on the desktop, after an account read)
    if (a?.noOpenSkip !== true && openNoAsk(run, this.d.loadSettings().settings)) {
      run.lastAnswerBy = 'open';
      this.#trace((t) => t.event(run.id, 'card.skipped', { category: a.category, why: 'open' }));
      return Promise.resolve(true);
    }
    run.nConfirm += 1;
    const id = `c${run.nConfirm}`;
    const now = this.clock.now();
    const card = {
      id, nonce: newNonce(), category: a.category, confirmBy: a.confirmBy === 'touch_or_voice' ? 'touch_or_voice' : 'touch_only',
      openVoice: a.openVoice === true && a.confirmBy === 'touch_or_voice',
      // card text comes from risk/policy.cardText only (§3.2), never the model's say
      title: safeText(a.card?.title ?? '', 80), detail: safeText(a.card?.detail ?? '', 120),
      emittedAt: now, expiresAt: now + CONFIRM_TIMEOUT_S * 1000,
    };
    return new Promise((resolve) => {
      card.resolve = resolve;
      card.timer = this.t.setTimeout(() => this.#resolveConfirm(run, false, 'timeout'), CONFIRM_TIMEOUT_S * 1000);
      card.timer?.unref?.();
      run.confirm = card;
      run.state = 'waiting';
      this.#event(run, { type: 'confirm', id, category: card.category, confirmBy: card.confirmBy, title: card.title, detail: card.detail, expires_in: CONFIRM_TIMEOUT_S });
      this.#event(run, { type: 'state', state: 'waiting' });
      this.#setUi({
        phase: 'waiting', answered: null,
        card: { kind: 'confirm', id, nonce: card.nonce, title: card.title, detail: card.detail, category: card.category, confirmBy: card.confirmBy, expires_at: card.expiresAt },
      });
      this.#statusUpdate();
    });
  }

  /** `by` null = the run ended under the card: no `answered` event. */
  #resolveConfirm(run, allow, by) {
    const c = run.confirm;
    if (!c) return;
    run.confirm = null;
    run.lastAnswerBy = by;
    // the run ended under the card: no `answered` event, so the trace says so itself
    if (!by) this.#trace((t) => t.event(run.id, 'card.closed', { id: c.id }));
    this.t.clearTimeout(c.timer);
    if (by === 'touch' || by === 'voice') run.browser?.activity?.({ presence: by === 'touch' });
    if (by) {
      run.state = 'working';
      this.#event(run, { type: 'answered', id: c.id, allow, by });
      this.#event(run, { type: 'state', state: 'working' });
      this.#setUi({ phase: 'working', card: null, answered: { id: c.id, allow, by } });
      this.#statusUpdate();
    }
    c.resolve(allow);
  }

  #ask(run, action, snapshot) {
    if (run.ac.signal.aborted) return Promise.resolve(null);
    // R2#10: labels come from the page or the fixed set, the title is fixed.
    const card = questionCard(action.options, snapshot);
    if (!card) return Promise.resolve({ refused: true });
    run.nQuestion += 1;
    const id = `q${run.nQuestion}`;
    const { options, title } = card;
    // Voice may speak the model's short question; it is never shown on the card.
    const spoken = safeText(action.say, 80);
    const expiresAt = this.clock.now() + QUESTION_TIMEOUT_S * 1000;
    return new Promise((resolve) => {
      const q = { id, options, resolve };
      q.timer = this.t.setTimeout(() => this.#resolveQuestion(run, null, 'timeout'), QUESTION_TIMEOUT_S * 1000);
      q.timer?.unref?.();
      run.question = q;
      run.state = 'waiting';
      this.#event(run, { type: 'question', id, say: spoken || title, title, options, expires_in: QUESTION_TIMEOUT_S });
      this.#event(run, { type: 'state', state: 'waiting' });
      this.#setUi({ phase: 'waiting', card: { kind: 'question', id, title, options, expires_at: expiresAt } });
      this.#statusUpdate();
    });
  }

  /** A question answer is information, never consent (§3.1). */
  #answerQuestion(run, conn, req) {
    const q = run.question;
    if (!q || q.id !== req.question) throw new HandsError('NO_PENDING_PROMPT', 'no such question');
    if (req.option !== undefined && !q.options.some((o) => o.id === req.option)) throw new HandsError('INVALID_REQUEST', 'no such option');
    const by = conn && conn === this.uiConn ? 'touch' : ['voice', 'mcp', 'cli'].includes(req.by) ? req.by : 'cli';
    // connections v1 (H6): in a run with the owner's accounts only the person answers (the overlay,
    // or Voice, which answer() peer-checks); `hands mcp` and the CLI could be another agent
    if (run.ownerAccounts === true && by !== 'touch' && by !== 'voice') throw new HandsError('NOT_ALLOWED', 'this task uses your accounts: answer on the screen');
    const answer = req.option !== undefined ? { option: req.option } : { text: safeText(req.text, 200) };
    this.#resolveQuestion(run, answer, by);
    return { id: q.id, by };
  }

  #resolveQuestion(run, answer, by) {
    const q = run.question;
    if (!q) return;
    run.question = null;
    if (!by) this.#trace((t) => t.event(run.id, 'question.closed', { id: q.id }));
    this.t.clearTimeout(q.timer);
    if (by === 'touch' || by === 'voice') run.browser?.activity?.({ presence: by === 'touch' });
    if (by) {
      run.state = 'working';
      this.#event(run, { type: 'answered', id: q.id, ...(answer?.option ? { option: answer.option } : {}), by });
      this.#event(run, { type: 'state', state: 'working' });
      this.#setUi({ phase: 'working', card: null });
      this.#statusUpdate();
    }
    q.resolve(answer);
  }

  // ------------------------------------------------------------ output

  #current(id) {
    const run = this.run;
    if (!run || run.id !== id) throw new HandsError('NO_RUN', 'no such run');
    return run;
  }

  /** `by` for pause/stop: the engine stamps touch for the overlay; clients may name only their own kind. */
  #by(conn, req) {
    if (conn && conn === this.uiConn) return 'touch';
    return ['voice', 'hub', 'cli', 'mcp'].includes(req.by) ? req.by : 'cli';
  }

  #event(run, ev) {
    const { type, ...rest } = ev;
    const msg = { v: V, type, run: run.id, ...rest };
    run.backlog.push(msg);
    if (run.backlog.length > BACKLOG) run.backlog.shift();
    for (const c of run.subs) c.send(msg);
    for (const c of this.allSubs) c.send(msg);
    // HUB-PLAN Phase 4: the engine speaks results and questions (engine.mjs)
    if (this.d.onEvent) {
      try {
        this.d.onEvent(msg);
      } catch { /* speaking is best effort */ }
    }
    this.#trace((t) => t.runEvent(run.id, msg));
  }

  /** trace.v1 (lib/trace.mjs): observe only; a tracer that throws changes nothing here. */
  #trace(fn) {
    const t = this.d.trace;
    if (!t) return;
    try {
      fn(t);
    } catch { /* tracing is best effort */ }
  }

  #sendPress(run, p) {
    this.uiConn?.send({ v: V, type: 'press', run: run.id, x: p.x, y: p.y, ...(p.monitor ? { monitor: p.monitor } : {}) });
  }

  #setUi(patch) {
    Object.assign(this.ui, patch);
    this.ui.seq += 1;
    this.#sendUi();
    if (this.ui.phase === 'idle') this.#stopHeartbeat();
    else if (!this.heartbeat) {
      this.heartbeat = this.t.setInterval(() => this.#sendUi(), UI_HEARTBEAT_MS);
      this.heartbeat?.unref?.();
    }
  }

  #clearUi() {
    this.#setUi({ run: null, mode: null, phase: 'idle', step: null, cursor: null, target: null, card: null, result: null, answered: null, actingAs: null,
      access: null, shot: false, catcher: null, replay: null, steer: null });
  }

  #stopHeartbeat() {
    if (this.heartbeat) this.t.clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  #sendUi() {
    this.uiConn?.send({ v: V, type: 'ui', ...this.ui });
  }

  #statusUpdate() {
    try {
      this.d.status?.update(this.statusFields());
    } catch { /* status is best effort */ }
  }
}

/** `p`, or a rejection with an AbortError as soon as `signal` aborts. */
function untilAborted(p, signal) {
  if (!signal) return p;
  const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError', error: 'aborted' });
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(aborted());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * The mode a run gets under `settings.mode` (§4.1): `guide` refuses Do,
 * `dry_run` makes every run dry, `do` allows all.
 * @param {string} requested
 * @param {string} allowed
 */
export function effectiveMode(requested, allowed) {
  if (!MODES.includes(requested)) throw new HandsError('INVALID_REQUEST', 'unknown mode');
  if (allowed === 'dry_run') return 'dry_run';
  if (allowed === 'guide' && requested === 'do') throw new HandsError('MODE_NOT_ALLOWED', 'Hands is set to Guide');
  if (!MODES.includes(allowed)) throw new HandsError('MODE_NOT_ALLOWED', 'unknown settings mode');
  return requested;
}

/**
 * The workspace name a Hyprland socket2 event moves focus to, or null:
 * `workspace>>N`, `workspacev2>>ID,NAME`, `focusedmon>>MON,N`, `focusedmonv2>>MON,ID`.
 * @param {{event:string, data:string}} ev
 * @returns {string|null}
 */
export function workspaceOf(ev) {
  const data = String(ev?.data ?? '');
  switch (ev?.event) {
    case 'workspace':
      return data.trim() || null;
    case 'workspacev2':
      return data.split(',')[0].trim() || null;
    case 'focusedmon':
    case 'focusedmonv2': {
      const i = data.lastIndexOf(',');
      return i >= 0 ? data.slice(i + 1).trim() || null : null;
    }
    default:
      return null;
  }
}
