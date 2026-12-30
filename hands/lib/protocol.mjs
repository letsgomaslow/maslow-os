// Socket protocol, enums and compiled-in limits (DESIGN.md §3, §8.9, §13 and
// design/decisions.md). Frozen shared contract: change only through the lead.
//
// Wire format: one JSON object per line, UTF-8, at most MAX_FRAME bytes
// including the newline, every message carries "v":1.
// Requests:  {"v":1,"op":"…","id"?:…, …body}
// Replies:   {"v":1,"ok":true,"result":{…},"id"?} | {"v":1,"ok":false,"error":{"code","message"},"id"?}
// Events:    {"v":1,"type":"…", …}  (§3.2 run events, §3.3 ui/press)

import { randomBytes } from 'node:crypto';

export const V = 1;

const freeze = (a) => Object.freeze(a);

// ---------------------------------------------------------------- enums

/** Run modes. `settings.mode` uses the same values. */
export const MODES = freeze(['guide', 'do', 'dry_run']);

/** `state` run-event values (§3.2). */
export const RUN_STATES = freeze(['working', 'waiting', 'paused']);

/**
 * Engine-level `status.json` `state` (§4.2). Hub shows "stopped" itself when
 * the file is missing, the pid is dead or `updatedAt` is stale.
 */
export const STATUS_STATES = freeze(['idle', 'working', 'waiting', 'paused', 'killed', 'disabled', 'error']);

/** `status.run.awaiting`: what a waiting run waits for (null when not waiting). */
export const AWAITING = freeze(['confirm', 'question', 'touch']);

/** Overlay phases (§3.3). */
export const UI_PHASES = freeze(['idle', 'reaching', 'working', 'waiting', 'paused', 'done', 'stopped']);

/** Overlay card kinds (§3.3). */
export const CARD_KINDS = freeze(['confirm', 'question', 'paused']);

/** Risk levels returned by risk.assess (§1 step 4). */
export const RISK_LEVELS = freeze(['auto', 'confirm', 'block']);

/**
 * Consequence categories: airglide's ConsequenceCategory names (no code copied)
 * plus Hands additions. Display words are what `status.summary` and cards may show.
 */
export const CATEGORY_LABELS = Object.freeze({
  standardInput: 'Using the page',
  recordWrite: 'Saving a record',
  outboundSend: 'Sending a message',
  permanentDeletion: 'Deleting something',
  financialTransaction: 'A payment or posting',
  settingOrPermissionChange: 'Changing a setting',
  historyDisclosure: 'Showing history',
  systemOrExportEffect: 'Exporting or a system change',
  // Hands additions
  navigation: 'Opening a page',
  dataRead: 'Reading records',
  credentialEntry: 'Entering a password',
  // wave 1 (WAVE1-FULL-PRODUCT.md §4.1): first use of an app, always confirm, touch only
  appAccess: 'Using an app',
});
export const CATEGORIES = freeze(Object.keys(CATEGORY_LABELS));

/**
 * Agent action kinds (types.md `Action`). History back is `navigate` with
 * `link:'back'`; risk.assess judges it against `RiskContext.backUrl`.
 */
export const ACTION_KINDS = freeze(['click', 'type', 'key', 'scroll', 'navigate', 'highlight', 'erp_read', 'ask', 'done', 'fail',
  // wave 1 (WAVE1-FULL-PRODUCT.md §3.1): pixel and desktop input, perception and knowledge
  'click_at', 'drag', 'press', 'type_text', 'scroll_at', 'look', 'focus_window', 'lookup', 'tool',
  // wave 3 (WAVE3.md §1.3, §1.5): open an allowed site by name or address; wait for the page
  'open_site', 'wait',
  // 2026-12-26 (owner): desktop profile only, never a kiosk (desktop/commands.mjs, memory/preferences.mjs)
  'run_command', 'launch_app', 'remember_preference']);

/**
 * Host kinds: a headless command and a direct app launch. Offered and allowed only on the desktop
 * profile, with no card (risk/policy assessHost); refused on a kiosk wherever they come from.
 */
export const HOST_KINDS = freeze(['run_command', 'launch_app']);

/** Kinds that inject input on the pixel or desktop route (risk: access/effects desktopAssess). */
export const PIXEL_KINDS = freeze(['click_at', 'drag', 'press', 'type_text', 'scroll_at']);

/** Access modes (WAVE1 §1): what Hands may reach on this device. Hub alone switches them. */
export const ACCESS_MODES = freeze(['browser', 'presenter', 'full_desktop']);
/** Device profiles: `kiosk` (default when missing) or `desktop` (laptops, workstations). */
export const PROFILES = freeze(['kiosk', 'desktop']);

/** Effects an input tool must declare on the pixel and desktop routes (WAVE1 §4.2). */
export const EFFECTS = freeze(['none', 'edit', 'send', 'delete', 'pay', 'publish', 'settings']);

/** The only keys Hands may press (§8.5; Lane 3 tool enum). */
export const KEY_NAMES = freeze([
  'Enter', 'Tab', 'Escape', 'Backspace',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown',
]);

/** Scroll directions. */
export const SCROLL_DIRS = freeze(['up', 'down']);

/**
 * Who started a run (`start.origin.by`, activity `source`). `typed` (wave 3 §6, the `typed-goal`
 * extension point) is a goal typed by a person at the screen: never a voice start.
 */
export const SOURCES = freeze(['voice', 'cli', 'mcp', 'typed']);
/** Where a typed goal came from (`start.origin.surface`, only with `by:'typed'`). */
export const TYPED_SURFACES = freeze(['hub', 'overlay', 'orb', 'bar', 'cli']);
/** Who may add an instruction to a running task (`steer.by`, WAVE3 §1.6). */
export const STEER_BY = freeze(['touch', 'voice', 'cli', 'typed']);

