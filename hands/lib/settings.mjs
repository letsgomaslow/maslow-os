// Settings reader and validator (DESIGN.md §2 Lane 4, §4.1, §8.4; design/hub.md §5.1).
//
// Only Hub writes settings.json. The engine reads it at start, on watch events
// during a run, and again before every act. Anything it cannot fully validate,
// or that sits below the compiled-in floor, disables Hands (`settingsError`).

import * as nodeFs from 'node:fs';
import { dirname, basename } from 'node:path';
import { settingsPath, enabledFlag, isPackagedInstall } from './paths.mjs';
import {
  MODES, PROVIDERS, PROVIDER_INFO, DATA_TIERS, CATEGORIES, RISK_LEVELS, MAX_ALLOWED_SITES,
  MODEL_RE, OPENROUTER_MODEL_RE, GROQ_MODEL_RE, LOCAL_MODEL_RE,
  OPENROUTER_REASONING_EFFORTS, OPENROUTER_MAX_TOKENS_MIN, OPENROUTER_MAX_TOKENS_MAX, CLAUDE_EFFORTS,
} from './protocol.mjs';
import { floorViolations, hardDenyReason, DENY_SCHEMES, RESERVED_LOCAL_PORTS, isLoopbackHost } from './risk/floor.mjs';
import { PROFILES, validateAccess, validateBudgets, kioskToggleOn } from './access/modes.mjs';
import { validateMcpServers } from './mcpc/registry.mjs';
import { validatePresets, defaultsPresets } from './access/presets.mjs';
import { orbSettingProblems } from './access/orb-policy.mjs';
import { PAGE_TEXT_DEFAULTS } from './cdp/pagetext.mjs';
import { validModelId, DEFAULT_OPENROUTER_MODEL } from './providers/openrouter.mjs';

/** Local model server kinds and their default ports (WAVE3 §3.2; providers/local.mjs LOCAL_KINDS agrees). */
export const LOCAL_ENDPOINT_KINDS = Object.freeze(['ollama', 'llamacpp', 'lmstudio']);

/** Largest settings file the engine will parse. */
export const MAX_SETTINGS_BYTES = 64 * 1024;

const TOP_KEYS = new Set(['schemaVersion', 'enabled', 'mode', 'allowedSites', 'provider', 'staffProvider',
  'confirmByVoice', 'killSwitch', 'policy', 'revision', 'updatedAt', 'updatedBy',
  // wave 1 (WAVE1-FULL-PRODUCT.md §1.1): device profile, access modes, perception, budgets, MCP, knowledge
  'profile', 'access', 'perception', 'budgets', 'mcpServers', 'knowledge',
  // wave 2 (design/WAVE2.md §7): operating-mode presets, saved steps, business rules
  'presets', 'memory', 'policies',
  // wave 3 (design/WAVE3.md §0): write gate per profile, orb, optional split brain
  'writeGate', 'orb', 'brainSplit',
  // wave 4 (decisions.md 2026-12-23 12:45): Open mode's confirmation floor, off unless true
  'openAsk',
  // HUB-PLAN-2026-12-24 Phase 4: push-to-talk through OpenRouter (desktop only)
  'speech',
  // owner 2026-12-26: the API brain a run takes when the owner's subscription brain cannot start
  'backupProvider']);

/** `memory.review` values (WAVE2 §2.2): Hub's Save/Discard, or saved after the run (desktops). */
export const MEMORY_REVIEW = Object.freeze(['hub', 'self']);

/** `perception` keys and their types (WAVE1 §1.1, §2.4). `maxEdge`'s range is a floor rule. */
export const PERCEPTION_KEYS = Object.freeze({
  images: 'boolean', maxEdge: 'number', som: 'boolean', verifyClicks: 'boolean',
  // reserved, must stay false in wave 1 (§2.4)
  nativeComputerUse: 'boolean',
  // the owner's laptop test: does the subscription CLI pass MCP image content to the model? (§9)
  subscriptionImages: 'boolean',
  // wave 3 §1.1: page text budget in tokens, 0..PAGE_TEXT_DEFAULTS.cap (0 = no page text)
  pageTextTokens: 'number',
});

/**
 * Final judge F2 (2026-12-22): page caps while a free Groq brain may read the page (the Hands
 * brain, or the fast-step brain). Groq's free rows allow about 8K tokens a minute, and one desktop
 * step with the full page is 8 to 10 thousand. Applies to every run while such a brain is set.
 */
export const FREE_BRAIN_PERCEPTION = Object.freeze({ pageTextTokens: 1000, maxElements: 60 });

/** FREE_BRAIN_PERCEPTION when a free Groq brain is configured, else null. */
export function freeBrainPerception(s) {
  const rows = [s?.provider, s?.brainSplit?.enabled === true ? s.brainSplit.step : null];
  return rows.some((r) => r?.name === 'groq' && r.dataTier !== 'paid') ? FREE_BRAIN_PERCEPTION : null;
}

/**
 * The page budget a snapshot uses: the profile's (or owner's) page text, capped while a free Groq
 * brain is configured (`maxElements` only then; otherwise the snapshot's own default).
 * @returns {{pageTextTokens:number, maxElements?:number}}
 */
