// OpenAI-compatible Chat Completions with tools, shared by openrouter.mjs and
// openai-api.mjs (design/openrouter.md §5a). Pure conversion functions plus a
// provider builder; the host, model rules and extra body fields come from the
// caller, which hard-codes them.

import { ProviderError } from './errors.mjs';
import { keyHolder, requestJson, rateLimitedCheck, pairToolCalls, REQUEST_TIMEOUT_MS } from './http.mjs';
import { chatUserContent } from './images.mjs';

/** A reply's `reasoning_details` larger than this is not kept (the call still is). */
export const MAX_REASONING_CHARS = 100_000;

/**
 * Chat `messages` from a system prompt and provider-neutral history.
 * @param {string} system
 * @param {object[]} history
 * @param {{reasoningModel?:string}} [opts]  echo `reasoning_details` kept from this model's own
 *   replies, unchanged, under the reply's own tool call id (OpenRouter: Gemini 3 and other
 *   reasoning models need it on the next turn)
 * @returns {object[]}
 */
export function toChatMessages(system, history, { reasoningModel } = {}) {
  const msgs = [{ role: 'system', content: String(system ?? '') }];
  const paired = pairToolCalls(history);
  // an echoed call keeps the provider's own id (its reasoning_details may point at it); every
  // other call keeps the synthetic one. A repeated or clashing provider id is not reused.
  const used = new Set(paired.filter((m) => m.role === 'assistant').map((m) => m.id));
  const ids = new Map();
  for (const m of paired) {
    // wave 1: the screenshot goes in the user observation, never in a `tool` message (WAVE1 §2.4)
    if (m.role === 'user') msgs.push({ role: 'user', content: chatUserContent(m) });
    else if (m.role === 'assistant') {
      const echo = Boolean(reasoningModel) && m.reasoning?.model === reasoningModel;
      const own = echo ? m.reasoning.callId : undefined;
      let id = m.id;
      if (validCallId(own) && !used.has(own)) {
        used.add(own);
        id = own;
      }
      ids.set(m.id, id);
      msgs.push({
        role: 'assistant',
        content: null,
        tool_calls: [{ id, type: 'function', function: { name: m.name, arguments: JSON.stringify(m.args) } }],
        ...(echo ? { reasoning_details: m.reasoning.details } : {}),
      });
    } else msgs.push({ role: 'tool', tool_call_id: ids.get(m.id) ?? m.id, content: m.content });
  }
  return msgs;
}

/** A provider tool call id worth keeping: a short printable string. */
const validCallId = (id) => typeof id === 'string' && /^[\x21-\x7e]{1,128}$/.test(id);

