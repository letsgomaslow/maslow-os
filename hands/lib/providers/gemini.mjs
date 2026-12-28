// Gemini brain over REST (DESIGN.md §2 Lane 3, §8.6; review item S19).
//
// - The host is fixed: there is no configurable base URL, so settings cannot
//   send the key anywhere else.
// - `redirect:"error"`: a redirect would re-send the key header to wherever it points.
// - The model id is checked against MODEL_RE before it is put in the URL path.
// - The key is read from the keyring on first use, held in this closure for one
//   run, sent only in `x-goog-api-key`, and dropped by close(). Errors carry a
//   status or an Error name only (errors.mjs).

import { MODEL_RE, KEYRING_APPLICATION, PROVIDER_INFO, CHECK_PROVIDER_MIN_S } from '../protocol.mjs';
import { ProviderError, toProviderError } from './errors.mjs';

export const GEMINI_HOST = 'generativelanguage.googleapis.com';
/** Cheapest current flash model, used only when settings give none. (guess: confirm the API id on NYC, Q14) */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const REQUEST_TIMEOUT_MS = 30_000;
export const CHECK_TIMEOUT_MS = 8_000;
/** Largest response body we parse (bytes of text). */
export const MAX_RESPONSE_CHARS = 1024 * 1024;
/** Output cap per turn; thinking tokens count against it on Gemini 2.5+. */
export const MAX_OUTPUT_TOKENS = 2048;

const SAFETY_FINISH = new Set(['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY']);

/**
 * Gemini `contents` from provider-neutral history (types.md HistoryItem).
 * Adjacent items of the same role are merged into one content, so a tool
 * result and the next observation travel as one user turn.
 * @param {object[]} history
 * @returns {{role:'user'|'model', parts:object[]}[]}
 */
export function toContents(history) {
  const out = [];
  const push = (role, part) => {
    const last = out.at(-1);
    if (last && last.role === role) last.parts.push(part);
    else out.push({ role, parts: [part] });
  };
  for (const h of history) {
    if (h.role === 'user') push('user', { text: String(h.text ?? '') });
    else if (h.role === 'assistant' && h.call) {
      const part = { functionCall: { name: h.call.name, args: h.call.args ?? {} } };
      // Gemini 3 rejects a follow-up turn whose function call lost its thought signature.
      if (typeof h.call.signature === 'string') part.thoughtSignature = h.call.signature;
      push('model', part);
    } else if (h.role === 'tool') {
      const response = h.result && typeof h.result === 'object' && !Array.isArray(h.result) ? h.result : { result: h.result ?? null };
      push('user', { functionResponse: { name: h.name, response } });
    }
  }
  return out;
}

/**
 * Parse a generateContent response into a ProviderTurn.
 * @param {object} data
 * @returns {{call:{name:string, args:object, signature?:string}|null, text?:string,
 *            usage:{inputTokens:number, outputTokens:number}, finish:string}}
 */
export function parseResponse(data) {
  const u = data?.usageMetadata ?? {};
  const num = (x) => (Number.isFinite(x) && x >= 0 ? x : 0);
  const usage = {
    inputTokens: num(u.promptTokenCount),
    outputTokens: num(u.candidatesTokenCount) + num(u.thoughtsTokenCount),
  };
  if (data?.promptFeedback?.blockReason) return { call: null, usage, finish: 'safety' };
  const cand = Array.isArray(data?.candidates) ? data.candidates[0] : null;
  const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
  const fc = parts.find((p) => p && typeof p.functionCall?.name === 'string');
  const text = parts.filter((p) => typeof p?.text === 'string' && !p.thought).map((p) => p.text).join('').slice(0, 2000);
  if (fc) {
    const call = { name: fc.functionCall.name, args: fc.functionCall.args && typeof fc.functionCall.args === 'object' ? fc.functionCall.args : {} };
    if (typeof fc.thoughtSignature === 'string') call.signature = fc.thoughtSignature;
    return { call, ...(text ? { text } : {}), usage, finish: 'tool' };
  }
  const fr = cand?.finishReason;
  const finish = fr === 'MAX_TOKENS' ? 'length' : SAFETY_FINISH.has(fr) ? 'safety' : 'stop';
  return { call: null, ...(text ? { text } : {}), usage, finish };
}