export function snapshotBudget(s) {
  const pageTextTokens = wideSettings(s).perception.pageTextTokens;
  const cap = freeBrainPerception(s);
  return cap ? { pageTextTokens: Math.min(pageTextTokens, cap.pageTextTokens), maxElements: cap.maxElements } : { pageTextTokens };
}

/** Wave 1 settings as the engine reads them, with the defaults filled in. */
export function wideSettings(s) {
  const p = s?.perception ?? {};
  return {
    profile: PROFILES.includes(s?.profile) ? s.profile : 'kiosk',
    perception: {
      images: p.images !== false,
      maxEdge: Number.isInteger(p.maxEdge) ? p.maxEdge : 1280,
      som: p.som !== false,
      verifyClicks: p.verifyClicks !== false,
      // E1 (2026-12-26): on by default for a desktop (the owner's plan brain sees one screenshot a
      // step, as the evals relied on); off on a kiosk unless set. The kiosk flag makes profile kiosk.
      subscriptionImages: typeof p.subscriptionImages === 'boolean' ? p.subscriptionImages : s?.profile === 'desktop',
      // wave 3 §1.1: 1500 kiosk, 3000 desktop unless the owner set it
      pageTextTokens: Number.isInteger(p.pageTextTokens) ? p.pageTextTokens
        : PAGE_TEXT_DEFAULTS[s?.profile === 'desktop' ? 'desktop' : 'kiosk'],
    },
    // 2026-12-26: extra folders (an Obsidian vault) indexed as notes; knowledge/kb extraKbDirs checks them again
    knowledge: { enabled: s?.knowledge?.enabled !== false, extraDirs: Array.isArray(s?.knowledge?.extraDirs) ? s.knowledge.extraDirs : [] },
    mcpServers: Array.isArray(s?.mcpServers) ? s.mcpServers : [],
    // wave 2 (WAVE2 §1.2, §2.2, §3.3)
    presets: isObj(s?.presets) ? s.presets : defaultsPresets(PROFILES.includes(s?.profile) ? s.profile : 'kiosk'),
    memory: memoryOf(s),
    policies: { enabled: s?.policies?.enabled !== false },
  };
}

/**
 * Saved steps as the engine reads them (WAVE2 §2.2): on by default; review `hub` on a kiosk
 * (the floor fixes it) and `self` by default on a desktop.
 * @param {object} s settings
 * @returns {{enabled:boolean, review:'hub'|'self'}}
 */
export function memoryOf(s) {
  const kiosk = s?.profile !== 'desktop';
  const want = s?.memory?.review;
  const review = kiosk ? 'hub' : MEMORY_REVIEW.includes(want) ? want : 'self';
  return { enabled: s?.memory?.enabled !== false, review };
}

/**
 * HUB-PLAN-2026-12-24 Phase 4: the `speech` block's defaults. Speech is off unless the owner turns
 * it on, and never on a kiosk (speechOf forces it off there, whatever the file says).
 */
export const SPEECH_DEFAULTS = Object.freeze({
  enabled: false,
  sttModel: 'openai/whisper-large-v3-turbo',
  ttsModel: 'google/gemini-3.8-flash-tts',
  voice: null,
  speakResults: true,
  maxSeconds: 30,
});
/** `speech.maxSeconds` range: a hard cap on one recording. */
export const SPEECH_MAX_SECONDS = Object.freeze({ min: 5, max: 60 });
/** `speech.voice`: a provider voice name, or null for the model's default. */
const SPEECH_VOICE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** Speech model ids are checked like the brain's (providers/openrouter.mjs validModelId). */
const speechModelOk = (m) => typeof m === 'string' && OPENROUTER_MODEL_RE.test(m) && !m.endsWith(':free');

/**
 * The `speech` block as the engine reads it, defaults filled in. `enabled` is false unless the
 * profile is `desktop`; the Omarchy kiosk flag is checked by the caller (lib/speech/index.mjs).
 * A value that does not validate falls back to its default (validate() refuses such a file anyway).
 * @param {object} s settings
 * @returns {{enabled:boolean, sttModel:string, ttsModel:string, voice:string|null, speakResults:boolean, maxSeconds:number}}
 */
export function speechOf(s) {
  const sp = isObj(s?.speech) ? s.speech : {};
  const d = SPEECH_DEFAULTS;
  const okSecs = Number.isFinite(sp.maxSeconds) && sp.maxSeconds >= SPEECH_MAX_SECONDS.min && sp.maxSeconds <= SPEECH_MAX_SECONDS.max;
  return {
    enabled: s?.profile === 'desktop' && sp.enabled === true,
    sttModel: speechModelOk(sp.sttModel) ? sp.sttModel : d.sttModel,
    ttsModel: speechModelOk(sp.ttsModel) ? sp.ttsModel : d.ttsModel,
    voice: typeof sp.voice === 'string' && SPEECH_VOICE_RE.test(sp.voice) ? sp.voice : null,
    speakResults: sp.speakResults !== false,
    maxSeconds: okSecs ? Math.floor(sp.maxSeconds) : d.maxSeconds,
  };
}