/** `answered.by` values (§3.2). */
export const ANSWER_BY = freeze(['touch', 'voice', 'timeout', 'cli',
  // wave 3 §1.6: a steer denies an open card or question
  'steer']);

/** `stopped.by` and pause/stop `by` values (§3.2). */
export const STOP_BY = freeze(['touch', 'voice', 'hub', 'kill_switch', 'idle', 'workspace', 'cap', 'cli', 'mcp']);

/** Run outcome in activity.jsonl (§4.3). */
export const OUTCOMES = freeze(['done', 'failed', 'stopped', 'blocked']);

/**
 * ORB-HORIZON §4.3: `ui.result.outcome`, the event that ended the run (a blocked run ends with
 * `failed`). Additive: an older overlay ignores it.
 */
export const UI_RESULT_OUTCOMES = freeze(['done', 'failed', 'stopped']);

/**
 * The fields ORB-HORIZON §4.3 adds to `ui.result`: `outcome` (one of UI_RESULT_OUTCOMES) and
 * `steps` (the run's step count, 0..MAX_STEPS). `writes` is not sent: the engine does not count
 * allowed writes. Nothing for an unknown event type.
 * @param {string} type the ending event's type (done, failed or stopped)
 * @param {number} step run.step when it ended
 * @returns {{outcome?:string, steps?:number}}
 */
export function uiResultTail(type, step) {
  if (!UI_RESULT_OUTCOMES.includes(type)) return {};
  const n = Number.isFinite(step) ? Math.max(0, Math.min(MAX_STEPS, Math.round(step))) : 0;
  return { outcome: type, steps: n };
}

/** Run event types (§3.2). */
export const EVENT_TYPES = freeze(['accepted', 'step', 'confirm', 'question', 'answered', 'blocked', 'state', 'done', 'failed', 'stopped',
  // wave 3 §1.6: {type:'steered', run, by, n, text}; n is the instruction's ordinal in the run
  'steered']);
/** Overlay-only event types (§3.3). */
export const UI_EVENT_TYPES = freeze(['ui', 'press']);

/** Step phases in `step` events. */
export const STEP_PHASES = freeze(['observe', 'decide', 'act', 'settle']);

/** `cdp/gate.check()` failure reasons (Lane 1). */
export const GATE_REASONS = freeze([
  'presenter_off', 'hands_flag_off', 'lock_on', 'no_port', 'stale_port',
  'not_demo_chrome', 'not_loopback', 'cdp_blocked_by_policy',
]);

/** Provider readiness (`status.provider.state`, `check_provider`). */
export const PROVIDER_STATES = freeze([
  'unchecked', 'ready', 'no_key', 'keyring_locked', 'error',
  // subscription brains (§13)
  'not_signed_in', 'usage_limit', 'unavailable',
]);

/**
 * Provider data-terms tier (§8.6, Q6b). Only `paid` may see ERP data. `free` is
 * a known free plan (decisions.md: NYC's Gemini key); `unknown` is not yet set.
 * Hub writes it; for `openrouter` Hub writes `paid` because the adapter always
 * sends `provider:{zdr:true, data_collection:"deny"}` (decisions.md).
 */
export const DATA_TIERS = freeze(['paid', 'free', 'unknown',
  // wave 3 §3.2: data never leaves this machine (a loopback model server); the ERP check treats it as paid
  'local']);
/** Data tiers that may see ERP pages (floor.providerAllowed, the split provider). */
export const ERP_DATA_TIERS = freeze(['paid', 'local']);

/**
 * Brain-router audiences (decisions.md: public by default, staff = signed-in operator). `owner`
 * (2026-12-26): the desktop profile's own person, what a desktop boots into; it may use a
 * subscription brain with no sign-in timer. The kiosk flag always means public (or staff).
 */
export const AUDIENCES = freeze(['public', 'staff', 'owner']);
/** Audiences the `audience` op may ask for: owner is never asked for, it follows the profile. */
export const REQUEST_AUDIENCES = freeze(['public', 'staff']);

/** Secret Service `application` for every provider key (shared with Voice). */
export const KEYRING_APPLICATION = 'maslow-voice';

/**
 * Brains (decisions.md 2026-12-21). `billing:'api'` uses a key from Secret Service
 * (`application=maslow-voice account=<keyAccount>`); `billing:'subscription'` runs the
 * unmodified vendor CLI with the operator's own login and is staff-only
 * (floor.providerAllowed). `scripted` replays fixed calls for tests and eval.
 * keyAccount names match Voice's keyring.py NAMES (google, openai, anthropic) plus
 * `openrouter` (decisions.md; Voice still lacks it, see design/openrouter.md).
 */
export const PROVIDER_INFO = Object.freeze({
  gemini: Object.freeze({ billing: 'api', keyAccount: 'google', host: 'generativelanguage.googleapis.com' }),
  openrouter: Object.freeze({ billing: 'api', keyAccount: 'openrouter', host: 'openrouter.ai' }),
  'claude-api': Object.freeze({ billing: 'api', keyAccount: 'anthropic', host: 'api.anthropic.com' }),
  'openai-api': Object.freeze({ billing: 'api', keyAccount: 'openai', host: 'api.openai.com' }),
  'claude-code': Object.freeze({ billing: 'subscription', keyAccount: null, host: null }),
  codex: Object.freeze({ billing: 'subscription', keyAccount: null, host: null }),
  scripted: Object.freeze({ billing: 'none', keyAccount: null, host: null }),
  // wave 3 (WAVE3.md §3.1, §3.2)
  groq: Object.freeze({ billing: 'api', keyAccount: 'groq', host: 'api.groq.com' }),
  local: Object.freeze({ billing: 'local', keyAccount: null, host: null }),
});
export const PROVIDERS = freeze(Object.keys(PROVIDER_INFO));
export const SUBSCRIPTION_PROVIDERS = freeze(PROVIDERS.filter((p) => PROVIDER_INFO[p].billing === 'subscription'));

