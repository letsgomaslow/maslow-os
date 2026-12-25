// Groq brain (design/WAVE3.md §3.1). API key, so public and staff use.
//
// - Chat Completions with tools on the hard-coded host `api.groq.com`
//   (base https://api.groq.com/openai/v1), built on openai-compat.mjs, so the
//   same hardening holds: `redirect:"error"`, errors carry a status or a reason
//   word only, the key lives for one run.
// - Key: Secret Service `application=maslow-voice account=groq` (bound by index.mjs).
// - Capabilities come from the pinned, reviewed table config/groq-models.json:
//   Groq's model list gives ids and context windows but not tools or vision.
// - Rate-limit aware: every chat reply's `x-ratelimit-*` headers are kept
//   (limits()). Before a request, when the tokens left are below this request's
//   estimate, it waits for the reset if that is at most PACE_MAX_MS and inside
//   the run's time budget. On a 429 it retries once after `retry-after` (at most
//   RETRY_MAX_MS); otherwise it fails PROVIDER with reason `rate_limited`, which
//   the bar shows as GROQ_BUSY_SAY.
// - Each attempt (the first request and the one retry) has its own
//   REQUEST_TIMEOUT_MS; the waits do not eat into it (judge P1-J2). The whole
//   request's limit is raised to cover both attempts and both waits, so it is only a
//   backstop. A timeout that fires during a rate-limit wait is `rate_limited`.
// - Rows with `reasoningEffort` (the gpt-oss models, which always reason) send it,
//   so reasoning does not use up max_completion_tokens (judge P1-J8).
// - Free plan (`dataTier:"free"`, final judge F2 2026-12-22): Groq's free rows allow about
//   8K tokens and 10 requests a minute and 100 requests a day, and one desktop step is several
//   thousand tokens. So on the free plan the waits stretch to the reset (FREE_PACE_MAX_MS,
//   FREE_RETRY_MAX_MS), and `next({onWait})` is told before a wait so the bar can say
//   GROQ_WAIT_SAY. The engine also sends a smaller page (freeBrainPerception in settings.mjs).
//   A request bigger than the per-minute token limit fails `too_large` (HTTP 413, or the
//   estimate is over `x-ratelimit-limit-tokens`, so it is not sent), shown as GROQ_TOO_LARGE_SAY.
// - dataTier defaults to `free` in Hub, so the ERP refuses Groq until the owner
//   records `paid` (decisions.md 2026-12-22).

import { readFileSync } from 'node:fs';
import { configPath } from '../paths.mjs';
import * as protocol from '../protocol.mjs';
import { ProviderError } from './errors.mjs';
import { createChatProvider } from './openai-compat.mjs';
import { CHECK_TIMEOUT_MS, REQUEST_TIMEOUT_MS, parseRateHeaders, requestJson } from './http.mjs';

export const GROQ_HOST = 'api.groq.com';
const BASE = `https://${GROQ_HOST}/openai/v1`;
export const GROQ_CHAT_URL = `${BASE}/chat/completions`;
export const GROQ_MODELS_URL = `${BASE}/models`;
/** Groq model ids: `name` or `vendor/name` (protocol.mjs, WAVE3.md §0). */
export const GROQ_MODEL_RE = protocol.GROQ_MODEL_RE;
/** Tools and images, on the public list (checked 2026-12-22, config/groq-models.json). */
export const DEFAULT_GROQ_MODEL = 'qwen/qwen3.8-27b';
export const MAX_COMPLETION_TOKENS = 1024;
/** Longest wait before a request for the token bucket to refill. */
export const PACE_MAX_MS = 10_000;
/** Longest `retry-after` honoured on a 429 (one retry). */
export const RETRY_MAX_MS = 20_000;
/** Free plan: wait up to a full token-bucket reset (one minute) before a request or after a 429. */
export const FREE_PACE_MAX_MS = 60_000;
export const FREE_RETRY_MAX_MS = 60_000;
/** Waits shorter than this are not announced. */
export const WAIT_NOTICE_MS = 1500;
/** Tokens Groq counts per image when the table does not say (Qwen 3.8: 2048, the docs). */
export const IMAGE_TOKENS_DEFAULT = 2048;
/** What the bar says for `PROVIDER/rate_limited` (WAVE3.md §3.1; the integrator maps it). */
export const GROQ_BUSY_SAY = 'The free model is busy; try again in a minute.';
/** The bar's line while Hands waits for Groq's per-minute limit (final judge F2). */
export const GROQ_WAIT_SAY = 'Waiting for the free model…';
/** What the bar says for `PROVIDER/too_large`. */
export const GROQ_TOO_LARGE_SAY = 'That page is too big for the free model. Try a shorter task, or a paid brain.';
/** The model list is small (tens of entries). */
const MAX_MODELS_CHARS = 512 * 1024;