/**
 * Problems with a `speech` block, empty when it is fine or absent. A kiosk may carry the block:
 * speechOf forces it off there, so a Hub that writes one never disables Hands.
 * @param {unknown} sp
 * @returns {string[]}
 */
export function speechProblems(sp) {
  if (sp === undefined) return [];
  if (!isObj(sp)) return ['speech: not an object'];
  const errs = [];
  for (const [k, v] of Object.entries(sp)) {
    switch (k) {
      case 'enabled':
      case 'speakResults':
        if (typeof v !== 'boolean') errs.push(`speech.${k}: not a boolean`);
        break;
      case 'sttModel':
      case 'ttsModel':
        if (!speechModelOk(v)) errs.push(`speech.${k}: not an OpenRouter model id`);
        break;
      case 'voice':
        if (v !== null && !(typeof v === 'string' && SPEECH_VOICE_RE.test(v))) errs.push('speech.voice: a voice name or null');
        break;
      case 'maxSeconds':
        if (!(Number.isFinite(v) && v >= SPEECH_MAX_SECONDS.min && v <= SPEECH_MAX_SECONDS.max)) {
          errs.push(`speech.maxSeconds: ${SPEECH_MAX_SECONDS.min}-${SPEECH_MAX_SECONDS.max}`);
        }
        break;
      // Hands Live (WIRING.md 2)
      case 'live':
        errs.push(...liveProblems(v));
        break;
      default:
        errs.push(`speech.${k}: unknown key`);
    }
  }
  return errs;
}

/**
 * Hands Live (lib/speech/live.mjs; WIRING.md 2): the `speech.live` block's defaults. On by default
 * on the desktop profile (owner), so a desktop with speech on gets the realtime voice: GPT realtime,
 * and the voice may ask what is on the screen (`screen: 'ask_brain'`, the describe call; the ERP and
 * tainted runs stay refused, live.mjs SCREEN_PRIVATE). A kiosk never has it: liveOf is off unless
 * the profile is desktop, and liveSettings (live.mjs) also follows the Omarchy kiosk flag.
 */
export const LIVE_DEFAULTS = Object.freeze({
  enabled: true, model: 'openai/gpt-realtime-2.1', voice: null, turn: 'vad', vadSilenceMs: 600, bargeIn: 'auto',
  verbatimNames: true, visionModel: DEFAULT_OPENROUTER_MODEL, screen: 'ask_brain', maxSessionMin: 25, idleMin: 3, dailyBudgetUsd: 2,
});
/** `speech.live` numeric ranges. */
export const LIVE_LIMITS = Object.freeze({
  maxSessionMin: { min: 5, max: 28 }, idleMin: { min: 1, max: 4 }, vadSilenceMs: { min: 200, max: 2000 }, dailyBudgetUsd: { min: 0, max: 50 },
});
/** `speech.live.screen`: how the voice may learn what is on the screen (`off`: never; `ask_brain`: the describe tool). */
export const LIVE_SCREEN = Object.freeze(['off', 'ask_brain']);
export const LIVE_TURNS = Object.freeze(['vad', 'push']);
export const LIVE_BARGE_IN = Object.freeze(['auto', 'off']);
const LIVE_VOICE_RE = /^[a-z][a-z0-9_-]{0,31}$/i;
/** A realtime model id (`vendor/name`); not an OpenRouter chat id check, since realtime ids differ. */
export const realtimeModelOk = (m) => typeof m === 'string' && /^[a-z0-9][\w.-]*\/[\w.:-]+$/i.test(m) && m.length <= 100;
const inRange = (v, { min, max }) => Number.isFinite(v) && v >= min && v <= max;

/**
 * The live block in force, from settings (no kiosk flag check: live.mjs liveSettings adds it).
 * `enabled` needs the desktop profile, speech on, and live not turned off (default on).
 * A value that does not validate falls back to its default (validate() refuses such a file anyway).
 * @param {object} s whole settings
 */
export function liveOf(s) {
  const sp = isObj(s?.speech) ? s.speech : {};
  const l = isObj(sp.live) ? sp.live : {};
  const d = LIVE_DEFAULTS;
  return {
    enabled: s?.profile === 'desktop' && sp.enabled === true && (typeof l.enabled === 'boolean' ? l.enabled : d.enabled),
    model: realtimeModelOk(l.model) ? l.model : d.model,
    voice: typeof l.voice === 'string' && LIVE_VOICE_RE.test(l.voice) ? l.voice : null,
    turn: l.turn === 'push' ? 'push' : 'vad',
    vadSilenceMs: inRange(l.vadSilenceMs, LIVE_LIMITS.vadSilenceMs) ? Math.round(l.vadSilenceMs) : d.vadSilenceMs,
    bargeIn: l.bargeIn === 'off' ? 'off' : 'auto',
    verbatimNames: l.verbatimNames !== false,
    visionModel: validModelId(l.visionModel) ? l.visionModel : d.visionModel,
    screen: LIVE_SCREEN.includes(l.screen) ? l.screen : d.screen,
    maxSessionMin: inRange(l.maxSessionMin, LIVE_LIMITS.maxSessionMin) ? l.maxSessionMin : d.maxSessionMin,
    idleMin: inRange(l.idleMin, LIVE_LIMITS.idleMin) ? l.idleMin : d.idleMin,
    dailyBudgetUsd: inRange(l.dailyBudgetUsd, LIVE_LIMITS.dailyBudgetUsd) ? l.dailyBudgetUsd : d.dailyBudgetUsd,
  };
}