/** Gemini `functionDeclarations` from TOOL_DECLS (JSON Schema subset is accepted as-is). */
export function toFunctionDeclarations(tools) {
  return tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
}

/**
 * @param {{model?:string}} settings  `settings.provider` (name is gemini)
 * @param {{readKey?:() => Promise<{state:string, key?:string}>,
 *          fetch?:typeof fetch, clock?:{now():number}}} deps
 *   `readKey` defaults to nothing: index.mjs binds it to the keyring.
 * @returns {import('./index.mjs').Provider}
 */
export function createGeminiProvider(settings = {}, { readKey, fetch: fetchFn = globalThis.fetch, clock = Date } = {}) {
  const model = settings.model || DEFAULT_GEMINI_MODEL;
  if (typeof model !== 'string' || !MODEL_RE.test(model)) throw new ProviderError('bad_model');
  if (typeof readKey !== 'function') throw new ProviderError('no_key');

  const base = `https://${GEMINI_HOST}/v1beta/models/${model}`;
  let key = null;
  let lastCheck = null; // {at, state}

  async function getKey() {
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
  }

  async function request(url, init, timeoutMs, signal) {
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
    // The body of an error reply is not read: only the status leaves this module.
    if (!res.ok) throw new ProviderError(Number(res.status) || 'error');
    let text;
    try {
      text = await res.text();
    } catch (e) {
      throw toProviderError(e);
    }
    if (text.length > MAX_RESPONSE_CHARS) throw new ProviderError('bad_response');
    try {
      return JSON.parse(text);
    } catch {
      throw new ProviderError('bad_response');
    }
  }

  return {
    name: 'gemini',
    model,

    /**
     * Key present and accepted? At most once per CHECK_PROVIDER_MIN_S; a
     * repeat inside that window returns the last answer without touching
     * the keyring or the network.
     */
    async check() {
      const now = clock.now();
      if (lastCheck && now - lastCheck.at < CHECK_PROVIDER_MIN_S * 1000) return lastCheck.state;
      let state;
      try {
        const k = await getKey();
        // Model metadata: no tokens spent, proves both key and model id.
        await request(base, { method: 'GET', headers: { 'x-goog-api-key': k } }, CHECK_TIMEOUT_MS);
        state = 'ready';
      } catch (e) {
        state = e instanceof ProviderError && (e.error === 'no_key' || e.error === 'keyring_locked') ? e.error : 'error';
      }
      lastCheck = { at: now, state };
      return state;
    },

    /**
     * One turn: exactly one function call is forced (`mode:"ANY"`).
     * @param {{system:string, history:object[], tools:object[], signal?:AbortSignal}} input
     */
    async next({ system, history, tools, signal } = {}) {
      const k = await getKey();
      const body = {
        systemInstruction: { parts: [{ text: String(system ?? '') }] },
        contents: toContents(history ?? []),
        tools: [{ functionDeclarations: toFunctionDeclarations(tools ?? []) }],
        toolConfig: { functionCallingConfig: { mode: 'ANY' } },
        generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS, candidateCount: 1 },
      };
      const data = await request(`${base}:generateContent`, {
        method: 'POST',
        headers: { 'x-goog-api-key': k, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }, REQUEST_TIMEOUT_MS, signal);
      return parseResponse(data);
    },

    async close() {
      key = null;
    },
  };
}

/** Keyring attributes of the Gemini key (shared with Voice). */
export const GEMINI_KEY = Object.freeze({ application: KEYRING_APPLICATION, account: PROVIDER_INFO.gemini.keyAccount });