/**
 * Model ids. Gemini/OpenAI/Anthropic style: lower-case, digits, dot, dash.
 * OpenRouter ids are `vendor/model[:variant]` (e.g. `anthropic/claude-haiku-5.5`), same
 * pattern as Voice's config validator (design/openrouter.md).
 */
export const MODEL_RE = /^[a-z0-9][a-z0-9.\-]{0,63}$/;
export const OPENROUTER_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,95}(:[a-z0-9-]{1,32})?$/;
/** OpenRouter `provider.reasoning` values ('none' asks for no reasoning where the model allows it). */
export const OPENROUTER_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'none']);
/** OpenRouter `provider.maxTokens` bounds; unset means 1024 (providers/openrouter.mjs MAX_TOKENS). */
export const OPENROUTER_MAX_TOKENS_MIN = 64;
export const OPENROUTER_MAX_TOKENS_MAX = 32768;
/** Groq ids: `name` or `vendor/name` (WAVE3 §0). */
export const GROQ_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}(\/[a-z0-9][a-z0-9._-]{0,95})?$/;
/**
 * The newest settings schema this engine reads (wave 3 added `orb`, `writeGate`, `brainSplit` and
 * the `groq`/`local` brains; 4: the `open` preset, `presets.boot: "open"` on a kiosk and owner
 * presets' `open`, decisions.md 2026-12-23 12:35). Written to status.json as `settingsWave`, so Hub
 * can tell an engine still running older code (no field) and refuse settings it would reject (final judge F3).
 */
export const SETTINGS_WAVE = 4;
/** Local server model names (Ollama `qwen3-vl:8b`, LM Studio `vendor/name`). */
export const LOCAL_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,127}$/;
/**
 * Ollama names of models that run on Ollama's cloud service, not on this machine
 * (`gpt-oss:120b-cloud`, `glm-4.6:cloud`; docs.ollama.com/cloud). Refused as local brains
 * (final judge F1, 2026-12-22); an alias of one is caught by /api/show `remote_host`.
 */
export const LOCAL_CLOUD_NAME_RE = /[-:]cloud$/i;

/** Every request op (§3.1, §3.4, plus `audience` for the brain router). */
export const OPS = freeze([
  'start', 'answer', 'pause', 'resume', 'stop', 'status', 'subscribe',
  'kill', 'reload', 'check_provider', 'ui', 'audience',
  // wave 1: Hub only. `access {mode}` switches the access mode; `grants {forget?}` lists or forgets app grants.
  'access', 'grants',
  // Hub only, staff audience: {cwd, env, argv} for the vendor CLI's own sign-in (decisions.md R1#15)
  'sign_in_env',
  // wave 2 (design/WAVE2.md §7), Hub only: `preset {id, unlocked?}` switches the operating-mode
  // preset; `memory {action, id?, appId?}` lists and reviews saved steps; `policies {reload?}` shows
  // (and reloads) the business rules; `connector {action, id}` signs a Canva/Miro connector in or out.
  'preset', 'memory', 'policies', 'connector',
  // wave 3 §1.6: `steer {run, text, by}` adds an instruction to the running task
  'steer',
  // HUB-PLAN-2026-12-24 Phase 4: `listen {action}` push-to-talk, the overlay's ui connection only
  'listen',
  // 2026-12-26 (owner), Hub only: `preferences {action:get|set|add|remove|accept|reject}` the person's
  // preference rules; accept / reject decide on one Hands suggested (review: never used before accepted)
  'preferences',
  // Hands Live (lib/speech/live.mjs, WIRING.md 1): `live {action}` the realtime voice session, overlay only
  'live',
  // trace.v1 (Experiment A, lib/trace.mjs): `trace {ev, ...}` what Voice heard and said, fire and forget;
  // the reply is always {} (an engine from before it answers INVALID_REQUEST, which Voice ignores)
  'trace',
]);

/** `trace.ev` values a head may send (Voice patch level 7). */
export const TRACE_HEAD_EVENTS = freeze(['turn.final', 'said']);
/** `trace.text` at most this many characters (the person's words; kept on the desktop profile only). */
export const TRACE_TEXT_CHARS = 500;

/** `listen.action` values: start recording, stop and use it, or throw it away. */
export const LISTEN_ACTIONS = freeze(['start', 'stop', 'cancel']);
/** `live.action` values (Hands Live): start or resume a session, pause it, resume it, end it (or stop the run). */
export const LIVE_ACTIONS = freeze(['start', 'pause', 'resume', 'end']);
/** `status.speech.live` values: the realtime voice session's state. */
export const LIVE_STATES = freeze(['off', 'connecting', 'live', 'paused', 'rotating', 'fallback']);
/** `status.speech.pending_confirm.summary`: the spoken start or change waiting for a yes, at most this many characters. */
export const PENDING_CONFIRM_MAX = 240;
/** `status.speech.state` values. */
export const SPEECH_STATES = freeze(['idle', 'listening', 'transcribing', 'speaking', 'error']);
/** `status.speech.heard`: the last transcript, at most this many characters. */
export const SPEECH_HEARD_MAX = 300;