/**
 * Problems with a `speech.live` block, empty when it is fine.
 * @param {unknown} l
 * @returns {string[]}
 */
export function liveProblems(l) {
  if (!isObj(l)) return ['speech.live: not an object'];
  const errs = [];
  const range = (k, v) => {
    const r = LIVE_LIMITS[k];
    if (!inRange(v, r)) errs.push(`speech.live.${k}: ${r.min}-${r.max}`);
  };
  for (const [k, v] of Object.entries(l)) {
    switch (k) {
      case 'enabled':
      case 'verbatimNames':
        if (typeof v !== 'boolean') errs.push(`speech.live.${k}: not a boolean`);
        break;
      case 'model':
        if (!realtimeModelOk(v)) errs.push('speech.live.model: not a model id');
        break;
      case 'visionModel':
        if (!validModelId(v)) errs.push('speech.live.visionModel: not an OpenRouter model id');
        break;
      case 'voice':
        if (v !== null && !(typeof v === 'string' && LIVE_VOICE_RE.test(v))) errs.push('speech.live.voice: a voice name or null');
        break;
      case 'turn':
        if (!LIVE_TURNS.includes(v)) errs.push('speech.live.turn: vad or push');
        break;
      case 'bargeIn':
        if (!LIVE_BARGE_IN.includes(v)) errs.push('speech.live.bargeIn: auto or off');
        break;
      case 'screen':
        if (!LIVE_SCREEN.includes(v)) errs.push('speech.live.screen: off or ask_brain');
        break;
      case 'vadSilenceMs':
      case 'maxSessionMin':
      case 'idleMin':
      case 'dailyBudgetUsd':
        range(k, v);
        break;
      default:
        errs.push(`speech.live.${k}: unknown key`);
    }
  }
  return errs;
}

function checkKeys(obj, key, types, errs) {
  const v = obj[key];
  if (v === undefined) return;
  if (!isObj(v)) return errs.push(`${key}: not an object`);
  for (const [k, x] of Object.entries(v)) {
    if (!(k in types)) errs.push(`${key}.${k}: unknown key`);
    else if (Array.isArray(types[k]) ? !types[k].includes(x) : typeof x !== types[k]) errs.push(`${key}.${k}: not valid`);
  }
}

function checkWide(obj, errs) {
  if (obj.profile !== undefined && !PROFILES.includes(obj.profile)) errs.push('profile: kiosk or desktop');
  const profile = PROFILES.includes(obj.profile) ? obj.profile : 'kiosk';
  errs.push(...validateAccess(obj.access, { profile }).filter((e) => !e.startsWith('profile:')));
  if (obj.perception !== undefined) {
    if (!isObj(obj.perception)) errs.push('perception: not an object');
    else {
      for (const [k, v] of Object.entries(obj.perception)) {
        if (!(k in PERCEPTION_KEYS)) errs.push(`perception.${k}: unknown key`);
        else if (typeof v !== PERCEPTION_KEYS[k]) errs.push(`perception.${k}: not a ${PERCEPTION_KEYS[k]}`);
      }
      if (obj.perception.nativeComputerUse === true) errs.push('perception.nativeComputerUse: not in wave 1');
      const ptt = obj.perception.pageTextTokens;
      if (ptt !== undefined && !(Number.isInteger(ptt) && ptt >= 0 && ptt <= PAGE_TEXT_DEFAULTS.cap)) {
        errs.push(`perception.pageTextTokens: an integer 0-${PAGE_TEXT_DEFAULTS.cap}`);
      }
    }
  }
  errs.push(...validateBudgets(obj.budgets));
  errs.push(...validateMcpServers(obj.mcpServers));
  // wave 2 (WAVE2 §1.3, §2.2, §3.3)
  errs.push(...validatePresets(obj.presets, { profile }).filter((e) => !e.startsWith('profile:')));
  checkKeys(obj, 'memory', { enabled: 'boolean', review: MEMORY_REVIEW }, errs);
  checkKeys(obj, 'policies', { enabled: 'boolean' }, errs);
  // wave 3 (WAVE3 §0): both default off; the gate is ignored on desktops (always same-site there)
  checkKeys(obj, 'writeGate', { kioskSameSite: 'boolean' }, errs);
  errs.push(...orbSettingProblems(obj.orb));
  // HUB-PLAN Phase 4: push-to-talk
  errs.push(...speechProblems(obj.speech));
  if (obj.knowledge !== undefined) {
    if (!isObj(obj.knowledge)) errs.push('knowledge: not an object');
    else for (const [k, v] of Object.entries(obj.knowledge)) {
      if (k === 'extraDirs') errs.push(...extraDirsProblems(v));
      else if (k !== 'enabled' && k !== 'mcpShare') errs.push(`knowledge.${k}: unknown key`);
      else if (typeof v !== 'boolean') errs.push(`knowledge.${k}: not a boolean`);
    }
  }
}

