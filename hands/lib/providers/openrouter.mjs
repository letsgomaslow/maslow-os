// OpenRouter brain (decisions.md 2026-12-21; design/openrouter.md §5a).
// Default Hands brain on NYC. API key, so public and staff use.
//
// - Host hard-coded `openrouter.ai`; no configurable base URL.
// - `redirect:"error"`, errors carry a status or a reason word only (http.mjs).
// - Model id must match OPENROUTER_MODEL_RE; `:free` variants are refused
//   (50 requests a day, and free endpoints may train on prompts).
// - Every request carries `provider:{require_parameters, zdr, data_collection:"deny"}`,
//   which is why Hub may record this brain as dataTier `paid`.
// - Key: Secret Service `application=maslow-voice account=openrouter`, bound by index.mjs.
// - Reasoning models (HUB-PLAN-2026-12-24 Phase 3): each reply's `reasoning_details` goes back
//   unchanged to the same model (openai-compat.mjs). `reasoning:{effort}` is sent only when
//   `settings.reasoning` is set or the model's `/models` entry says reasoning is mandatory, so
//   Haiku on the kiosks sends exactly what it did before. `max_tokens` is `settings.maxTokens`
//   (default 1024).

import {
  OPENROUTER_MODEL_RE, KEYRING_APPLICATION, PROVIDER_INFO,
  OPENROUTER_REASONING_EFFORTS as REASONING_EFFORTS, OPENROUTER_MAX_TOKENS_MIN as MAX_TOKENS_MIN,
  OPENROUTER_MAX_TOKENS_MAX as MAX_TOKENS_MAX,
} from '../protocol.mjs';
import { ProviderError } from './errors.mjs';
import { createChatProvider } from './openai-compat.mjs';
import { CHECK_TIMEOUT_MS } from './http.mjs';

export const OPENROUTER_HOST = 'openrouter.ai';
const BASE = `https://${OPENROUTER_HOST}/api/v1`;
export const OPENROUTER_CHAT_URL = `${BASE}/chat/completions`;
/** Tool-capable, ZDR-capable models (design/openrouter.md §1). */
export const OPENROUTER_MODELS_URL = `${BASE}/models?supported_parameters=tools&zdr=true`;
export const OPENROUTER_KEY_URL = `${BASE}/key`;
export const DEFAULT_OPENROUTER_MODEL = 'anthropic/claude-haiku-5.5';
/** Reply length when `settings.maxTokens` is unset (Haiku-class; kiosk cost stays as it was). */
export const MAX_TOKENS = 1024;
/** The model list is about 1 MB unfiltered. */
export const MAX_MODELS_CHARS = 4 * 1024 * 1024;
/** The privacy and routing guard sent on every request (decisions.md). Frozen. */
export const PROVIDER_GUARD = Object.freeze({ require_parameters: true, zdr: true, data_collection: 'deny' });

/**
 * Whether an OpenRouter model id is acceptable as text (no network).
 * @param {unknown} id
 */
export function validModelId(id) {
  return typeof id === 'string' && OPENROUTER_MODEL_RE.test(id) && !id.endsWith(':free');
}

/**
 * Whether `id` is in a `/models` reply and not past its expiration date.
 * @param {object} list  `{data:[{id, expiration_date?}]}`
 * @param {string} id
 * @param {number} now  ms
 */
export function modelListed(list, id, now) {
  const entry = Array.isArray(list?.data) ? list.data.find((m) => m?.id === id) : null;
  if (!entry) return false;
  if (entry.expiration_date) {
    const t = Date.parse(entry.expiration_date);
    if (Number.isFinite(t) && t <= now) return false;
  }
  return true;
}

/**
 * What a `/models` entry says about reasoning. Field names are the ones the Hub plan read off the
 * live list (`reasoning.mandatory`, `supported_efforts`); anything missing reads as unknown.
 * @param {object} list
 * @param {string} id
 * @returns {{supported:boolean, mandatory:boolean, efforts:string[]|null}|null}  null: not listed
 */
export function modelReasoning(list, id) {
  const entry = Array.isArray(list?.data) ? list.data.find((m) => m?.id === id) : null;
  if (!entry) return null;
  const params = entry.supported_parameters;
  const r = entry.reasoning !== null && typeof entry.reasoning === 'object' ? entry.reasoning : {};
  const eff = r.supported_efforts ?? entry.supported_efforts;
  return {
    // unknown counts as supported; a listed model without `reasoning` would 404 under require_parameters
    supported: Array.isArray(params) ? params.includes('reasoning') : true,
    mandatory: r.mandatory === true,
    efforts: Array.isArray(eff) ? eff.filter((e) => typeof e === 'string') : null,
  };
}

