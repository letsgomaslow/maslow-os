// Shared hardening for the API-key brains (openrouter, openai-api, claude-api).
// Same rules as gemini.mjs (DESIGN.md §2 Lane 3, §8.6):
//
// - Callers pass a fixed URL built from a hard-coded host; nothing here takes a
//   base URL from settings.
// - `redirect:"error"`: a redirect would re-send the key header elsewhere.
// - The body of an error reply is never read; only the status number leaves.
// - Thrown errors are ProviderError with a reason word only (errors.mjs).
// - The key is read on first use, held for one run, dropped by drop().

import { CHECK_PROVIDER_MIN_S } from '../protocol.mjs';
import { ProviderError, toProviderError } from './errors.mjs';

export const REQUEST_TIMEOUT_MS = 30_000;
export const CHECK_TIMEOUT_MS = 8_000;
/** Largest response body parsed (characters). */
export const MAX_RESPONSE_CHARS = 1024 * 1024;

/**
 * A key read once from `readKey` and kept until drop().
 * @param {() => Promise<{state:string, key?:string}>} readKey
 * @returns {{get():Promise<string>, drop():void}}
 */
export function keyHolder(readKey) {
  if (typeof readKey !== 'function') throw new ProviderError('no_key');
  let key = null;
  return {
    async get() {
      if (key) return key;
      let r;
      try {
        r = await readKey();
      } catch {
        throw new ProviderError('error');
      }
      if (r?.state === 'ready' && typeof r.key === 'string' && r.key) {
        key = r.key;
        return key;
      }
      throw new ProviderError(r?.state === 'no_key' || r?.state === 'keyring_locked' ? r.state : 'error');
    },
    drop() {
      key = null;
    },
  };
}

/**
 * One JSON request.
 * @param {typeof fetch} fetchFn
 * @param {string} url  fixed URL (hard-coded host)
 * @param {RequestInit} init
 * @param {{timeoutMs?:number, signal?:AbortSignal, maxChars?:number}} [opts]
 * @returns {Promise<any>} parsed JSON
 * @throws {ProviderError} status number, `timeout`, `aborted`, `bad_response` or an Error name
 */
export async function requestJson(fetchFn, url, init, { timeoutMs = REQUEST_TIMEOUT_MS, signal, maxChars = MAX_RESPONSE_CHARS } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await fetchFn(url, {
      ...init,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (e) {
    throw toProviderError(e);
  }
  if (!res.ok) throw new ProviderError(Number(res.status) || 'error');
  let text;
  try {
    text = await res.text();
  } catch (e) {
    throw toProviderError(e);
  }
  if (text.length > maxChars) throw new ProviderError('bad_response');
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError('bad_response');
  }
}

/**
 * Wrap a readiness probe so it runs at most once per CHECK_PROVIDER_MIN_S;
 * a repeat inside the window returns the last state without any I/O.
 * @param {{now():number}} clock
 * @param {() => Promise<string>} probe  resolves 'ready' or throws
 * @returns {() => Promise<string>} state ∈ PROVIDER_STATES
 */
export function rateLimitedCheck(clock, probe) {
  let last = null;
  return async () => {
    const now = clock.now();
    if (last && now - last.at < CHECK_PROVIDER_MIN_S * 1000) return last.state;
    let state;
    try {
      state = await probe();
    } catch (e) {
      state = e instanceof ProviderError && ['no_key', 'keyring_locked', 'not_signed_in', 'usage_limit', 'unavailable'].includes(e.error)
        ? e.error : 'error';
    }
    last = { at: now, state };
    return state;
  };
}

/**
 * Pair every assistant tool call in provider-neutral history with its tool
 * result, the way the OpenAI and Anthropic APIs demand: each call gets a
 * synthetic id; a call with no result gets a `no result` result; a result with
 * no open call is downgraded to plain user text.
 * @param {object[]} history  types.md HistoryItem[]
 * @returns {Array<{role:'user', text:string} | {role:'assistant', id:string, name:string, args:object, reasoning?:object}
 *                 | {role:'tool', id:string, content:string}>}
 */
export function pairToolCalls(history) {
  const out = [];
  let open = null;
  let n = 0;
  const closeOpen = () => {
    if (open) out.push({ role: 'tool', id: open.id, content: JSON.stringify({ ok: false, error: 'no result' }) });
    open = null;
  };
  for (const h of history ?? []) {
    if (h?.role === 'assistant' && h.call && typeof h.call.name === 'string') {
      closeOpen();
      n += 1;
      open = { id: `call_hands_${n}`, name: h.call.name };
      out.push({ role: 'assistant', id: open.id, name: h.call.name, args: isObj(h.call.args) ? h.call.args : {},
        ...(isObj(h.reasoning) ? { reasoning: h.reasoning } : {}) });
    } else if (h?.role === 'tool') {
      const content = JSON.stringify(h.result ?? null);
      if (open) {
        out.push({ role: 'tool', id: open.id, content });
        open = null;
      } else {
        out.push({ role: 'user', text: `Result of ${String(h.name ?? 'tool')}: ${content}` });
      }
    } else if (h?.role === 'user') {
      closeOpen();
      // wave 1: an observation may carry the newest screenshot (providers/images.mjs builds the payload)
      out.push({ role: 'user', text: String(h.text ?? ''), ...(h.image ? { image: h.image } : {}) });
    }
  }
  closeOpen();
  return out;
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/**
 * A rate-limit duration in milliseconds. Groq sends `2m59.56s`, `7.66s`, `120ms`, `1h2m`
 * (design/WAVE3.md §3.1); a bare number is seconds (`retry-after: 2`). Anything else is null.
 * @param {unknown} text
 * @returns {number|null}
 */
export function parseDuration(text) {
  if (text === null || text === undefined) return null;
  const s = String(text).trim();
  if (s === '' || s.length > 32) return null;
  if (/^\d{1,9}(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  if (!/^(\d+(\.\d+)?(h|ms|m|s))+$/.test(s)) return null;
  const unit = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };
  let total = 0;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) total += Number(m[1]) * unit[m[2]];
  return Math.round(total);
}

/**
 * The OpenAI-style rate-limit headers (Groq's names: `x-ratelimit-{limit,remaining,reset}-{requests,tokens}`
 * and `retry-after`). Missing or malformed values are null. Requests are per day and tokens
 * per minute on Groq; the parser does not care.
 * @param {Headers|Record<string,string>|null|undefined} headers
 * @returns {{limitRequests:number|null, limitTokens:number|null, remainingRequests:number|null,
 *            remainingTokens:number|null, resetRequestsMs:number|null, resetTokensMs:number|null,
 *            retryAfterMs:number|null}}
 */
export function parseRateHeaders(headers) {
  const get = (name) => {
    if (!headers) return null;
    const v = typeof headers.get === 'function' ? headers.get(name) : headers[name];
    return v === undefined || v === null ? null : String(v);
  };
  const int = (name) => {
    const v = get(name);
    return v !== null && /^\d{1,12}$/.test(v.trim()) ? Number(v.trim()) : null;
  };
  return {
    limitRequests: int('x-ratelimit-limit-requests'),
    limitTokens: int('x-ratelimit-limit-tokens'),
    remainingRequests: int('x-ratelimit-remaining-requests'),
    remainingTokens: int('x-ratelimit-remaining-tokens'),
    resetRequestsMs: parseDuration(get('x-ratelimit-reset-requests')),
    resetTokensMs: parseDuration(get('x-ratelimit-reset-tokens')),
    retryAfterMs: parseDuration(get('retry-after')),
  };
}