/**
 * Connections v1: may `hands mcp` share the knowledge and accepted preferences, read only, with
 * other agents? Only on the desktop profile (load() reports kiosk while the Omarchy kiosk flag
 * exists) and only with knowledge.mcpShare true (Hub `knowledge-share on`, a confirm). Default off.
 */
export const mcpShareOn = (s) => s?.profile === 'desktop' && s?.knowledge?.enabled !== false && s?.knowledge?.mcpShare === true;

/** At most this many knowledge.extraDirs (Hub's KB_MAX_DIRS), each an absolute path of at most 300 characters. */
export const MAX_KB_EXTRA_DIRS = 8;

/** knowledge.extraDirs (2026-12-26): absolute folders, no control characters, no repeats. */
export function extraDirsProblems(v) {
  if (!Array.isArray(v)) return ['knowledge.extraDirs: not a list'];
  const errs = [];
  if (v.length > MAX_KB_EXTRA_DIRS) errs.push(`knowledge.extraDirs: at most ${MAX_KB_EXTRA_DIRS} folders`);
  v.forEach((d, i) => {
    if (typeof d !== 'string' || !/^\/[^\u0000-\u001f\u007f]{1,299}$/.test(d)) errs.push(`knowledge.extraDirs[${i}]: not an absolute folder path`);
  });
  if (new Set(v).size !== v.length) errs.push('knowledge.extraDirs: a folder is listed twice');
  return errs;
}

/** The allowed site a kiosk or laptop kit starts with: the mock ERP they ship. */
export const MOCK_ERP_SITE = Object.freeze({ origin: 'http://127.0.0.1:8765', label: 'Hands test pages (mock ERP)' });

/**
 * The brains a new settings file starts with, per profile. A kiosk: OpenRouter, paid credits with
 * ZDR enforced (decisions.md). A desktop (owner, evals 2026-12-26): Claude Sonnet 5.6 on the
 * owner's own Claude Code plan, and GPT-6.1 Terra on OpenRouter for a run the plan cannot take
 * (terms not accepted, low memory, not signed in) and for public use under the kiosk flag.
 * @param {'kiosk'|'desktop'} [profile]
 * @returns {{provider:object, backupProvider?:object}}
 */
export function defaultBrains(profile = 'kiosk') {
  if (profile === 'desktop') {
    return {
      provider: { name: 'claude-code', model: 'claude-sonnet-5-6', effort: 'low' },
      backupProvider: { name: 'openrouter', model: 'openai/gpt-6.1-terra', dataTier: 'paid' },
    };
  }
  return { provider: { name: 'openrouter', model: 'anthropic/claude-haiku-5.5', dataTier: 'paid' } };
}

/**
 * Defaults used when the file is missing: Hands off, Guide only, mock ERP listed.
 * A packaged install (HUB-PLAN Phase 2.3) ships no mock ERP, so it lists no sites.
 * `profile: 'desktop'` is a desktop's first file (hub/hands.py desktop_defaults): Do, no sites,
 * boots to the whole desktop, the owner's brains (defaultBrains). A missing file reads as a kiosk's.
 * Only used in memory and by first-time writers; an existing file is never rewritten.
 * @param {{packaged?: boolean, profile?: 'kiosk'|'desktop'}} [o] packaged defaults to isPackagedInstall()
 * @returns {object} Settings
 */