/** Chat `tools` from TOOL_DECLS. */
export function toChatTools(tools) {
  return (tools ?? []).map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

/**
 * Parse a chat completion into a ProviderTurn. Only the first tool call is
 * used (`parallel_tool_calls:false` is also sent). Arguments that are not a
 * JSON object give `call:null` with finish `error`.
 * @param {object} data
 * @param {{reasoningModel?:string}} [opts]  keep the reply's `reasoning_details` as
 *   `turn.reasoning {model, details, callId?}`, to be sent back as is; never logged or shown
 */
export function parseChatResponse(data, { reasoningModel } = {}) {
  const u = data?.usage ?? {};
  const num = (x) => (Number.isFinite(x) && x >= 0 ? x : 0);
  const usage = { inputTokens: num(u.prompt_tokens), outputTokens: num(u.completion_tokens) };
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const msg = choice?.message ?? {};
  const text = typeof msg.content === 'string' ? msg.content.slice(0, 2000) : '';
  const tc = Array.isArray(msg.tool_calls) ? msg.tool_calls.find((c) => typeof c?.function?.name === 'string') : null;
  if (tc) {
    let args = tc.function.arguments;
    if (typeof args === 'string') {
      try {
        args = args.trim() === '' ? {} : JSON.parse(args);
      } catch {
        args = null;
      }
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return { call: null, ...(text ? { text } : {}), usage, finish: 'error' };
    }
    const reasoning = reasoningModel ? keptReasoning(msg.reasoning_details, reasoningModel, tc.id) : null;
    return { call: { name: tc.function.name, args }, ...(text ? { text } : {}), ...(reasoning ? { reasoning } : {}), usage, finish: 'tool' };
  }
  const fr = choice?.finish_reason;
  const finish = fr === 'length' ? 'length' : fr === 'content_filter' ? 'safety' : 'stop';
  return { call: null, ...(text ? { text } : {}), usage, finish };
}

/**
 * `reasoning_details` worth keeping: a non-empty array of objects, not too large. The reply's
 * tool call id goes with it (`callId`), so the echo names the same call the details belong to.
 */
function keptReasoning(details, model, callId) {
  if (!Array.isArray(details) || details.length === 0) return null;
  if (!details.every((d) => d !== null && typeof d === 'object' && !Array.isArray(d))) return null;
  if (JSON.stringify(details).length > MAX_REASONING_CHARS) return null;
  return { model, details, ...(validCallId(callId) ? { callId } : {}) };
}

/**
 * Build a Chat Completions provider.
 * @param {{name:string, model:string, url:string,
 *          headers:(key:string) => Record<string,string>,
 *          body:(base:object) => object,
 *          probe:(key:string, request:Function) => Promise<string>,
 *          retryAuto?:boolean}} spec
 *   `url` is fixed by the caller. `body` adds the provider's own fields to the
 *   base `{model, messages, tools, tool_choice, parallel_tool_calls}`.
 *   `retryAuto`: on a 400/404 with `tool_choice:"required"`, retry once with
 *   `"auto"` and keep using it (some models reject `required`).
 *   `visionProbe(key, request)`: resolves whether the model takes images (cached by the caller);
 *   without it the provider reports `caps.images:false`.
 *   `reasoningDetails`: keep each reply's `reasoning_details` and send it back on the next request
 *   (OpenRouter only; other APIs do not return it and may refuse the field).
 *   `timeoutMs`: the whole chat request's time limit (default REQUEST_TIMEOUT_MS). A caller whose
 *   fetch waits and retries inside one request (groq.mjs) raises it and times each attempt itself.
 * @param {{readKey?:Function, fetch?:typeof fetch, clock?:{now():number}}} deps
 * @returns {import('./index.mjs').Provider}
 */
export function createChatProvider(spec, { readKey, fetch: fetchFn = globalThis.fetch, clock = Date } = {}) {
  const key = keyHolder(readKey);
  let toolChoice = 'required';
  const request = (url, init, opts) => requestJson(fetchFn, url, init, opts);
  const reasoningOpts = spec.reasoningDetails === true ? { reasoningModel: spec.model } : {};
  const timeoutMs = Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : REQUEST_TIMEOUT_MS;

  async function post(k, base, signal) {
    return request(spec.url, {
      method: 'POST',
      headers: { ...spec.headers(k), 'content-type': 'application/json' },
      body: JSON.stringify(spec.body(base)),
    }, { timeoutMs, signal });
  }

  const caps = { images: spec.visionProbe ? undefined : false };

  return {
    name: spec.name,
    model: spec.model,
    /** `images` is undefined until visionCaps() has asked the provider (WAVE1 §2.4). */
    caps,
    check: rateLimitedCheck(clock, async () => spec.probe(await key.get(), request)),

    /** Whether this model takes images; asked once per provider (OpenRouter model list). */
    async visionCaps() {
      if (caps.images === undefined) {
        try {
          caps.images = (await spec.visionProbe(await key.get(), request)) === true;
        } catch {
          caps.images = false;
        }
      }
      return { ...caps };
    },

    /** The crop check (WAVE1 §4.3): one image and a fixed prompt, no tools, no history. */
    async vision(image, prompt, { signal } = {}) {
      const k = await key.get();
      const body = spec.body({ model: spec.model, messages: [{ role: 'user', content: chatUserContent({ text: prompt, image }) }] });
      delete body.tools;
      delete body.tool_choice;
      delete body.parallel_tool_calls;
      const data = await request(spec.url, {
        method: 'POST',
        headers: { ...spec.headers(k), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }, { timeoutMs, signal });
      return parseChatResponse(data).text ?? '';
    },

    /** One turn; one tool call is asked for (`tool_choice:"required"`). */
    async next({ system, history, tools, signal } = {}) {
      const k = await key.get();
      const base = {
        model: spec.model,
        messages: toChatMessages(system, history ?? [], reasoningOpts),
        tools: toChatTools(tools),
        tool_choice: toolChoice,
        parallel_tool_calls: false,
      };
      let data;
      try {
        data = await post(k, base, signal);
      } catch (e) {
        if (!(spec.retryAuto && toolChoice === 'required' && e instanceof ProviderError && (e.error === 400 || e.error === 404))) throw e;
        toolChoice = 'auto';
        data = await post(k, { ...base, tool_choice: 'auto' }, signal);
      }
      return parseChatResponse(data, reasoningOpts);
    },

    async close() {
      key.drop();
    },
  };
}