/** Error codes (§3.2) plus framing and phase-2 brain codes. */
export const ERROR_CODES = freeze([
  'HANDS_OFF', 'HANDS_BUSY', 'HANDS_RATE', 'HANDS_DISABLED', 'MODE_NOT_ALLOWED', 'SITE_NOT_ALLOWED',
  'NOT_A_DEMO_WINDOW', 'CDP_GATE', 'CDP_OVERSIZE', 'WINDOW_CLOSED', 'NO_TARGET', 'COVERED',
  'TARGET_CHANGED', 'MAX_STEPS', 'MAX_TOKENS', 'NET_BLOCKED', 'BLOCKED_FILE_CHOOSER', 'NEW_TARGET',
  'ERP_NO_FRESH_TOUCH', 'ERP_TIER', 'wrong_origin', 'PROVIDER', 'NO_PENDING_PROMPT', 'TOUCH_ONLY',
  'NOT_OVERLAY', 'BAD_NONCE', 'UI_TAKEN', 'ANSWER_STALE', 'MEDIA_PLAYING', 'NOT_ALLOWED',
  'INVALID_REQUEST',
  // additions
  'NO_RUN',              // run id does not name the current run
  'ACT_FAILED',          // 3 failed acts in a row (loop)
  'FRAME_TOO_LARGE',     // line over MAX_FRAME
  'BAD_JSON',            // line is not JSON
  'PROVIDER_UNAVAILABLE',// brain not built / not installed
  'BRAIN_NOT_ALLOWED',   // subscription brain in public audience (§13)
  'TERMS_NOT_ACCEPTED',  // no matching brain-terms.jsonl acceptance
  'LOW_MEMORY',          // subscription brain refused below SUBSCRIPTION_MIN_AVAIL_MB
  'NOT_IN_MODE',         // wave 1: the target window is not reachable in the current access mode
  'IMAGE_REFUSED',       // wave 1: a screenshot was refused (ERP, deny list, password); the run goes on by text
  // wave 2 (design/WAVE2.md §7)
  'PRESET_LIMIT',        // the current preset refuses this start (Hands mode, a voice start, the source)
  'CONNECTOR_SIGNED_OUT',// a Canva/Miro connector needs signing in (again)
  'SIGN_IN_TIMEOUT',     // the person did not finish the connector sign-in in 5 minutes
  'SIGN_IN_FAILED',      // the connector sign-in failed (no helper, wrong sign-in host, kiosk before on-site)
  // wave 3 (WAVE3.md §1.6)
  'STEER_FULL',          // STEER_MAX_PENDING instructions are already waiting
  'INTERNAL',
]);

/**
 * Refusal reasons a preset gives (design/WAVE2.md §1.1): `NOT_IN_MODE` (preset_app, preset_workspace),
 * `PRESET_LIMIT` (preset_mode, preset_voice, preset_source, preset_unknown) and a raised step's
 * `block` (preset_staff, preset_approvals).
 */
export const PRESET_REASONS = freeze(['preset_app', 'preset_workspace', 'preset_mode', 'preset_voice', 'preset_staff', 'preset_approvals', 'preset_unknown', 'preset_source']);
/** A step refused by a business rule (§3.3): `policy:<rule id>`, or `policy` for a rule without an id. */
export const POLICY_REASON_RE = /^policy(:[a-z0-9-]{1,40})?$/;
/** Preset ids on the wire: the built-ins or an owner preset `c-<a-z0-9->`. */
export const PRESET_ID_RE = /^(lockdown|browser|presenter|staff_desktop|desktop|open|c-[a-z0-9][a-z0-9-]{0,29})$/;
/** Longest preset label the overlay chip shows (§6); a longer one falls back to the access words. */
export const PRESET_LABEL_MAX = 32;
/** Saved-step procedure ids (§2.1). */
export const PROCEDURE_ID_RE = /^p_[0-9a-f]{12}$/;
/** What a `memory` request may do, and what a `connector` request may do (§7). */
export const MEMORY_ACTIONS = freeze(['list', 'save', 'discard', 'forget']);
export const CONNECTOR_ACTIONS = freeze(['list', 'sign_in', 'sign_out']);
/** `preferences` actions and limits (memory/preferences.mjs checks every rule again). */
export const PREFERENCE_ACTIONS = freeze(['get', 'set', 'add', 'remove', 'accept', 'reject']);
/** A rule's status (2026-12-26 review): one Hands suggested waits for the person to accept it. */
export const PREFERENCE_STATUSES = freeze(['active', 'suggested']);
export const PREFERENCE_SOURCES = freeze(['user', 'hands']);
export const PREFERENCE_ID_RE = /^pf_[0-9a-f]{8}$/;
const PREF_TEXT_MAX = 300;
const PREF_RULES_MAX = 100;

// ---------------------------------------------------------------- limits

export const CONFIRM_TIMEOUT_S = 45;
export const PAUSE_TIMEOUT_S = 30;
export const QUESTION_TIMEOUT_S = 60;
export const GUIDE_WAIT_S = 60;
/** Overlay glide default when the hello leaves it out (ux.md §5.1), and the most it may ask for. */
export const DEFAULT_GLIDE_MS = 400;
export const MAX_GLIDE_MS = 2000;
/** The engine waits glide_ms + this before a Do input, so the pointer lands first (ux.md §5.1). */
export const GLIDE_SETTLE_MS = 80;
/** At most this many reserved rects from the overlay. */
export const MAX_RESERVED = 8;
/**
 * 2026-12-28: Maslow Voice's orb layer is full-screen and mostly see-through. The patched orb
 * reports the rects it draws and takes input in (layer px, at most MAX_VOICE_RECTS) through the
 * overlay's `ui {voice}` notice; a report older than VOICE_AREAS_MAX_AGE_MS no longer counts.
 */