export function defaults({ packaged = isPackagedInstall(), profile = 'kiosk' } = {}) {
  const s = {
    schemaVersion: 1,
    enabled: false,
    mode: 'guide',
    allowedSites: packaged ? [] : [{ ...MOCK_ERP_SITE }],
    ...defaultBrains('kiosk'),
    staffProvider: null,
    confirmByVoice: [],
    killSwitch: { engaged: false, at: null, reason: null },
    revision: 0,
    updatedAt: '',
    updatedBy: 'default',
  };
  if (profile !== 'desktop') return s;
  return { ...s, ...defaultBrains('desktop'), profile: 'desktop', mode: 'do', allowedSites: [], access: { bootMode: 'full_desktop' } };
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
// Printable: no C0/C1 controls, no bidi overrides or zero-width characters.
const PRINTABLE_RE = new RegExp('^[^\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]*$', 'u');

const MODEL_RES = { openrouter: OPENROUTER_MODEL_RE, groq: GROQ_MODEL_RE, local: LOCAL_MODEL_RE };

function checkProvider(key, p, errs, { dev }) {
  if (p === undefined || ((key === 'staffProvider' || key === 'backupProvider') && p === null)) return;
  if (!isObj(p)) return errs.push(`${key}: not an object`);
  for (const k of Object.keys(p)) if (!['name', 'model', 'dataTier', 'endpoint', 'reasoning', 'maxTokens', 'effort', 'login'].includes(k)) errs.push(`${key}.${k}: unknown key`);
  if (!PROVIDERS.includes(p.name)) return errs.push(`${key}.name: unknown provider`);
  const info = PROVIDER_INFO[p.name];
  if (info.billing === 'none' && !dev) errs.push(`${key}: scripted provider outside dev`);
  if (typeof p.model !== 'string') errs.push(`${key}.model: not a string`);
  else if (info.billing === 'subscription') {
    // the vendor CLI picks its own model; an empty string means its default. Any well-formed id
    // (protocol CLAUDE_CODE_MODELS, CODEX_MODELS, the aliases sonnet/opus/haiku, or a newer one).
    if (p.model && !MODEL_RE.test(p.model)) errs.push(`${key}.model: malformed`);
  } else if (!(MODEL_RES[p.name] ?? MODEL_RE).test(p.model)) {
    errs.push(`${key}.model: malformed`);
  }
  if (p.dataTier !== undefined && !DATA_TIERS.includes(p.dataTier)) errs.push(`${key}.dataTier: not one of ${DATA_TIERS.join('|')}`);
  // wave 3 §3.2: `local` is the only tier a local brain may have, and only a local brain may have it
  if (p.name === 'local' && p.dataTier !== undefined && p.dataTier !== 'local') errs.push(`${key}.dataTier: a local brain is local`);
  if (p.name !== 'local' && p.dataTier === 'local') errs.push(`${key}.dataTier: local is only for a local brain`);
  if (p.name === 'local') {
    const ep = p.endpoint;
    if (!isObj(ep)) errs.push(`${key}.endpoint: required for a local brain`);
    else {
      for (const k of Object.keys(ep)) if (!['kind', 'port'].includes(k)) errs.push(`${key}.endpoint.${k}: unknown key`);
      if (!LOCAL_ENDPOINT_KINDS.includes(ep.kind)) errs.push(`${key}.endpoint.kind: one of ${LOCAL_ENDPOINT_KINDS.join('|')}`);
      if (ep.port !== undefined && !(Number.isInteger(ep.port) && ep.port >= 1 && ep.port <= 65535
        && !RESERVED_LOCAL_PORTS.includes(ep.port))) errs.push(`${key}.endpoint.port: 1-65535, not a reserved port`);
    }
  } else if (p.endpoint !== undefined) errs.push(`${key}.endpoint: only for a local brain`);
  // HUB-PLAN Phase 3: per-model reply length and reasoning effort, OpenRouter only
  if (p.reasoning !== undefined) {
    if (p.name !== 'openrouter') errs.push(`${key}.reasoning: only for an OpenRouter brain`);
    else if (!OPENROUTER_REASONING_EFFORTS.includes(p.reasoning)) errs.push(`${key}.reasoning: one of ${OPENROUTER_REASONING_EFFORTS.join('|')}`);
  }
  // owner 2026-12-26: claude's --effort (subscription.mjs claudeArgs; unset means low)
  if (p.effort !== undefined) {
    if (p.name !== 'claude-code') errs.push(`${key}.effort: only for a Claude Code brain`);
    else if (!CLAUDE_EFFORTS.includes(p.effort)) errs.push(`${key}.effort: one of ${CLAUDE_EFFORTS.join('|')}`);
  }
  // onboarding 2026-12-27: the owner's Claude Code brain on this computer's own login (router.mjs ownerLogin).
  // Only the owner's `provider` row; staff and backup rows never use the owner's login.
  if (p.login !== undefined) {
    if (key !== 'provider' || p.name !== 'claude-code') errs.push(`${key}.login: only for the owner's Claude Code brain`);
    else if (p.login !== 'computer') errs.push(`${key}.login: computer, or left out for Hands' own sign-in`);
  }
  if (p.maxTokens !== undefined) {
    if (p.name !== 'openrouter') errs.push(`${key}.maxTokens: only for an OpenRouter brain`);
    else if (!(Number.isInteger(p.maxTokens) && p.maxTokens >= OPENROUTER_MAX_TOKENS_MIN && p.maxTokens <= OPENROUTER_MAX_TOKENS_MAX)) {
      errs.push(`${key}.maxTokens: an integer ${OPENROUTER_MAX_TOKENS_MIN}-${OPENROUTER_MAX_TOKENS_MAX}`);
    }
  }
}

/** wave 3 §3.5: `brainSplit {enabled, step:{name, model, dataTier, endpoint?}}`; the step is never a subscription brain. */
function checkSplit(bs, errs, { dev }) {
  if (bs === undefined) return;
  if (!isObj(bs)) return errs.push('brainSplit: not an object');
  for (const k of Object.keys(bs)) if (!['enabled', 'step'].includes(k)) errs.push(`brainSplit.${k}: unknown key`);
  if (typeof bs.enabled !== 'boolean') errs.push('brainSplit.enabled: not a boolean');
  if (bs.step === undefined || bs.step === null) {
    if (bs.enabled === true) errs.push('brainSplit.step: required when enabled');
    return;
  }
  checkProvider('brainSplit.step', bs.step, errs, { dev });
  if (isObj(bs.step) && PROVIDER_INFO[bs.step.name]?.billing === 'subscription') errs.push('brainSplit.step: not a subscription brain');
}

/**
 * Validate a parsed settings object: hub.md §5.1 schema plus the floor (§8.4).
 * Unknown top-level keys are refused (phase 2 `brain`/`audience` included).
 * @param {unknown} obj
 * @param {{cdpPort?: number|null, dev?: boolean}} [ctx]
 * @returns {{ok:true, settings:object} | {ok:false, error:string, errors:string[]}}
 */
export function validate(obj, { cdpPort = null, dev = false } = {}) {
  const errs = [];
  if (!isObj(obj)) return { ok: false, error: 'settings: not an object', errors: ['settings: not an object'] };
  for (const k of Object.keys(obj)) if (!TOP_KEYS.has(k)) errs.push(`${k}: unknown key`);
  if (obj.schemaVersion !== 1) errs.push('schemaVersion: must be 1');
  if (typeof obj.enabled !== 'boolean') errs.push('enabled: not a boolean');
  if (!MODES.includes(obj.mode)) errs.push('mode: unknown');

  if (!Array.isArray(obj.allowedSites)) errs.push('allowedSites: not a list');
  else {
    if (obj.allowedSites.length > MAX_ALLOWED_SITES) errs.push(`allowedSites: more than ${MAX_ALLOWED_SITES}`);
    obj.allowedSites.forEach((s, i) => {
      if (!isObj(s)) return errs.push(`allowedSites[${i}]: not an object`);
      for (const k of Object.keys(s)) if (!['origin', 'label'].includes(k)) errs.push(`allowedSites[${i}].${k}: unknown key`);
      if (typeof s.label !== 'string' || s.label.length > 60 || !PRINTABLE_RE.test(s.label)) {
        errs.push(`allowedSites[${i}].label: 0-60 printable characters`);
      }
    });
  }

  if (!isObj(obj.provider)) errs.push('provider: required');
  checkProvider('provider', obj.provider, errs, { dev });
  checkProvider('staffProvider', obj.staffProvider, errs, { dev });
  checkProvider('backupProvider', obj.backupProvider, errs, { dev });
  checkSplit(obj.brainSplit, errs, { dev });

  if (!Array.isArray(obj.confirmByVoice)) errs.push('confirmByVoice: not a list');
  if (obj.openAsk !== undefined && typeof obj.openAsk !== 'boolean') errs.push('openAsk: not true or false');

  const ks = obj.killSwitch;
  if (!isObj(ks)) errs.push('killSwitch: not an object');
  else {
    if (typeof ks.engaged !== 'boolean') errs.push('killSwitch.engaged: not a boolean');
    if (ks.at !== null && typeof ks.at !== 'string') errs.push('killSwitch.at: string or null');
    if (ks.reason !== null && typeof ks.reason !== 'string') errs.push('killSwitch.reason: string or null');
  }

  if (obj.policy !== undefined && isObj(obj.policy)) {
    for (const [cat, level] of Object.entries(obj.policy)) {
      if (CATEGORIES.includes(cat) && !RISK_LEVELS.includes(level)) errs.push(`policy.${cat}: unknown level`);
    }
  }
  if (!Number.isSafeInteger(obj.revision) || obj.revision < 0) errs.push('revision: not a non-negative integer');
  if (typeof obj.updatedAt !== 'string' || obj.updatedAt.length > 40) errs.push('updatedAt: not a string');
  if (typeof obj.updatedBy !== 'string' || obj.updatedBy.length > 40) errs.push('updatedBy: not a string');

  checkWide(obj, errs);
  errs.push(...floorViolations(obj, { cdpPort }));
  const uniq = [...new Set(errs)];
  if (uniq.length) return { ok: false, error: uniq[0], errors: uniq };
  return { ok: true, settings: obj };
}

/**
 * Read and validate settings.json. Missing file → defaults (Hands off).
 * Unreadable, a symlink, group/world-writable, too big, bad JSON or invalid →
 * defaults with `error` set (Hands disabled).
 * `enabled` is the effective switch: settings valid, `enabled:true`, kill
 * switch off, and the enabled flag file present (the flag is authoritative, §4.1).
 * While Omarchy's kiosk toggle flag exists, `profile` comes back as `kiosk` whatever the file says,
 * so readers that do not go through profileOf() (wideSettings, memoryOf) get the kiosk floor too.
 * @param {{fs?:object, env?:object, cdpPort?:number|null, dev?:boolean, uid?:number}} [deps]
 * @returns {{settings:object, error:string|null, enabled:boolean, revision:number|null}}
 */
export function load({ fs = nodeFs, env = process.env, cdpPort = null, dev = false, uid = process.getuid?.() } = {}) {
  const file = settingsPath(env);
  const off = (error) => ({ settings: defaults(), error, enabled: false, revision: null });
  let fd;
  try {
    // O_NOFOLLOW + fstat on the open fd: the file checked is the file read.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0));
  } catch (e) {
    if (e?.code === 'ENOENT') return { ...off(null), revision: 0 };
    if (e?.code === 'ELOOP') return off('settings: not a regular file');
    return off('settings: cannot open');
  }
  let obj;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return off('settings: not a regular file');
    if ((st.mode & 0o022) !== 0) return off('settings: group or world writable');
    if (uid !== undefined && st.uid !== undefined && st.uid !== uid) return off('settings: not owned by this user');
    if (st.size > MAX_SETTINGS_BYTES) return off('settings: too large');
    const buf = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
    let n = 0;
    for (let r; n < buf.length && (r = fs.readSync(fd, buf, n, buf.length - n, n)) > 0;) n += r;
    if (n > MAX_SETTINGS_BYTES) return off('settings: too large');
    try {
      obj = JSON.parse(buf.subarray(0, n).toString('utf8'));
    } catch {
      return off('settings: unreadable or not JSON');
    }
  } catch {
    return off('settings: unreadable or not JSON');
  } finally {
    try {
      fs.closeSync(fd);
    } catch { /* already closed */ }
  }
  const v = validate(obj, { cdpPort, dev });
  if (!v.ok) return off(v.error);
  let flag = false;
  try {
    flag = fs.existsSync(enabledFlag(env));
  } catch {
    flag = false;
  }
  const s = v.settings.profile === 'desktop' && kioskToggleOn(env) ? { ...v.settings, profile: 'kiosk' } : v.settings;
  return { settings: s, error: null, enabled: s.enabled && flag && !s.killSwitch.engaged, revision: s.revision };
}