/**
 * The pinned capability table (`{models:[{id, tools, vision, maxImages, imageTokens?, priceIn,
 * priceOut, freeTier, checked}]}`). The default one comes from configPath (user override, package
 * defaults, then the tree) and is read once per resolved path.
 * @param {string} [path]
 * @returns {object[]}
 */
export function loadGroqTable(path) {
  const own = path === undefined;
  const file = own ? configPath('groq-models.json') : path;
  if (own && cachedTable?.file === file) return cachedTable.models;
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const models = Array.isArray(doc?.models) ? doc.models.filter((m) => typeof m?.id === 'string' && GROQ_MODEL_RE.test(m.id)) : [];
  if (own) cachedTable = { file, models };
  return models;
}
let cachedTable = null;

/** The table row for `id`, or null. */
export function tableEntry(table, id) {
  return (Array.isArray(table) ? table : []).find((m) => m?.id === id) ?? null;
}

/**
 * A rough token estimate for a chat request body: 4 characters a token for the text, a fixed
 * count per inline image, plus the completion budget. Only used to decide whether to wait.
 * @param {string} body  the JSON request body
 * @param {number} [imageTokens]
 */
export function estimateTokens(body, imageTokens = IMAGE_TOKENS_DEFAULT) {
  const text = typeof body === 'string' ? body : '';
  let images = 0;
  const stripped = text.replace(/data:image\/[a-z+.-]+;base64,[A-Za-z0-9+/=]+/g, () => {
    images += 1;
    return '';
  });
  let completion = MAX_COMPLETION_TOKENS;
  const m = /"max_completion_tokens":(\d+)/.exec(stripped);
  if (m) completion = Number(m[1]);
  return Math.ceil(stripped.length / 4) + images * imageTokens + completion;
}

/** `reasoning_effort` values Groq takes for the gpt-oss models (console.groq.com/docs/reasoning). */
const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high']);

/**
 * A sleep that rejects when `signal` fires: an AbortError for a stop, a TimeoutError when the
 * signal's reason is a timeout (the wait for Groq's limit outlasted a deadline).
 */
function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const abortErr = () => (signal?.reason?.name === 'TimeoutError'
      ? Object.assign(new Error('timeout'), { name: 'TimeoutError' })
      : Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (signal?.aborted) return reject(abortErr());
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortErr());
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    return undefined;
  });
}

/**
 * @param {{model?:string}} settings  `settings.provider` (name groq)
 * @param {{readKey?:Function, fetch?:typeof fetch, clock?:{now():number},
 *          sleep?:(ms:number, signal?:AbortSignal) => Promise<void>,
 *          budgetLeftMs?:() => number, table?:object[], attemptTimeoutMs?:number}} deps
 *   `budgetLeftMs` is the run's remaining time budget (default: unlimited); `table` overrides
 *   config/groq-models.json (tests); `attemptTimeoutMs` is each attempt's time limit
 *   (default REQUEST_TIMEOUT_MS; tests shorten it).
 * @returns {import('./index.mjs').Provider & {limits():object|null}}
 * @throws {ProviderError} `bad_model`, `no_key`
 */