export const MAX_VOICE_RECTS = 16;
export const VOICE_AREAS_MAX_AGE_MS = 2500;
/** Where a target's centre is put when it has to be scrolled clear of reserved rects (ux.md §3), panel px. */
export const REVEAL_BAND = Object.freeze([260, 560]);
export const MAX_STEPS = 25;
export const MAX_FRAME = 65536;
export const UI_HEARTBEAT_MS = 2000;
export const UI_SILENCE_MS = 6000;
export const CATCHER_CAP_S = 120;
export const CARD_TAP_GUARD_MS = 600;
export const SAY_MAX_WORDS = 8;
/** wave 3 §2.2: the separate answer on done/fail, for captions and (non-ERP runs only) Voice. */
export const ANSWER_MAX_WORDS = 60;
export const ANSWER_MAX_CHARS = 420;
/** wave 3 §1.6: one steer instruction, and how many may wait. */
export const STEER_MAX_CHARS = 500;
export const STEER_MAX_PENDING = 3;
/** wave 3 §1.5: one wait, and all waits in a run. */
export const WAIT_MAX_S = 30;
export const WAIT_RUN_MAX_S = 120;
export const VOICE_ANSWER_MAX_WORDS = 6;
export const MAX_RUNS_PER_HOUR = 30;
/** (guess value, tune in H11) */
export const MAX_TOKENS_PER_RUN = 60000;
export const CHECK_PROVIDER_MIN_S = 30;
export const RUN_HARD_CAP_S = 600;
export const VISITOR_IDLE_S = 90;
export const ERP_FRESH_TOUCH_S = 60;
export const STATUS_HEARTBEAT_S = 10;
export const STATUS_STALE_S = 30;
export const MAX_GOAL_CHARS = 2000;
export const MAX_ALLOWED_SITES = 20;
export const MAX_FAILED_ACTS = 3;
/** Staff (operator) audience falls back to public after this long without a touch (guess, subscription-brain.md). */
export const STAFF_IDLE_S = 300;
/**
 * Hard maximum of one staff session, touches or not (decisions.md R2#9): then
 * the router signs the operator out and Hub asks them to sign in again.
 */
export const STAFF_MAX_S = 4 * 3600;
/**
 * The only option labels a question card may show besides names on the current
 * page snapshot (decisions.md R2#10). Model free text never reaches a card.
 */
export const QUESTION_FIXED_OPTIONS = freeze(['Yes', 'No', 'Cancel']);
/** Fixed question-card titles (decisions.md R2#10): never the model's `say`. */
export const QUESTION_TITLES = Object.freeze({ page: 'Which one do you mean?', fixed: 'Please choose an answer.' });
/** A subscription brain needs this much MemAvailable (§13). */
export const SUBSCRIPTION_MIN_AVAIL_MB = 2048;
/** `--effort` values claude-code takes (`claude --help`, 2.1.304); the owner's runs default to low (evals 2026-12-26). */
export const CLAUDE_EFFORTS = freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const CLAUDE_EFFORT_DEFAULT = 'low';
/**
 * Model ids the subscription CLIs serve today (evals 2026-12-26; config/model-catalog.json lists
 * them for Hub). Settings take any MODEL_RE id for these brains, so a newer one needs no release.
 */
export const CLAUDE_CODE_MODELS = freeze(['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'sonnet', 'opus', 'haiku']);
export const CODEX_MODELS = freeze(['gpt-6-luna', 'gpt-5.6-terra']);
/**
 * WAVE1 §3.3: an overlay answer, pause or resume that arrives while Hands injects input, or this
 * long after it, is refused, so an injected click can never count as a finger.
 */
export const INJECT_GUARD_MS = 300;
/** WAVE1 §3.3: the cursor poll during a desktop run; a move over CURSOR_MOVE_PX pauses the run. */
export const CURSOR_POLL_MS = 200;
export const CURSOR_MOVE_PX = 2;
/** WAVE1 §1.4: how long the overlay hides its Drop and marks for one screen capture. */
export const SHOT_HIDE_MS = 120;
/** CDP client refuses messages above this (Lane 1). */
export const CDP_MAX_MESSAGE = 16 * 1024 * 1024;

// ---------------------------------------------------------------- ids

export const RUN_ID_RE = /^r-[0-9a-f]{8}$/;
export const CONFIRM_ID_RE = /^c[0-9]{1,4}$/;
export const QUESTION_ID_RE = /^q[0-9]{1,4}$/;
export const OPTION_ID_RE = /^o[0-9]{1,3}$/;
export const NONCE_RE = /^[0-9a-f]{32}$/;

/** `r-` + 8 hex. */
export function newRunId() {
  return 'r-' + randomBytes(4).toString('hex');
}

/** 128-bit nonce, 32 hex, sent only to the overlay connection. */
export function newNonce() {
  return randomBytes(16).toString('hex');
}

// ---------------------------------------------------------------- replies

const REQ_ID_OK = (id) =>
  (typeof id === 'string' && id.length <= 64) || (Number.isSafeInteger(id) && id >= 0);

/**
 * Success reply.
 * @param {object} result
 * @param {string|number} [id] echoed request id
 */
export function reply(result = {}, id) {
  const out = { v: V, ok: true, result };
  if (id !== undefined && REQ_ID_OK(id)) out.id = id;
  return out;
}

/**
 * Error reply. `message` is plain text, capped at 200 chars; never put secrets,
 * URLs with paths or page text in it.
 * @param {string} code one of ERROR_CODES
 * @param {string} [message]
 * @param {string|number} [id]
 */
export function replyError(code, message = '', id) {
  const c = ERROR_CODES.includes(code) ? code : 'INTERNAL';
  const m = String(message ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200);
  const out = { v: V, ok: false, error: { code: c, message: m } };
  if (id !== undefined && REQ_ID_OK(id)) out.id = id;
  return out;
}

// ---------------------------------------------------------------- validation

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStr = (x, max) => typeof x === 'string' && x.length <= max;

class Invalid extends Error {}
const fail = (msg) => {
  throw new Invalid(msg);
};
function str(obj, key, max, { required = false, min = 0, re } = {}) {
  const v = obj[key];
  if (v === undefined) {
    if (required) fail(`${key} is required`);
    return undefined;
  }
  if (!isStr(v, max) || v.length < min) fail(`${key} must be a string of ${min}-${max} chars`);
  if (re && !re.test(v)) fail(`${key} is malformed`);
  return v;
}
function oneOf(obj, key, list, { required = false } = {}) {
  const v = obj[key];
  if (v === undefined) {
    if (required) fail(`${key} is required`);
    return undefined;
  }
  if (!list.includes(v)) fail(`${key} must be one of ${list.join('|')}`);
  return v;
}
function bool(obj, key, { required = false } = {}) {
  const v = obj[key];
  if (v === undefined) {
    if (required) fail(`${key} is required`);
    return undefined;
  }
  if (typeof v !== 'boolean') fail(`${key} must be a boolean`);
  return v;
}
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const finiteIn = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
/** Overlay reserved rects (§3.4, ux.md §3): at most MAX_RESERVED panel-px rects, rounded. */
function rects(obj, key, max = MAX_RESERVED) {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > max) fail(`${key} must be a list of at most ${max} rects`);
  return v.map((r) => {
    if (!isObj(r) || !['x', 'y'].every((k) => finiteIn(r[k], -10000, 10000)) || !['w', 'h'].every((k) => finiteIn(r[k], 0, 10000))) {
      fail(`${key} has a malformed rect`);
    }
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) };
  });
}
const VOICE_MONITOR_RE = /^[A-Za-z0-9._-]{1,40}$/;
/**
 * The Voice orb's areas (2026-12-28), from the overlay's `ui` notice: null withdraws them, else
 * {monitor, w, h, rects}: the layer's monitor and logical size, and its rects in layer px.
 */