/**
 * A host on the local network or link-local (router pages, cloud metadata): RFC 1918 IPv4,
 * 169.254/16, 100.64/10, IPv6 unique-local (fc00::/7) and link-local (fe80::/10), and single-label
 * or `.local` / `.lan` / `.internal` / `.home.arpa` names. Open mode does not reach these unless listed.
 * @param {string} hostname URL.hostname
 */
export function isPrivateHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/\.$/, '');
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127);
  }
  const v6 = h.replace(/^\[|\]$/g, '');
  if (v6.includes(':')) return /^f[cd][0-9a-f]{0,2}:/.test(v6) || /^fe[89ab][0-9a-f]?:/.test(v6) || v6.startsWith('::ffff:');
  if (!h.includes('.')) return true;
  return /\.(local|lan|internal|intranet|corp|home|home\.arpa|localdomain)$/.test(h);
}

/**
 * Whether Hands may act on `url` under `settings`: the exact origin is listed,
 * and it is never a deny scheme, a hard-denied host, a reserved local port
 * (8673, 3000) or the live CDP port.
 * `anySite` (Open mode, decisions.md 2026-12-23 12:35; set by the engine from the run's preset,
 * never from settings.json): any http(s) origin that passes the same floor checks, the list not
 * needed; the floor's OPEN_WEB_ORIGINS chat apps are not hard-denied then.
 * @param {string} url
 * @param {object|null|undefined} settings
 * @param {{cdpPort?: number|null, anySite?: boolean}} [ctx]
 * @returns {boolean}
 */