/**
 * The `reasoning` request field, or null to send none.
 * @param {string|undefined} setting  `settings.reasoning`
 * @param {ReturnType<typeof modelReasoning>} meta  null until the model list has been read
 * @returns {{effort:string}|null}
 */
export function reasoningField(setting, meta) {
  if (meta && !meta.supported) return null;
  // the lowest effort the model lists; 'low' when it lists none
  const lowest = () => {
    const e = meta?.efforts?.length ? ['low', 'medium', 'high'].find((x) => meta.efforts.includes(x)) : 'low';
    return e ? { effort: e } : null;
  };
  if (setting === 'none') return meta?.mandatory ? lowest() : { effort: 'none' };
  if (REASONING_EFFORTS.includes(setting)) {
    return meta?.efforts?.length && !meta.efforts.includes(setting) ? lowest() : { effort: setting };
  }
  return meta?.mandatory ? lowest() : null;
}

/**
 * @param {{model?:string, reasoning?:string, maxTokens?:number}} settings  `settings.provider` (name openrouter)
 * @param {{readKey?:Function, fetch?:typeof fetch, clock?:{now():number}}} deps
 * @returns {import('./index.mjs').Provider}
 * @throws {ProviderError} `bad_model`, `no_key`
 */
export function createOpenRouterProvider(settings = {}, deps = {}) {
  const model = settings.model || DEFAULT_OPENROUTER_MODEL;
  if (!validModelId(model)) throw new ProviderError('bad_model');
  const clock = deps.clock ?? Date;
  const auth = (key) => ({ authorization: `Bearer ${key}`, 'x-title': 'Maslow Hands' });
  const maxTokens = Number.isInteger(settings.maxTokens) && settings.maxTokens >= MAX_TOKENS_MIN
    && settings.maxTokens <= MAX_TOKENS_MAX ? settings.maxTokens : MAX_TOKENS;
  // The model's reasoning metadata, from a model list the provider already read (check or
  // visionCaps); no extra request is made for it.
  let meta = null;
  const remember = (list) => {
    meta = modelReasoning(list, model) ?? meta;
    return list;
  };
  const models = (key, request) => request(OPENROUTER_MODELS_URL, { method: 'GET', headers: auth(key) },
    { timeoutMs: CHECK_TIMEOUT_MS, maxChars: MAX_MODELS_CHARS }).then(remember);

  return createChatProvider({
    name: 'openrouter',
    model,
    url: OPENROUTER_CHAT_URL,
    headers: auth,
    retryAuto: true,
    reasoningDetails: true,
    // Live on NYC 2026-12-23: with require_parameters + zdr, OpenRouter finds no endpoint that supports
    // `parallel_tool_calls` or `tool_choice:"required"` (404). Ask with `auto`; the loop already treats a
    // reply without a tool call as a turn to retry.
    body: (base) => {
      const b = { ...base, max_tokens: maxTokens, provider: { ...PROVIDER_GUARD } };
      const reasoning = reasoningField(settings.reasoning, meta);
      if (reasoning) b.reasoning = reasoning;
      delete b.parallel_tool_calls;
      if (b.tool_choice === 'required') b.tool_choice = 'auto';
      return b;
    },
    // WAVE1 §2.4: the model's `architecture.input_modalities` must list image.
    async visionProbe(key, request) {
      return modelTakesImages(await models(key, request), model);
    },
    // Key accepted (GET /key), then the model is in the tools+ZDR list.
    async probe(key, request) {
      await request(OPENROUTER_KEY_URL, { method: 'GET', headers: auth(key) }, { timeoutMs: CHECK_TIMEOUT_MS });
      const list = await models(key, request);
      if (!modelListed(list, model, clock.now())) throw new ProviderError('bad_model');
      return 'ready';
    },
  }, deps);
}

/**
 * Whether a `/models` entry lists image input (`architecture.input_modalities`).
 * @param {object} list
 * @param {string} id
 */
export function modelTakesImages(list, id) {
  const entry = Array.isArray(list?.data) ? list.data.find((m) => m?.id === id) : null;
  const mods = entry?.architecture?.input_modalities;
  return Array.isArray(mods) && mods.includes('image');
}

/** Keyring attributes of the OpenRouter key (shared with Voice). */
export const OPENROUTER_KEY = Object.freeze({ application: KEYRING_APPLICATION, account: PROVIDER_INFO.openrouter.keyAccount });