function voiceAreas(obj) {
  const v = obj.voice;
  if (v === undefined || v === null) return v;
  if (!isObj(v)) fail('voice must be an object or null');
  const monitor = str(v, 'monitor', 40, { required: true, re: VOICE_MONITOR_RE });
  if (!finiteIn(v.w, 1, 10000) || !finiteIn(v.h, 1, 10000)) fail('voice size is malformed');
  if (v.rects === undefined) fail('voice.rects is required');
  return { monitor, w: Math.round(v.w), h: Math.round(v.h), rects: rects(v, 'rects', MAX_VOICE_RECTS) };
}
/** The overlay's `hello` (ux.md §7): glide time, screen, reserved rects, reduced motion. */
function helloBody(h) {
  if (!isObj(h)) fail('hello must be an object');
  if (h.glide_ms !== undefined && !(Number.isInteger(h.glide_ms) && h.glide_ms >= 0 && h.glide_ms <= MAX_GLIDE_MS)) {
    fail(`hello.glide_ms must be an integer 0-${MAX_GLIDE_MS}`);
  }
  let screen;
  if (h.screen !== undefined) {
    if (!isObj(h.screen) || !finiteIn(h.screen.w, 1, 10000) || !finiteIn(h.screen.h, 1, 10000)) fail('hello.screen is malformed');
    screen = { w: Math.round(h.screen.w), h: Math.round(h.screen.h) };
  }
  return clean({
    glide_ms: h.glide_ms,
    screen,
    reserved: rects(h, 'reserved'),
    reduced_motion: bool(h, 'reduced_motion'),
  });
}
const RUN_OR_STAR = /^(r-[0-9a-f]{8}|\*)$/;