export function originAllowed(url, settings, { cdpPort = null, anySite = false } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (DENY_SCHEMES.includes(u.protocol)) return false;
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (u.username || u.password) return false;
  if (hardDenyReason(u.origin, { open: anySite === true })) return false;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  const local = isLoopbackHost(u.hostname);
  if (local && RESERVED_LOCAL_PORTS.includes(port)) return false;
  if (cdpPort && local && port === Number(cdpPort)) return false;
  // Open mode reaches the public web; this machine and the local network stay list-only
  if (anySite === true && !local && !isPrivateHost(u.hostname)) return true;
  const sites = Array.isArray(settings?.allowedSites) ? settings.allowedSites : [];
  return sites.some((s) => (typeof s === 'string' ? s : s?.origin) === u.origin);
}

/**
 * The brain settings for an audience: `staffProvider` for staff when set, else `provider`; in
 * public use a subscription `provider` (a desktop's, under the kiosk flag) gives way to
 * `backupProvider` (the router does the same, router.mjs publicRow).
 * @param {object} settings
 * @param {'public'|'staff'|'owner'} [audience]
 */
export function providerFor(settings, audience = 'public') {
  if (audience === 'staff' && isObj(settings?.staffProvider)) return settings.staffProvider;
  const p = settings?.provider ?? null;
  if (audience !== 'staff' && audience !== 'owner' && PROVIDER_INFO[p?.name]?.billing === 'subscription'
    && isObj(settings?.backupProvider)) return settings.backupProvider;
  return p;
}

/**
 * Watch settings.json for changes while a run is active. Watch events can be
 * missed, so callers still `load()` before every act. Returns a close function.
 * @param {(ev:{type:'change'}) => void} cb
 * @param {{fs?:object, env?:object, debounceMs?:number, setTimeout?:Function, clearTimeout?:Function}} [deps]
 * @returns {() => void}
 */
export function watch(cb, { fs = nodeFs, env = process.env, debounceMs = 100, setTimeout: st = setTimeout, clearTimeout: ct = clearTimeout } = {}) {
  const file = settingsPath(env);
  const name = basename(file);
  let timer = null;
  let closed = false;
  let watcher;
  try {
    // the directory, not the file: Hub replaces the file atomically (rename)
    watcher = fs.watch(dirname(file), { persistent: false }, (_type, filename) => {
      if (closed || (filename && String(filename) !== name)) return;
      if (timer) ct(timer);
      timer = st(() => {
        timer = null;
        if (!closed) cb({ type: 'change' });
      }, debounceMs);
    });
    watcher.on?.('error', () => {});
  } catch {
    watcher = null;
  }
  return () => {
    closed = true;
    if (timer) ct(timer);
    watcher?.close?.();
  };
}