export function createGroqProvider(settings = {}, deps = {}) {
  const model = settings.model || DEFAULT_GROQ_MODEL;
  if (typeof model !== 'string' || !GROQ_MODEL_RE.test(model)) throw new ProviderError('bad_model');
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const clock = deps.clock ?? Date;
  const sleep = deps.sleep ?? abortableSleep;
  const budgetLeftMs = deps.budgetLeftMs ?? (() => Infinity);
  const table = deps.table ?? loadGroqTable();
  const entry = tableEntry(table, model);
  const imageTokens = Number.isFinite(entry?.imageTokens) ? entry.imageTokens : IMAGE_TOKENS_DEFAULT;
  const reasoningEffort = REASONING_EFFORTS.includes(entry?.reasoningEffort) ? entry.reasoningEffort : null;
  const attemptMs = Number.isFinite(deps.attemptTimeoutMs) && deps.attemptTimeoutMs > 0 ? deps.attemptTimeoutMs : REQUEST_TIMEOUT_MS;
  const free = settings.dataTier !== 'paid';
  const paceMax = free ? FREE_PACE_MAX_MS : PACE_MAX_MS;
  const retryMax = free ? FREE_RETRY_MAX_MS : RETRY_MAX_MS;
  // Two attempts and the two longest waits, plus a second: never fires before an attempt's own limit.
  const totalMs = 2 * attemptMs + paceMax + retryMax + 1000;
  /** The current next() call's wait listener (one request at a time per provider). */
  let onWait = null;
  const auth = (key) => ({ authorization: `Bearer ${key}` });

  /** Latest rate-limit headers from a chat reply, with the time they arrived. */
  let limits = null;
  const note = (headers) => {
    const h = parseRateHeaders(headers);
    if (Object.values(h).some((v) => v !== null)) limits = { ...h, at: clock.now() };
  };
  const discard = (res) => {
    try {
      res.body?.cancel?.().catch?.(() => {});
    } catch { /* nothing to free */ }
  };

  /** A rate-limit wait. A deadline reached during it means Groq's limit, not a slow reply. */
  async function rateWait(ms, signal) {
    if (ms >= WAIT_NOTICE_MS && typeof onWait === 'function') {
      try {
        onWait(ms);
      } catch { /* the bar line is best effort */ }
    }
    try {
      await sleep(ms, signal);
    } catch (e) {
      if (e?.name === 'TimeoutError') throw new ProviderError('rate_limited');
      throw e;
    }
  }

  /** One request with its own time limit (as well as the caller's stop and the backstop). */
  function attempt(url, init) {
    const own = AbortSignal.timeout(attemptMs);
    return fetchFn(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, own]) : own });
  }

  /** Wait for the token or request bucket when it is short and the reset is near. */
  async function pace(init) {
    if (!limits) return;
    const now = clock.now();
    const need = estimateTokens(init?.body, imageTokens);
    // More than a whole minute's tokens: waiting cannot help, and sending it spends a request.
    if (limits.limitTokens !== null && limits.limitTokens > 0 && need > limits.limitTokens) throw new ProviderError('too_large');
    let wait = 0;
    if (limits.remainingTokens !== null && limits.resetTokensMs !== null
      && limits.remainingTokens < need) {
      wait = Math.max(wait, limits.at + limits.resetTokensMs - now);
    }
    if (limits.remainingRequests === 0 && limits.resetRequestsMs !== null) {
      wait = Math.max(wait, limits.at + limits.resetRequestsMs - now);
    }
    if (wait > 0 && wait <= paceMax && wait <= budgetLeftMs()) await rateWait(wait, init?.signal);
  }

  /** HTTP 413: the request is over a size limit (on the free plan, the per-minute tokens). */
  function tooLarge(res) {
    if (res.status !== 413) return;
    discard(res);
    throw new ProviderError('too_large');
  }

  /** The fetch openai-compat uses: pacing and one 429 retry on the chat URL only. */
  async function groqFetch(url, init) {
    if (url !== GROQ_CHAT_URL) return fetchFn(url, init);
    await pace(init);
    let res = await attempt(url, init);
    note(res.headers);
    tooLarge(res);
    if (res.status !== 429) return res;
    discard(res);
    const h = parseRateHeaders(res.headers);
    const wait = h.retryAfterMs ?? null;
    if (wait === null || wait > retryMax || wait > budgetLeftMs()) throw new ProviderError('rate_limited');
    await rateWait(wait, init?.signal);
    res = await attempt(url, init);
    note(res.headers);
    tooLarge(res);
    if (res.status === 429) {
      discard(res);
      throw new ProviderError('rate_limited');
    }
    return res;
  }

  const provider = createChatProvider({
    name: 'groq',
    model,
    url: GROQ_CHAT_URL,
    headers: auth,
    retryAuto: true,
    timeoutMs: totalMs,
    body: (base) => ({
      ...base,
      max_completion_tokens: MAX_COMPLETION_TOKENS,
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    }),
    // The table, not the network, says whether the model takes images.
    async visionProbe() {
      return entry?.vision === true;
    },
    // Key accepted and the model is on the live list.
    async probe(key, request) {
      const list = await request(GROQ_MODELS_URL, { method: 'GET', headers: auth(key) },
        { timeoutMs: CHECK_TIMEOUT_MS, maxChars: MAX_MODELS_CHARS });
      if (!liveIds(list).includes(model)) throw new ProviderError('bad_model');
      return 'ready';
    },
  }, { readKey: deps.readKey, fetch: groqFetch, clock });

  const { next } = provider;
  return Object.assign(provider, {
    /** `input.onWait(ms)` hears about each rate-limit wait of this turn (the bar's GROQ_WAIT_SAY). */
    async next(input = {}) {
      onWait = typeof input?.onWait === 'function' ? input.onWait : null;
      try {
        return await next(input);
      } finally {
        onWait = null;
      }
    },
    /** Latest rate-limit state (`parseRateHeaders` fields plus `at`), or null before the first reply. */
    limits: () => (limits ? { ...limits } : null),
  });
}