/** Per-op body validators; each returns the normalized body (unknown keys dropped). */
const BODY = {
  start(o) {
    const goal = str(o, 'goal', MAX_GOAL_CHARS, { required: true, min: 1 });
    if (!goal.trim()) fail('goal is empty');
    const origin = o.origin;
    if (!isObj(origin)) fail('origin is required');
    const by = oneOf(origin, 'by', SOURCES, { required: true });
    const surface = oneOf(origin, 'surface', TYPED_SURFACES);
    if (surface !== undefined && by !== 'typed') fail('origin.surface is only for typed goals');
    return clean({
      goal,
      mode: oneOf(o, 'mode', MODES, { required: true }),
      target: oneOf(o, 'target', ['demo']) ?? 'demo',
      // connections v1 (H6): Hub's helper says so only when Hub's own shell ran it (hands.py
      // hub_caller); the engine still checks the peer is that helper
      owner: bool(o, 'owner'),
      origin: clean({
        by,
        surface,
        session: str(origin, 'session', 128),
        turn: str(origin, 'turn', 128),
      }),
    });
  },
  answer(o) {
    const run = str(o, 'run', 10, { required: true, re: RUN_ID_RE });
    const hasC = o.confirm !== undefined;
    const hasQ = o.question !== undefined;
    if (hasC === hasQ) fail('answer needs exactly one of confirm or question');
    if (hasC) {
      const out = {
        run,
        confirm: str(o, 'confirm', 5, { re: CONFIRM_ID_RE }),
        allow: bool(o, 'allow', { required: true }),
        nonce: str(o, 'nonce', 32, { re: NONCE_RE }),
        by: oneOf(o, 'by', ['touch', 'voice', 'cli']),
        turn_id: str(o, 'turn_id', 128),
        utterance_words: undefined,
        heard_at: undefined,
      };
      if (o.heard_at !== undefined) {
        if (!Number.isFinite(o.heard_at) || o.heard_at < 0) fail('heard_at must be epoch ms');
        out.heard_at = o.heard_at;
      }
      if (o.utterance_words !== undefined) {
        if (!Number.isSafeInteger(o.utterance_words) || o.utterance_words < 0) fail('utterance_words must be an integer');
        out.utterance_words = o.utterance_words;
      }
      if (out.by === 'voice' && (out.turn_id === undefined || out.heard_at === undefined)) {
        fail('voice answers need turn_id and heard_at');
      }
      return clean(out);
    }
    const hasOpt = o.option !== undefined;
    const hasText = o.text !== undefined;
    if (hasOpt === hasText) fail('question answer needs exactly one of option or text');
    return clean({
      run,
      question: str(o, 'question', 5, { re: QUESTION_ID_RE }),
      option: str(o, 'option', 4, { re: OPTION_ID_RE }),
      text: str(o, 'text', 500, { min: 1 }),
      by: oneOf(o, 'by', ['touch', 'voice', 'cli', 'mcp']),
    });
  },
  pause: runControl,
  resume: runControl,
  stop: runControl,
  status: () => ({}),
  subscribe(o) {
    const ui = bool(o, 'ui');
    if (o.hello !== undefined && !isObj(o.hello)) fail('hello must be an object');
    if (o.hello !== undefined && !ui) fail('hello is only for ui subscribers');
    return clean({
      run: str(o, 'run', 10, { required: true, re: RUN_OR_STAR }),
      ui,
      hello: o.hello === undefined ? undefined : helloBody(o.hello),
    });
  },
  kill: (o) => clean({ reason: str(o, 'reason', 64) }),
  reload: () => ({}),
  check_provider: () => ({}),
  sign_in_env: () => ({}),
  // §3.4: the overlay's reserved rects changed (orb moved, card size changed).
  // 2026-12-28: and the Voice orb's areas (its layer is full-screen; only these cover).
  ui: (o) => clean({ reserved: rects(o, 'reserved'), voice: voiceAreas(o) }),
  access(o) {
    return clean({ mode: oneOf(o, 'mode', ACCESS_MODES, { required: true }), unlocked: bool(o, 'unlocked') });
  },
  // wave 2 (design/WAVE2.md §1.2, §2.2, §3.3, §4.2)
  preset(o) {
    return clean({ id: str(o, 'id', 32, { required: true, re: PRESET_ID_RE }), unlocked: bool(o, 'unlocked') });
  },
  memory(o) {
    const action = oneOf(o, 'action', MEMORY_ACTIONS, { required: true });
    const id = str(o, 'id', 14, { re: PROCEDURE_ID_RE });
    const appId = str(o, 'appId', 300, { min: 1 });
    if (appId !== undefined && !/^(cls:|web:|mcp:)[^\u0000-\u001f\u007f]{1,290}$/.test(appId)) fail('appId must be an app id');
    if ((action === 'save' || action === 'discard') && !id) fail(`${action} needs id`);
    if (action === 'forget' && !id === !appId) fail('forget needs exactly one of id or appId');
    return clean({ action, id, appId, status: oneOf(o, 'status', ['pending', 'saved']) });
  },
  policies: (o) => clean({ reload: bool(o, 'reload') }),
  // wave 3 §1.6. Over STEER_MAX_CHARS (outer spaces not counted) is refused, never cut (R1-F8).
  steer(o) {
    const run = str(o, 'run', 10, { required: true, re: RUN_ID_RE });
    if (typeof o.text !== 'string') fail('text is required');
    const text = o.text.trim();
    if (!text) fail('text is empty');
    if (text.length > STEER_MAX_CHARS) fail(`text must be at most ${STEER_MAX_CHARS} chars`);
    return clean({ run, text, by: oneOf(o, 'by', STEER_BY) ?? 'cli', owner: bool(o, 'owner') });
  },
  listen: (o) => ({ action: oneOf(o, 'action', LISTEN_ACTIONS, { required: true }) }),
  live: (o) => ({ action: oneOf(o, 'action', LIVE_ACTIONS, { required: true }) }),
  // trace.v1: counts, ids and flags; `text` only from the Voice daemon on a desktop (engine.mjs)
  trace(o) {
    const count = (k) => {
      if (o[k] === undefined) return undefined;
      if (!Number.isSafeInteger(o[k]) || o[k] < 0 || o[k] > 1_000_000) fail(`${k} must be a small integer`);
      return o[k];
    };
    let heardAt;
    if (o.heard_at !== undefined) {
      if (!Number.isFinite(o.heard_at) || o.heard_at < 0) fail('heard_at must be epoch ms');
      heardAt = o.heard_at;
    }
    return clean({
      ev: oneOf(o, 'ev', TRACE_HEAD_EVENTS, { required: true }),
      turn: str(o, 'turn', 128),
      session: str(o, 'session', 128),
      heard_at: heardAt,
      typed: bool(o, 'typed'),
      interrupted: bool(o, 'interrupted'),
      mode: str(o, 'mode', 24, { re: /^[a-z0-9_]{1,24}$/ }),
      chars: count('chars'),
      words: count('words'),
      text: str(o, 'text', TRACE_TEXT_CHARS),
      patch: count('patch'),
      voice: str(o, 'voice', 24, { re: /^[0-9A-Za-z._+-]{1,24}$/ }),
    });
  },
  preferences(o) {
    const action = oneOf(o, 'action', PREFERENCE_ACTIONS, { required: true });
    const rule = (r) => clean({
      id: str(r, 'id', 11, { re: PREFERENCE_ID_RE }),
      when: str(r, 'when', PREF_TEXT_MAX, { required: true, min: 1 }),
      use: str(r, 'use', PREF_TEXT_MAX, { required: true, min: 1 }),
      note: str(r, 'note', PREF_TEXT_MAX),
      status: oneOf(r, 'status', PREFERENCE_STATUSES),
      source: oneOf(r, 'source', PREFERENCE_SOURCES),
    });
    if (action === 'add') return { action, ...rule({ when: o.when, use: o.use, note: o.note }) };
    if (action === 'remove' || action === 'accept' || action === 'reject') return { action, id: str(o, 'id', 11, { required: true, re: PREFERENCE_ID_RE }) };
    if (action === 'set') {
      if (!Array.isArray(o.rules) || o.rules.length > PREF_RULES_MAX) fail(`rules must be a list of at most ${PREF_RULES_MAX}`);
      return { action, rules: o.rules.map((r) => (isObj(r) ? rule(r) : fail('each rule must be an object'))) };
    }
    return { action };
  },
  connector(o) {
    const action = oneOf(o, 'action', CONNECTOR_ACTIONS, { required: true });
    const id = str(o, 'id', 24, { re: /^[a-z0-9][a-z0-9-]{0,23}$/ });
    if (action !== 'list' && !id) fail(`${action} needs id`);
    return clean({ action, id });
  },
  grants(o) {
    const forget = str(o, 'forget', 300, { min: 1 });
    if (forget !== undefined && forget !== 'all' && !/^(cls:|web:)[^\u0000-\u001f\u007f]{1,290}$/.test(forget)) fail('forget must be an app id or all');
    return clean({ forget });
  },
  audience(o) {
    const audience = oneOf(o, 'audience', REQUEST_AUDIENCES, { required: true });
    const out = clean({
      audience,
      operator: str(o, 'operator', 60, { min: 1 }),
      provider: oneOf(o, 'provider', PROVIDERS),
    });
    if (audience === 'staff' && (!out.operator || !out.provider)) fail('staff needs operator and provider');
    if (audience === 'public' && (out.operator || out.provider)) fail('public takes no operator or provider');
    return out;
  },
};