/** Active model ids in a `/models` reply. */
function liveIds(list) {
  return (Array.isArray(list?.data) ? list.data : [])
    .filter((m) => typeof m?.id === 'string' && GROQ_MODEL_RE.test(m.id) && m.active !== false)
    .map((m) => m.id);
}

/**
 * Groq's live model list joined with the pinned table. A live model missing from the table has
 * `tools:null, vision:null, checked:false` (Hub shows it as "not checked" and does not offer it).
 * @param {{fetch?:typeof fetch, readKey:Function, table?:object[]}} o
 * @returns {Promise<{id:string, tools:boolean|null, vision:boolean|null, freeTier:boolean,
 *                    contextWindow:number|null, checked:boolean}[]>}
 * @throws {ProviderError}
 */
export async function groqModels({ fetch: fetchFn = globalThis.fetch, readKey, table } = {}) {
  if (typeof readKey !== 'function') throw new ProviderError('no_key');
  let r;
  try {
    r = await readKey();
  } catch {
    throw new ProviderError('error');
  }
  if (r?.state !== 'ready' || typeof r.key !== 'string' || !r.key) {
    throw new ProviderError(r?.state === 'no_key' || r?.state === 'keyring_locked' ? r.state : 'error');
  }
  const list = await requestJson(fetchFn, GROQ_MODELS_URL, { method: 'GET', headers: { authorization: `Bearer ${r.key}` } },
    { timeoutMs: CHECK_TIMEOUT_MS, maxChars: MAX_MODELS_CHARS });
  const t = table ?? loadGroqTable();
  const data = Array.isArray(list?.data) ? list.data : [];
  return liveIds(list).map((id) => {
    const e = tableEntry(t, id);
    const cw = data.find((m) => m.id === id)?.context_window;
    return {
      id,
      tools: e ? e.tools === true : null,
      vision: e ? e.vision === true : null,
      freeTier: e ? e.freeTier === true : false,
      contextWindow: Number.isInteger(cw) && cw > 0 ? cw : null,
      checked: Boolean(e),
    };
  });
}