function runControl(o) {
  return clean({
    run: str(o, 'run', 10, { required: true, re: RUN_ID_RE }),
    by: oneOf(o, 'by', STOP_BY),
    reason: str(o, 'reason', 64),
  });
}

/**
 * Validate a decoded request. Checks `v`, `op`, the optional correlation `id`
 * and the op's body (types, lengths, enums, id formats). It does not decide
 * authorization: who may answer, resume or take the ui role is RunManager's job,
 * and a `by:"touch"` sent by a client is ignored there (§3.4).
 * @param {unknown} obj
 * @returns {{ok:true, req:{op:string, id?:string|number} & Record<string, unknown>} | {ok:false, error:{code:'INVALID_REQUEST', message:string}}}
 */
export function validateRequest(obj) {
  try {
    if (!isObj(obj)) fail('request must be a JSON object');
    if (obj.v !== V) fail('v must be 1');
    if (typeof obj.op !== 'string' || !OPS.includes(obj.op)) fail('unknown op');
    if (obj.id !== undefined && !REQ_ID_OK(obj.id)) fail('id must be a short string or integer');
    const body = BODY[obj.op](obj);
    const req = { op: obj.op, ...body };
    if (obj.id !== undefined) req.id = obj.id;
    return { ok: true, req };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, error: { code: 'INVALID_REQUEST', message: e.message } };
    throw e;
  }
}

// ---------------------------------------------------------------- framing

/**
 * One message as a JSON line. Adds `v` when missing.
 * @param {object} obj
 * @returns {string}
 * @throws {RangeError} when the line would exceed MAX_FRAME bytes
 */
export function encodeLine(obj) {
  const line = JSON.stringify(obj.v === undefined ? { v: V, ...obj } : obj) + '\n';
  if (Buffer.byteLength(line) > MAX_FRAME) throw new RangeError('FRAME_TOO_LARGE');
  return line;
}

/**
 * Incremental JSON-lines decoder over a byte stream. Splits on `\n` at byte
 * level, so a UTF-8 character split across chunks is fine. A line longer than
 * `maxFrame` (including its newline) is dropped whole and reported once as
 * `{error:'FRAME_TOO_LARGE'}`; the decoder resyncs at the next newline.
 * Empty lines are ignored.
 */
export class LineDecoder {
  /** @param {{maxFrame?: number}} [opts] */
  constructor({ maxFrame = MAX_FRAME } = {}) {
    this.maxFrame = maxFrame;
    /** @type {Buffer[]} */
    this.parts = [];
    this.size = 0;
    this.skipping = false;
  }

  /**
   * @param {Buffer|string} chunk
   * @returns {Array<{msg: unknown} | {error: 'FRAME_TOO_LARGE'|'BAD_JSON'}>}
   */
  push(chunk) {
    let buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    const out = [];
    while (buf.length) {
      const nl = buf.indexOf(0x0a);
      const piece = nl === -1 ? buf : buf.subarray(0, nl);
      if (!this.skipping) {
        // +1 counts the newline itself against the frame limit
        if (this.size + piece.length + (nl === -1 ? 0 : 1) > this.maxFrame) {
          this.skipping = true;
          this.parts = [];
          this.size = 0;
          out.push({ error: 'FRAME_TOO_LARGE' });
        } else {
          this.parts.push(piece);
          this.size += piece.length;
        }
      }
      if (nl === -1) break;
      if (!this.skipping) {
        const line = Buffer.concat(this.parts, this.size).toString('utf8');
        if (line.trim()) out.push(parseLine(line));
      }
      this.parts = [];
      this.size = 0;
      this.skipping = false;
      buf = buf.subarray(nl + 1);
    }
    return out;
  }

  /** Bytes buffered for an unfinished line. */
  get pending() {
    return this.size;
  }
}

function parseLine(line) {
  try {
    return { msg: JSON.parse(line) };
  } catch {
    return { error: 'BAD_JSON' };
  }
}
